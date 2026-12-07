"""CareMate FastAPI server: LangGraph + Ollama + Qdrant + DDGS/Trafilatura."""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests
from fastapi import FastAPI, File, Form, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app.agent_graph import (
    add_domain_keyword,
    delete_domain_keyword,
    get_runtime_rules_summary,
    run_caremate_agent,
)
from app.bilibili import (
    generate_bili_qrcode,
    get_bilibili_video_details,
    ingest_bilibili_video,
    poll_bili_qrcode,
    search_bilibili_videos,
    verify_bilibili_cookie,
)
from app.config import (
    PROJECT_ROOT,
    get_asr_pipeline_status,
    is_baidu_vision_configured,
    is_local_endpoint,
    runtime_config,
)
from app.kb_store import kb_store
from app.schemas import (
    BilibiliIngestRequest,
    ChatStreamRequest,
    CreateKbNoteRequest,
    DomainKeywordRequest,
    SettingsUpdateRequest,
    TestEndpointsRequest,
    ToggleKbItemRequest,
)
from app.web_search import search_tieba_and_forums


app = FastAPI(title="CareMate RAG-Agent API", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_JOBS: Dict[str, Dict[str, Any]] = {}


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _probe_openai_endpoint(
    endpoint: str, expected_models: List[str]
) -> Dict[str, Any]:
    if not endpoint.strip():
        return {
            "ok": False,
            "latencyMs": 0,
            "error": "未配置端点 URL",
            "availableModels": [],
            "missingModels": [m for m in expected_models if m],
        }
    base = endpoint.strip().rstrip("/")
    started = time.perf_counter()
    try:
        req_kwargs: Dict[str, Any] = {"timeout": 5}
        if is_local_endpoint(base):
            req_kwargs["proxies"] = {"http": None, "https": None}
        resp = requests.get(f"{base}/models", **req_kwargs)
        latency_ms = int((time.perf_counter() - started) * 1000)
        resp.raise_for_status()
        data = resp.json()
        available = [
            str(item.get("id"))
            for item in (data.get("data") or [])
            if item.get("id")
        ]
        missing = [m for m in expected_models if m and m not in available]
        return {
            "ok": len(missing) == 0,
            "latencyMs": latency_ms,
            "availableModels": available,
            "missingModels": missing,
            **(
                {"error": f"缺少模型: {', '.join(missing)}"}
                if missing
                else {}
            ),
        }
    except Exception as exc:
        return {
            "ok": False,
            "latencyMs": int((time.perf_counter() - started) * 1000),
            "error": str(exc),
            "availableModels": [],
            "missingModels": [m for m in expected_models if m],
        }


@app.get("/api/health")
async def health() -> Dict[str, Any]:
    stats = await asyncio.to_thread(kb_store.get_stats)
    return {
        "mode": "fastapi",
        "connected": True,
        "stats": stats,
        "gradioMounted": False,
        "baiduVisionConfigured": is_baidu_vision_configured(),
        "asrPipeline": get_asr_pipeline_status(),
        "runtimeRules": get_runtime_rules_summary(),
    }


@app.post("/api/settings")
async def update_settings(payload: SettingsUpdateRequest) -> Dict[str, Any]:
    runtime_config.update_from_dict(payload.model_dump(exclude_none=True))
    return {"ok": True, "settings": runtime_config.snapshot()}


@app.post("/api/settings/test-endpoints")
async def test_endpoints(payload: TestEndpointsRequest) -> Dict[str, Any]:
    llm_res = await asyncio.to_thread(
        _probe_openai_endpoint,
        payload.llmEndpoint or runtime_config.llm_endpoint,
        [m for m in (payload.llmModel, payload.vlmModel) if m],
    )
    emb_ep = (payload.embeddingEndpoint or runtime_config.embedding_endpoint).strip()
    emb_res = (
        await asyncio.to_thread(
            _probe_openai_endpoint,
            emb_ep,
            [payload.embeddingModel] if payload.embeddingModel else [],
        )
        if emb_ep
        else {
            "ok": True,
            "latencyMs": 0,
            "availableModels": [],
            "missingModels": [],
        }
    )
    return {"ok": bool(llm_res["ok"] and emb_res["ok"]), "llm": llm_res, "embedding": emb_res}


@app.post("/api/chat/stream")
async def chat_stream(payload: ChatStreamRequest) -> StreamingResponse:
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[Optional[Dict[str, Any]]] = asyncio.Queue()

    def on_status(text: str, citations: List[str], elapsed_ms: int) -> None:
        loop.call_soon_threadsafe(
            queue.put_nowait,
            {
                "kind": "status",
                "text": text,
                "citations": citations,
                "elapsedMs": elapsed_ms,
            },
        )

    def worker() -> None:
        try:
            on_status("正在启动 LangGraph 多模态检索工作流...", [], 0)
            result = run_caremate_agent(payload.model_dump(), on_status=on_status)
            loop.call_soon_threadsafe(
                queue.put_nowait, {"kind": "result", "result": result}
            )
        except Exception as exc:
            loop.call_soon_threadsafe(
                queue.put_nowait, {"kind": "error", "message": str(exc)}
            )
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    asyncio.create_task(asyncio.to_thread(worker))

    async def event_generator():
        while True:
            event = await queue.get()
            if event is None:
                break
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/kb/items")
async def get_kb_items(
    collection: str = Query(default="all"),
    domain: str = Query(default="auto"),
    q: str = Query(default=""),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=30, ge=1, le=200),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        kb_store.query_items, collection, domain, q, offset, limit
    )


@app.post("/api/kb/notes")
async def create_kb_note(payload: CreateKbNoteRequest) -> Dict[str, Any]:
    is_diagnosis_archive = (
        payload.collection == "case_memory"
        or payload.title.startswith("诊断归档")
        or (payload.source_label or "") == "Agent 最优解归档"
    )
    target_collection = payload.collection
    source_label = payload.source_label

    if is_diagnosis_archive:
        has_evidence = bool(
            payload.verified_citations
            and any(str(c).strip() for c in payload.verified_citations)
        )
        if payload.feedback != "positive" and not has_evidence:
            raise HTTPException(
                status_code=400,
                detail="写入门控拦截：历史诊断记录必须经过用户显式确认（feedback=positive）或具备权威引用证据链才允许入库。",
            )
        # Always isolate session diagnosis archives away from core authoritative collections
        target_collection = "case_memory"
        source_label = (
            "已核验历史诊断"
            if (payload.feedback == "positive" and has_evidence)
            else "[历史诊断记录 - 未经人工核验]"
        )

    items = await asyncio.to_thread(
        kb_store.add_chunks,
        payload.title,
        payload.content,
        payload.domain,
        target_collection,
        payload.chapter,
        payload.citation,
        source_label,
        payload.chunk_tokens,
    )
    return {
        "ok": True,
        "chunksCreated": len(items),
        "items": items,
        "message": f"已成功写入 {target_collection}（{len(items)} 个知识分块）",
    }


@app.patch("/api/kb/items/{collection}/{item_id}")
async def toggle_kb_item(
    collection: str, item_id: str, payload: ToggleKbItemRequest
) -> Dict[str, Any]:
    ok = await asyncio.to_thread(
        kb_store.toggle_item, collection, item_id, payload.enabled
    )
    if not ok:
        raise HTTPException(status_code=400, detail="无效的集合名称")
    return {"ok": True, "enabled": payload.enabled}


@app.delete("/api/kb/items/{collection}/{item_id}")
async def delete_kb_item(collection: str, item_id: str) -> Dict[str, Any]:
    ok = await asyncio.to_thread(kb_store.delete_item, collection, item_id)
    if not ok:
        raise HTTPException(status_code=400, detail="无效的集合名称")
    return {"ok": True}


def _extract_epub_text(raw_bytes: bytes) -> str:
    """Extract readable text from an EPUB (ZIP of XHTML/HTML chapters)."""
    import io as _io
    import re as _re
    import zipfile
    from bs4 import BeautifulSoup

    parts: List[str] = []
    with zipfile.ZipFile(_io.BytesIO(raw_bytes)) as zf:
        html_names = sorted(
            n
            for n in zf.namelist()
            if n.lower().endswith((".xhtml", ".html", ".htm"))
            and "nav" not in n.lower()
        )
        for name in html_names:
            raw_html = zf.read(name).decode("utf-8", errors="replace")
            soup = BeautifulSoup(raw_html, "html.parser")
            for tag in soup(["script", "style"]):
                tag.decompose()
            txt = _re.sub(r"\n{3,}", "\n\n", soup.get_text("\n")).strip()
            if txt:
                parts.append(txt)
    return "\n\n".join(parts).strip()


@app.post("/api/kb/upload-book")
async def upload_book(
    file: UploadFile = File(...),
    domain: str = Form("fish"),
    chunk_tokens: int = Form(400),
    use_ocr: bool = Form(False),
) -> Dict[str, Any]:
    filename = file.filename or "untitled.txt"
    ext = Path(filename).suffix.lower()
    raw_bytes = await file.read()
    job_id = f"job-{uuid.uuid4().hex[:10]}"

    if ext in (".txt", ".md", ".srt", ".pdf", ".epub"):
        if ext == ".pdf":
            import io as _io
            from pypdf import PdfReader

            reader = PdfReader(_io.BytesIO(raw_bytes))
            text = "\n\n".join(
                (page.extract_text() or "").strip() for page in reader.pages
            ).strip()
            if not text:
                raise HTTPException(
                    status_code=400,
                    detail="该 PDF 未提取到纯文本（可能是扫描版 PDF），请先开启/使用离线 MinerU OCR 解析。",
                )
        elif ext == ".epub":
            text = _extract_epub_text(raw_bytes)
            if not text:
                raise HTTPException(
                    status_code=400,
                    detail="该 EPUB 未提取到有效正文文本。",
                )
        else:
            text = raw_bytes.decode("utf-8", errors="replace")
        items = await asyncio.to_thread(
            kb_store.add_chunks,
            Path(filename).stem,
            text,
            domain,
            "text_chunks",
            None,
            filename,
            f"上传文档 · {filename}",
            chunk_tokens,
        )
        job = {
            "id": job_id,
            "name": filename,
            "kind": ext.lstrip("."),
            "domain": domain if domain in ("fish", "flower") else "fish",
            "chunkSize": chunk_tokens,
            "useOcr": use_ocr,
            "status": "completed",
            "chunksCreated": len(items),
            "message": f"已完成切分并写入 {len(items)} 个向量分块",
            "createdAt": _now_iso(),
        }
        _JOBS[job_id] = job
        return {
            "ok": True,
            "status": "completed",
            "chunksCreated": len(items),
            "items": items,
            "job": job,
            "message": job["message"],
        }

    raise HTTPException(
        status_code=400,
        detail=f"当前在线端点暂仅直接解析 .txt/.md/.srt；{ext} 请先经离线 MinerU/caremate_ingest 管道清洗后导入。",
    )


@app.get("/api/kb/jobs/{job_id}")
async def get_kb_job(job_id: str) -> Dict[str, Any]:
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    return job


@app.get("/api/bilibili/search")
async def bili_search(
    keyword: str,
    order: str = "totalrank",
    domain: str = "auto",
    x_bili_cookie: str = Header(default=""),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        search_bilibili_videos, keyword, order, domain, x_bili_cookie
    )


@app.get("/api/bilibili/video/{bvid}")
async def bili_video_detail(
    bvid: str,
    windowSec: int = 45,
    x_bili_cookie: str = Header(default=""),
) -> Dict[str, Any]:
    try:
        return await asyncio.to_thread(
            get_bilibili_video_details, bvid, windowSec, x_bili_cookie
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/bilibili/verify")
async def bili_verify(x_bili_cookie: str = Header(default="")) -> Dict[str, Any]:
    return await asyncio.to_thread(verify_bilibili_cookie, x_bili_cookie)


@app.post("/api/bilibili/qrcode/generate")
async def bili_qr_generate() -> Dict[str, Any]:
    try:
        return await asyncio.to_thread(generate_bili_qrcode)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/bilibili/qrcode/poll")
async def bili_qr_poll(qrcodeKey: str) -> Dict[str, Any]:
    return await asyncio.to_thread(poll_bili_qrcode, qrcodeKey)


@app.post("/api/bilibili/ingest")
async def bili_ingest(
    payload: BilibiliIngestRequest, x_bili_cookie: str = Header(default="")
) -> Dict[str, Any]:
    try:
        return await asyncio.to_thread(
            ingest_bilibili_video,
            payload.bvid,
            payload.domain,
            payload.window_sec,
            x_bili_cookie,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/rules/keywords")
async def create_domain_keyword(payload: DomainKeywordRequest) -> Dict[str, Any]:
    try:
        summary = await asyncio.to_thread(
            add_domain_keyword, payload.domain, payload.keyword
        )
        return {"ok": True, "domainKeywords": summary}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/api/rules/keywords")
async def remove_domain_keyword(
    domain: str = Query(...), keyword: str = Query(...)
) -> Dict[str, Any]:
    try:
        summary = await asyncio.to_thread(delete_domain_keyword, domain, keyword)
        return {"ok": True, "domainKeywords": summary}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/tieba/search")
async def tieba_search(
    keyword: str, platform: str = "all", domain: str = "auto"
) -> Dict[str, Any]:
    items = await asyncio.to_thread(
        search_tieba_and_forums, keyword, platform, domain
    )
    return {"items": items}


# Mount local media directory for extracted video keyframes & GIFs
_MEDIA_DIR = PROJECT_ROOT / "media"
_MEDIA_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/api/media", StaticFiles(directory=str(_MEDIA_DIR)), name="media")

# Mount built frontend if web/dist exists
_DIST_DIR = PROJECT_ROOT / "web" / "dist"
if _DIST_DIR.is_dir():
    _ASSETS_DIR = _DIST_DIR / "assets"
    if _ASSETS_DIR.is_dir():
        app.mount("/assets", StaticFiles(directory=str(_ASSETS_DIR)), name="assets")

    @app.get("/")
    async def serve_index() -> FileResponse:
        return FileResponse(str(_DIST_DIR / "index.html"))
