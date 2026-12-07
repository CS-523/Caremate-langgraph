"""Qdrant local vector store and hybrid retrieval for CareMate."""

from __future__ import annotations

import atexit
import hashlib
import logging
import math
import re
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple, TypeVar

import requests
from qdrant_client import QdrantClient
from qdrant_client.models import (
    Distance,
    FieldCondition,
    Filter,
    MatchValue,
    PointStruct,
    VectorParams,
)

from app.config import is_local_endpoint, runtime_config


COLLECTIONS: Tuple[str, ...] = (
    "text_chunks",
    "video_segments",
    "images",
    "crawled_notes",
    "case_memory",
)
CORE_COLLECTIONS: Tuple[str, ...] = (
    "text_chunks",
    "video_segments",
    "images",
    "crawled_notes",
)
CASE_MEMORY_WEIGHT = 0.60
VECTOR_DIM = 1024
logger = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _tokenize(text: str) -> List[str]:
    """Extract Chinese bigrams/unigrams and alphanumeric tokens for hybrid scoring."""
    lowered = text.lower()
    words = re.findall(r"[a-z0-9_]+", lowered)
    cjk_runs = re.findall(r"[\u4e00-\u9fff]+", lowered)
    tokens: List[str] = list(words)
    for run in cjk_runs:
        tokens.extend(list(run))
        for i in range(len(run) - 1):
            tokens.append(run[i : i + 2])
    return tokens


def _hash_embed(text: str, dim: int = VECTOR_DIM) -> List[float]:
    """Deterministic normalized n-gram hash embedding (zero external dependencies)."""
    vec = [0.0] * dim
    tokens = _tokenize(text)
    if not tokens:
        vec[0] = 1.0
        return vec
    for tok in tokens:
        digest = hashlib.blake2b(tok.encode("utf-8"), digest_size=8).digest()
        idx = int.from_bytes(digest[:4], "little") % dim
        sign = 1.0 if (digest[4] & 1) == 0 else -1.0
        weight = 1.5 if len(tok) >= 2 else 0.7
        vec[idx] += sign * weight
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec]


def _embed_text(text: str) -> Tuple[List[float], str]:
    """Compute dense embedding via configured endpoint, falling back to hash vector."""
    cfg = runtime_config.snapshot()
    endpoint = (cfg.get("embedding_endpoint") or "").strip().rstrip("/")
    model = (cfg.get("embedding_model") or "").strip()
    if endpoint and model:
        try:
            req_kwargs: Dict[str, Any] = {
                "json": {"model": model, "input": text[:2000]},
                "timeout": 8,
            }
            if is_local_endpoint(endpoint):
                req_kwargs["proxies"] = {"http": None, "https": None}
            resp = requests.post(f"{endpoint}/embeddings", **req_kwargs)
            if resp.status_code == 200:
                vec = resp.json()["data"][0]["embedding"]
                if isinstance(vec, list) and len(vec) == VECTOR_DIM:
                    norm = math.sqrt(sum(float(v) * float(v) for v in vec)) or 1.0
                    return [float(v) / norm for v in vec], "dense"
        except Exception as exc:
            logger.warning("Embedding 服务 (%s) 调用失败，回退至本地哈希向量: %s", endpoint, exc)
    return _hash_embed(text, dim=VECTOR_DIM), "hash_fallback"


def _lexical_overlap(query: str, doc_text: str) -> float:
    q_tokens = set(_tokenize(query))
    if not q_tokens:
        return 0.0
    d_tokens = set(_tokenize(doc_text))
    hits = len(q_tokens & d_tokens)
    return min(1.0, hits / max(1, len(q_tokens) * 0.75))


def split_text_chunks(text: str, chunk_tokens: int = 400) -> List[str]:
    """Split text into overlapping chunks sized for Chinese/mixed prose."""
    cleaned = text.strip()
    if not cleaned:
        return []
    max_chars = max(120, chunk_tokens * 2)
    overlap = min(120, max_chars // 5)
    paragraphs = [p.strip() for p in re.split(r"\n{2,}", cleaned) if p.strip()]
    chunks: List[str] = []
    buf = ""
    for para in paragraphs:
        if len(buf) + len(para) + 2 <= max_chars:
            buf = f"{buf}\n\n{para}".strip() if buf else para
        else:
            if buf:
                chunks.append(buf)
            if len(para) <= max_chars:
                buf = para
            else:
                start = 0
                while start < len(para):
                    end = start + max_chars
                    chunks.append(para[start:end])
                    if end >= len(para):
                        break
                    start = max(start + 1, end - overlap)
                buf = ""
    if buf:
        chunks.append(buf)
    return chunks


_T = TypeVar("_T")


class CareMateKBStore:
    """Thread-safe wrapper around local Qdrant storage pinned to a single worker thread."""

    def __init__(self, path: Optional[str] = None) -> None:
        self._path = path or runtime_config.qdrant_path
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="qdrant")
        self._client: QdrantClient = self._run(self._init_client)

    def _run(self, fn: Callable[[], _T]) -> _T:
        return self._executor.submit(fn).result()

    def _init_client(self) -> QdrantClient:
        client = QdrantClient(path=self._path)
        existing = {c.name for c in client.get_collections().collections}
        for name in COLLECTIONS:
            if name not in existing:
                client.create_collection(
                    collection_name=name,
                    vectors_config=VectorParams(
                        size=VECTOR_DIM, distance=Distance.COSINE
                    ),
                )
            else:
                info = client.get_collection(name)
                vec_cfg = getattr(info.config.params, "vectors", None)
                cur_size = getattr(vec_cfg, "size", VECTOR_DIM)
                if cur_size != VECTOR_DIM and (info.points_count or 0) == 0:
                    client.delete_collection(name)
                    client.create_collection(
                        collection_name=name,
                        vectors_config=VectorParams(
                            size=VECTOR_DIM, distance=Distance.COSINE
                        ),
                    )
        return client

    def get_stats(self) -> Dict[str, int]:
        def _op() -> Dict[str, int]:
            counts = {name: 0 for name in COLLECTIONS}
            for name in COLLECTIONS:
                info = self._client.get_collection(name)
                counts[name] = int(info.points_count or 0)
            return {
                "textChunks": counts["text_chunks"],
                "images": counts["images"],
                "videoSegments": counts["video_segments"],
                "crawledNotes": counts["crawled_notes"],
                "caseMemory": counts["case_memory"],
            }

        return self._run(_op)

    @staticmethod
    def _payload_to_record(
        point_id: Any, collection: str, payload: Dict[str, Any]
    ) -> Dict[str, Any]:
        return {
            "id": str(payload.get("id") or point_id),
            "collection": collection,
            "domain": payload.get("domain", "fish"),
            "title": payload.get("title", "未命名知识条目"),
            "sourceLabel": payload.get("sourceLabel", "本地知识库"),
            "citation": payload.get("citation", ""),
            "content": payload.get("content", ""),
            "url": payload.get("url"),
            "imageUrl": payload.get("imageUrl"),
            "bvid": payload.get("bvid"),
            "timestampRange": payload.get("timestampRange"),
            "page": payload.get("page"),
            "chapter": payload.get("chapter"),
            "chunkTokens": payload.get("chunkTokens"),
            "enabled": bool(payload.get("enabled", True)),
            "createdAt": payload.get("createdAt", _now_iso()),
            "isCustom": bool(payload.get("isCustom", True)),
        }

    def query_items(
        self,
        collection: str = "all",
        domain: str = "auto",
        q: str = "",
        offset: int = 0,
        limit: int = 30,
    ) -> Dict[str, Any]:
        target_collections = (
            [collection] if collection in COLLECTIONS else list(COLLECTIONS)
        )
        q_lower = q.strip().lower()
        def _scroll_all() -> List[Dict[str, Any]]:
            collected: List[Dict[str, Any]] = []
            for col in target_collections:
                scroll_filter = None
                if domain in ("fish", "flower"):
                    scroll_filter = Filter(
                        must=[
                            FieldCondition(
                                key="domain", match=MatchValue(value=domain)
                            )
                        ]
                    )
                points, _ = self._client.scroll(
                    collection_name=col,
                    scroll_filter=scroll_filter,
                    limit=1000,
                    with_payload=True,
                    with_vectors=False,
                )
                for pt in points:
                    rec = self._payload_to_record(pt.id, col, pt.payload or {})
                    if q_lower:
                        haystack = (
                            f"{rec['title']} {rec['content']} {rec['citation']} "
                            f"{rec['sourceLabel']}"
                        ).lower()
                        if q_lower not in haystack:
                            continue
                    collected.append(rec)
            return collected

        all_items = self._run(_scroll_all)

        all_items.sort(key=lambda r: r.get("createdAt", ""), reverse=True)
        total = len(all_items)
        sliced = all_items[offset : offset + limit]
        return {
            "items": sliced,
            "total": total,
            "hasMore": offset + len(sliced) < total,
        }

    def add_chunks(
        self,
        title: str,
        content: str,
        domain: str = "fish",
        collection: str = "crawled_notes",
        chapter: Optional[str] = None,
        citation: Optional[str] = None,
        source_label: Optional[str] = None,
        chunk_tokens: int = 400,
        extra_metadata: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        if collection not in COLLECTIONS:
            collection = "crawled_notes"
        chunks = split_text_chunks(content, chunk_tokens=chunk_tokens)
        if not chunks:
            return []

        created_at = _now_iso()
        points: List[PointStruct] = []
        records: List[Dict[str, Any]] = []
        total_chunks = len(chunks)

        for idx, chunk_text in enumerate(chunks, start=1):
            point_id = str(uuid.uuid4())
            chunk_title = (
                f"{title} ({idx}/{total_chunks})" if total_chunks > 1 else title
            )
            payload: Dict[str, Any] = {
                "id": point_id,
                "collection": collection,
                "domain": domain if domain in ("fish", "flower") else "fish",
                "title": chunk_title,
                "sourceLabel": source_label or "手动录入/上传",
                "citation": citation or f"{title}#chunk-{idx}",
                "content": chunk_text,
                "chapter": chapter,
                "chunkTokens": max(1, len(chunk_text) // 2),
                "enabled": True,
                "createdAt": created_at,
                "isCustom": True,
            }
            if extra_metadata:
                payload.update(extra_metadata)

            vector, _ = _embed_text(f"{chunk_title}\n{chunk_text}")
            points.append(PointStruct(id=point_id, vector=vector, payload=payload))
            records.append(self._payload_to_record(point_id, collection, payload))

        self._run(lambda: self._client.upsert(collection_name=collection, points=points))
        return records

    def toggle_item(self, collection: str, item_id: str, enabled: bool) -> bool:
        if collection not in COLLECTIONS:
            return False
        self._run(
            lambda: self._client.set_payload(
                collection_name=collection,
                payload={"enabled": enabled},
                points=[item_id],
            )
        )
        return True

    def delete_item(self, collection: str, item_id: str) -> bool:
        if collection not in COLLECTIONS:
            return False
        self._run(
            lambda: self._client.delete(
                collection_name=collection,
                points_selector=[item_id],
            )
        )
        return True

    def search(
        self, query: str, domain: str = "auto", top_k: int = 5
    ) -> List[Dict[str, Any]]:
        """Hybrid vector + lexical search across enabled Qdrant collections."""
        query_vec, embed_mode = _embed_text(query)
        must_conds = [FieldCondition(key="enabled", match=MatchValue(value=True))]
        if domain in ("fish", "flower"):
            must_conds.append(
                FieldCondition(key="domain", match=MatchValue(value=domain))
            )
        q_filter = Filter(must=must_conds)

        def _query_all() -> List[Dict[str, Any]]:
            found: List[Dict[str, Any]] = []
            w_vec = 0.72 if embed_mode == "dense" else 0.45
            w_lex = 1.0 - w_vec
            for col in COLLECTIONS:
                res = self._client.query_points(
                    collection_name=col,
                    query=query_vec,
                    query_filter=q_filter,
                    limit=max(1, top_k),
                    with_payload=True,
                )
                for pt in res.points:
                    rec = self._payload_to_record(pt.id, col, pt.payload or {})
                    vec_score = max(0.0, float(pt.score or 0.0))
                    lex_score = _lexical_overlap(
                        query, f"{rec['title']} {rec['content']}"
                    )
                    combined = round(w_vec * vec_score + w_lex * lex_score, 4)
                    if col == "case_memory":
                        combined = round(combined * CASE_MEMORY_WEIGHT, 4)
                        if "[历史诊断记录" not in str(rec.get("content") or ""):
                            rec["content"] = f"[历史诊断记录 - 未经人工核验]\n{rec.get('content', '')}"
                        rec["sourceLabel"] = "[历史诊断记录 - 未经人工核验]"
                    rec["score"] = combined
                    rec["embedMode"] = embed_mode
                    found.append(rec)
            return found

        hits = self._run(_query_all)

        hits.sort(key=lambda item: item.get("score", 0.0), reverse=True)
        return hits[:top_k]

    def close(self) -> None:
        """Close local Qdrant client cleanly before Python interpreter teardown."""
        client = getattr(self, "_client", None)
        if client is not None:
            try:
                client.close()
            except Exception:
                pass
            client.close = lambda *a, **kw: None  # type: ignore[method-assign]
            self._client = None  # type: ignore[assignment]
        try:
            self._executor.shutdown(wait=False)
        except Exception:
            pass


kb_store = CareMateKBStore()
atexit.register(kb_store.close)
