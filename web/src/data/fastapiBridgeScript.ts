export const FASTAPI_BRIDGE_FILENAME = 'fastapi_server.py（放仓库根目录，与 main.py 同级）';

export const MERGE_STEPS_GUIDE = `# 1. 导出本前端压缩包，将全部文件放到您 CS-523/CareMate/web/ 目录
#    并把其中的 fastapi_server.py 移到根目录（与 main.py 同级）
cd /path/to/CS-523/CareMate
mv web/fastapi_server.py ./fastapi_server.py

# 2. 进入 web/ 目录安装依赖并打包（生成静态产物 web/dist/）
cd web && npm install && npm run build && cd ..

# 3. 在您的 Python 环境中安装 FastAPI 依赖（如尚未安装）
pip install fastapi uvicorn python-multipart

# 4. 在仓库根目录启动：单端口同时提供新版前端 (/)、后端 API (/api/*) 与原 Gradio (/gradio)
uvicorn fastapi_server:app --host 0.0.0.0 --port 8000`;

export const FASTAPI_BRIDGE_CODE = `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CareMate 一体化 FastAPI 服务（托管 web/dist + 对接本地小模型 AgentRuntime + 挂载原 /gradio）。

放置位置（均自动识别仓库根目录）：
  - 推荐：直接放在 CS-523/CareMate 根目录（与 main.py 同级）
    启动：uvicorn fastapi_server:app --host 0.0.0.0 --port 8000
  - 或放在 script/fastapi_server.py
    启动：uvicorn script.fastapi_server:app --host 0.0.0.0 --port 8000
"""
from __future__ import annotations

import base64
import json
import os
import re
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

_THIS_DIR = Path(__file__).resolve().parent
REPO_ROOT = _THIS_DIR if (_THIS_DIR / "src").is_dir() else _THIS_DIR.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from fastapi import FastAPI, File, Form, Header, HTTPException, Query, UploadFile  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import FileResponse, StreamingResponse  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from pydantic import BaseModel  # noqa: E402

from src.log_setup import configure_logging  # noqa: E402
from src.orchestrator import AgentRuntime, GRADIO_ENTRY  # noqa: E402
from src.react_agent import ChatLLM  # noqa: E402

configure_logging()

DATA_ROOT = (REPO_ROOT / "data").resolve()
WEB_DIST_DIR = (REPO_ROOT / "web" / "dist").resolve()

app = FastAPI(title="CareMate Local Model & Web Server", version="1.1.0")

# 支持开发态跨域调试（生产态直接由同源 web/dist 提供页面）
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 与 script/gradio_app.py 完全一致的运行时构造
RUNTIME = AgentRuntime(
    ChatLLM(max_tokens=1024, timeout=120),
    config=GRADIO_ENTRY,
    enable_llm_router=False,
    max_history_messages=0,
)

RUNTIME_SETTINGS: Dict[str, Any] = {
    "llmModel": "Qwen3-VL-4B-Instruct",
    "embeddingEndpoint": "http://localhost:8002/v1",
    "embeddingModel": "Qwen3-Embedding-0.6B",
    "textStrongScore": 0.75,
    "textWeakScore": 0.55,
    "topK": 5,
    "maxIterations": 6,
    "defaultChunkTokens": 512,
    "enableMineruOcr": False,
}

_BILI_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Referer": "https://www.bilibili.com/",
    "Origin": "https://www.bilibili.com",
}


def _sanitize_cookie(raw: Optional[str]) -> str:
    if not raw:
        return ""
    return re.sub(r"[\\r\\n\\x00-\\x1f\\x7f]", "", raw).strip()[:4096]


def _bili_get_json(url: str, user_cookie: str = "", timeout: float = 12.0) -> Dict[str, Any]:
    headers = dict(_BILI_HEADERS)
    clean_cookie = _sanitize_cookie(user_cookie)
    if clean_cookie:
        headers["Cookie"] = clean_cookie
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="ignore"))


def _book_image_url(abs_or_rel_path: str) -> str:
    """将本地书籍图鉴路径转为受控 API 静态地址。"""
    if not abs_or_rel_path:
        return ""
    if abs_or_rel_path.startswith(("http://", "https://")):
        return abs_or_rel_path
    p = Path(abs_or_rel_path)
    if not p.is_absolute():
        p = (REPO_ROOT / p).resolve()
    else:
        p = p.resolve()
    try:
        rel = p.relative_to(DATA_ROOT).as_posix()
        return f"/api/files/book-image?path={urllib.parse.quote(rel)}"
    except ValueError:
        return ""


class ChatStreamRequest(BaseModel):
    text: str
    session_id: str = "web-default"
    domain: str = "auto"  # auto | fish | flower
    allow_web: bool = False
    history_text: str = ""
    image_base64: Optional[str] = None


class BilibiliIngestRequest(BaseModel):
    bvid: str
    domain: str = "fish"
    window_sec: int = 60


@app.get("/api/files/book-image")
def serve_book_image(path: str = Query(...)):
    """安全返回 data/ 目录下的书籍图鉴图片（防路径穿越）。"""
    resolved = (DATA_ROOT / path).resolve()
    if not resolved.is_relative_to(DATA_ROOT) or not resolved.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    return FileResponse(resolved)


@app.get("/api/health")
def health() -> Dict[str, Any]:
    stats = {"textChunks": 0, "images": 0, "videoSegments": 0, "crawledNotes": 0}
    try:
        from src import vector_store as vs

        client = vs.get_client()
        for key, col_name in [
            ("textChunks", vs.TEXT_COLLECTION),
            ("images", vs.IMAGE_COLLECTION),
            ("videoSegments", vs.VIDEO_COLLECTION),
        ]:
            try:
                stats[key] = client.get_collection(col_name).count()
            except Exception:
                stats[key] = 0
    except Exception:
        pass

    return {
        "ok": True,
        "mode": "fastapi",
        "gradioMounted": GRADIO_MOUNTED,
        "webDistMounted": WEB_DIST_DIR.exists(),
        "stats": stats,
        "settings": RUNTIME_SETTINGS,
    }


@app.get("/api/settings")
def get_settings() -> Dict[str, Any]:
    return RUNTIME_SETTINGS


@app.post("/api/settings")
def update_settings(payload: Dict[str, Any]) -> Dict[str, Any]:
    RUNTIME_SETTINGS.update(payload)
    try:
        from src import rag_retriever

        if "textStrongScore" in payload:
            rag_retriever.TEXT_STRONG_SCORE = float(payload["textStrongScore"])
        if "textWeakScore" in payload:
            rag_retriever.TEXT_WEAK_SCORE = float(payload["textWeakScore"])
    except Exception:
        pass
    return {"ok": True, "settings": RUNTIME_SETTINGS}


@app.get("/api/kb/items")
def list_kb_items(limit: int = Query(default=60, ge=1, le=200)) -> Dict[str, Any]:
    """从 Chroma 向量库读取书籍文本块、书籍图鉴与视频分段供前端知识库展示。"""
    records: List[Dict[str, Any]] = []
    try:
        from src import vector_store as vs

        client = vs.get_client()
        per_col = max(10, limit // 3)

        for col_name, col_key in [
            (vs.TEXT_COLLECTION, "text_chunks"),
            (vs.VIDEO_COLLECTION, "video_segments"),
            (vs.IMAGE_COLLECTION, "images"),
        ]:
            try:
                col = client.get_collection(col_name)
                got = col.get(limit=per_col, include=["documents", "metadatas"])
                ids = got.get("ids") or []
                docs = got.get("documents") or []
                metas = got.get("metadatas") or []
                for rid, doc, meta in zip(ids, docs, metas):
                    m = meta or {}
                    dom = m.get("domain") if m.get("domain") in ("fish", "flower") else "fish"
                    if col_key == "text_chunks":
                        book = m.get("book") or m.get("source") or "本地书籍"
                        chap = m.get("chapter_path") or ""
                        pages = m.get("pages") or ""
                        records.append({
                            "id": str(rid),
                            "collection": "text_chunks",
                            "domain": dom,
                            "title": f"《{book}》{(' · ' + chap) if chap else ''}",
                            "sourceLabel": f"Chroma text_chunks · {m.get('parse_backend') or 'book'}",
                            "citation": f"《{book}》{('· ' + chap) if chap else ''}{(' · 第 ' + str(pages) + ' 页') if pages else ''}",
                            "content": str(doc or ""),
                            "chunkTokens": int(m.get("token_est") or 0) or None,
                            "enabled": True,
                            "createdAt": "Chroma 已入库",
                        })
                    elif col_key == "video_segments":
                        title = m.get("title") or m.get("bvid") or "教学视频分段"
                        ts = m.get("timestamp") or ""
                        records.append({
                            "id": str(rid),
                            "collection": "video_segments",
                            "domain": dom,
                            "title": f"{title}{('（' + ts + '）') if ts else ''}",
                            "sourceLabel": f"B站视频分段 · {m.get('uploader') or 'video_segments'}",
                            "citation": f"B站 {m.get('bvid') or ''} · {ts}",
                            "bvid": m.get("bvid") or "",
                            "timestampRange": ts,
                            "url": m.get("url") or "",
                            "content": str(doc or ""),
                            "enabled": True,
                            "createdAt": "Chroma 已入库",
                        })
                    else:
                        caption = m.get("caption") or "书籍图鉴"
                        book = m.get("source_book") or "专业图鉴"
                        records.append({
                            "id": str(rid),
                            "collection": "images",
                            "domain": dom,
                            "title": caption,
                            "sourceLabel": "书籍图鉴 · Chroma images",
                            "citation": f"《{book}》· 第 {m.get('page') or '?'} 页",
                            "imageUrl": _book_image_url(str(m.get("file") or "")),
                            "content": str(m.get("context") or caption),
                            "enabled": True,
                            "createdAt": "Chroma 已入库",
                        })
            except Exception:
                continue
    except Exception:
        pass
    return {"items": records}


@app.post("/api/chat/stream")
def chat_stream(req: ChatStreamRequest):
    """对接 AgentRuntime.run_deterministic_events 的标准 SSE 流式诊断接口。"""
    domain_map = {"auto": None, "fish": "fish", "flower": "flower"}
    domain_id = domain_map.get(req.domain, None)

    temp_img_path: Optional[str] = None
    if req.image_base64 and "," in req.image_base64:
        _, b64_data = req.image_base64.split(",", 1)
        fd, temp_img_path = tempfile.mkstemp(suffix=".jpg")
        with os.fdopen(fd, "wb") as f:
            f.write(base64.b64decode(b64_data))

    def event_gen():
        try:
            for event in RUNTIME.run_deterministic_events(
                text=req.text,
                session_id=req.session_id,
                domain=domain_id,
                allow_web=req.allow_web,
                image_path=temp_img_path,
                history_text=req.history_text,
            ):
                if event.get("kind") == "status":
                    payload = {
                        "kind": "status",
                        "text": event.get("text", ""),
                        "citations": list(event.get("citations") or []),
                    }
                    yield f"data: {json.dumps(payload, ensure_ascii=False)}\\n\\n"
                elif event.get("kind") == "result":
                    res = event["result"]
                    images = []
                    for i, im in enumerate(getattr(res, "display_images", []) or []):
                        if isinstance(im, dict):
                            raw_path = str(im.get("path", ""))
                            images.append({
                                "id": f"img_{i}",
                                "url": _book_image_url(raw_path),
                                "caption": str(im.get("caption", "书籍图鉴")),
                                "source": str(im.get("cite", "")),
                                "domain": req.domain if req.domain in ("fish", "flower") else "fish",
                                "score": float(im.get("score", 0.0)),
                            })
                    payload = {
                        "kind": "result",
                        "result": {
                            "answer": res.answer,
                            "citations": list(res.citations or []),
                            "displayImages": images,
                            "safetyWarnings": list(getattr(res, "safety_warnings", []) or []),
                            "routeMode": "fastapi_live",
                        },
                    }
                    yield f"data: {json.dumps(payload, ensure_ascii=False)}\\n\\n"
        except Exception as exc:
            err = {"kind": "error", "message": f"{type(exc).__name__}: {exc}"}
            yield f"data: {json.dumps(err, ensure_ascii=False)}\\n\\n"
        finally:
            if temp_img_path and Path(temp_img_path).exists():
                Path(temp_img_path).unlink(missing_ok=True)

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.get("/api/bilibili/search")
def bilibili_search(
    keyword: str = Query(...),
    order: str = Query(default="totalrank"),
    domain: str = Query(default="auto"),
    x_bili_cookie: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    allowed_order = order if order in ("totalrank", "click", "pubdate", "dm", "stow") else "totalrank"
    cookie = _sanitize_cookie(x_bili_cookie)
    if "buvid3=" not in cookie:
        try:
            spi = _bili_get_json("https://api.bilibili.com/x/frontend/finger/spi")
            b3 = (spi.get("data") or {}).get("b_3", "")
            if b3:
                cookie = f"buvid3={b3}; {cookie}" if cookie else f"buvid3={b3}"
        except Exception:
            pass
    url = (
        "https://api.bilibili.com/x/web-interface/search/type"
        f"?search_type=video&keyword={urllib.parse.quote(keyword)}&order={allowed_order}&page=1&page_size=12"
    )
    items: List[Dict[str, Any]] = []
    note = ""
    try:
        data = _bili_get_json(url, user_cookie=cookie)
        for r in (data.get("data") or {}).get("result") or []:
            bvid = str(r.get("bvid") or "")
            if not re.fullmatch(r"BV[0-9A-Za-z]{10}", bvid):
                continue
            title = re.sub(r"<[^>]+>", "", str(r.get("title") or bvid))
            desc = re.sub(r"<[^>]+>", "", str(r.get("description") or ""))
            pic = str(r.get("pic") or "")
            if pic.startswith("//"):
                pic = "https:" + pic
            items.append({
                "id": f"bili_{bvid}",
                "platform": "bilibili",
                "platformLabel": "B站视频",
                "title": title,
                "url": f"https://www.bilibili.com/video/{bvid}",
                "author": str(r.get("author") or "B站UP主"),
                "snippet": desc,
                "domain": "flower" if domain == "flower" else "fish",
                "bvid": bvid,
                "duration": str(r.get("duration") or ""),
                "playCount": f"{int(r.get('play') or 0)}播放",
                "pic": pic if pic.startswith(("http://", "https://")) else None,
            })
    except Exception as exc:
        note = f"B站搜索接口暂不可用（{exc}），可填写可选 B站 Cookie 后重试。"
    return {"keyword": keyword, "channel": "bilibili_api", "note": note, "items": items}


@app.get("/api/bilibili/video/{bvid}")
def bilibili_video_detail(
    bvid: str,
    windowSec: int = Query(default=60, ge=20, le=180),
    x_bili_cookie: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    if not re.fullmatch(r"BV[0-9A-Za-z]{10}", bvid):
        raise HTTPException(status_code=400, detail="无效的 BV 号格式")
    from script.process_videos import (
        _BILI_HEADERS as PV_HEADERS,
        fetch_bilibili_info_and_subtitles,
        format_mmss,
        segment_subtitles,
    )

    cookie = _sanitize_cookie(x_bili_cookie)
    if cookie:
        PV_HEADERS["Cookie"] = cookie
    try:
        info = fetch_bilibili_info_and_subtitles(bvid)
        raw_segs = segment_subtitles(
            info["subtitles"],
            bvid=info["bvid"],
            title=info["title"],
            domain="fish",
            base_url=info["url"],
            uploader=info["uploader"],
            desc=info["desc"],
            window_sec=windowSec,
        )
        segments = [
            {
                "segmentId": s["segment_id"],
                "startSec": s["start_sec"],
                "endSec": s["end_sec"],
                "timestamp": s["timestamp"],
                "deepUrl": s["url"],
                "text": s["text"],
            }
            for s in raw_segs
        ]
        return {
            "bvid": info["bvid"],
            "title": info["title"],
            "uploader": info["uploader"],
            "desc": info["desc"],
            "durationLabel": format_mmss(info["duration"]),
            "playCount": "",
            "url": info["url"],
            "subtitleCount": len(info["subtitles"]),
            "subtitleStatus": f"已拉取 {len(info['subtitles'])} 句 CC 字幕，切分为 {len(segments)} 段。",
            "segments": segments,
        }
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    finally:
        PV_HEADERS.pop("Cookie", None)


@app.post("/api/bilibili/verify")
def verify_bili(x_bili_cookie: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    try:
        nav = _bili_get_json("https://api.bilibili.com/x/web-interface/nav", user_cookie=_sanitize_cookie(x_bili_cookie))
        d = nav.get("data") or {}
        is_login = bool(d.get("isLogin"))
        uname = d.get("uname") if is_login else None
        return {
            "reachable": True,
            "isLogin": is_login,
            "uname": uname,
            "message": f"B站登录态有效（{uname}）" if is_login else "接口可连通（当前为匿名访客态）",
        }
    except Exception as exc:
        return {"reachable": False, "isLogin": False, "message": f"无法连通 B站接口：{exc}"}


@app.get("/api/tieba/search")
def tieba_search(
    keyword: str = Query(...),
    platform: str = Query(default="all"),
    domain: str = Query(default="auto"),
) -> Dict[str, Any]:
    """复用您仓库的 web_search_pipeline（若已配置）进行贴吧与专业站点检索。"""
    items: List[Dict[str, Any]] = []
    try:
        from script.web_search_pipeline import WebSearchPipeline

        pipe = WebSearchPipeline()
        q = f"site:tieba.baidu.com {keyword}" if platform == "tieba" else f"{keyword} 养鱼 养花 贴吧"
        res = pipe.search(q, max_results=8)
        for i, r in enumerate(res or []):
            url = getattr(r, "url", None) or (r.get("url") if isinstance(r, dict) else "")
            title = getattr(r, "title", None) or (r.get("title") if isinstance(r, dict) else "")
            snippet = getattr(r, "snippet", None) or (r.get("snippet") if isinstance(r, dict) else "")
            if url and url.startswith(("http://", "https://")):
                items.append({
                    "id": f"web_{i}",
                    "platform": "tieba" if "tieba.baidu.com" in url else "forum",
                    "platformLabel": "百度贴吧" if "tieba.baidu.com" in url else "专业社区",
                    "title": title or url,
                    "url": url,
                    "author": "web_search_pipeline",
                    "snippet": snippet or "",
                    "domain": "flower" if domain == "flower" else "fish",
                })
    except Exception:
        pass
    return {"keyword": keyword, "platform": platform, "items": items}


@app.post("/api/bilibili/ingest")
def ingest_bilibili_video(
    req: BilibiliIngestRequest,
    x_bili_cookie: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    """调用 script/process_videos.py 拉取字幕分段并灌入 Chroma video_segments。"""
    if not re.fullmatch(r"BV[0-9A-Za-z]{10}", req.bvid):
        raise HTTPException(status_code=400, detail="无效的 BV 号")
    from script.process_videos import (
        DEFAULT_VIDEOS_DIR,
        _BILI_HEADERS as PV_HEADERS,
        fetch_bilibili_info_and_subtitles,
        save_segments,
        segment_subtitles,
    )

    cookie = _sanitize_cookie(x_bili_cookie)
    if cookie:
        PV_HEADERS["Cookie"] = cookie
    try:
        info = fetch_bilibili_info_and_subtitles(req.bvid)
        segments = segment_subtitles(
            info["subtitles"],
            bvid=info["bvid"],
            title=info["title"],
            domain=req.domain,
            base_url=info["url"],
            uploader=info["uploader"],
            desc=info["desc"],
            window_sec=req.window_sec,
        )
        out_path = save_segments(segments, DEFAULT_VIDEOS_DIR / info["bvid"])
        # 尝试立即灌入 Chroma video_segments
        ingested_chroma = False
        try:
            from script.build_vector_store import ingest_videos
            from src import vector_store as vs
            from src.embedding_client import RemoteTextEmbedder

            client = vs.get_client()
            embedder = RemoteTextEmbedder(
                base_url=RUNTIME_SETTINGS["embeddingEndpoint"],
                model=RUNTIME_SETTINGS["embeddingModel"],
            )
            ingest_videos(DEFAULT_VIDEOS_DIR, req.domain, embedder, client)
            ingested_chroma = True
        except Exception:
            ingested_chroma = False

        return {
            "ok": True,
            "bvid": info["bvid"],
            "title": info["title"],
            "chunksCreated": len(segments),
            "ingestedChroma": ingested_chroma,
            "outputPath": str(out_path),
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        PV_HEADERS.pop("Cookie", None)


@app.post("/api/kb/upload-book")
async def upload_book(
    file: UploadFile = File(...),
    domain: str = Form("fish"),
    chunk_tokens: int = Form(512),
    use_ocr: bool = Form(False),
) -> Dict[str, Any]:
    """接收前端上传的新书籍，安全保存至 data/raw_books/{domain}/。"""
    safe_domain = "flower" if domain == "flower" else "fish"
    raw_dir = (DATA_ROOT / "raw_books" / safe_domain).resolve()
    raw_dir.mkdir(parents=True, exist_ok=True)
    safe_name = Path(file.filename or "uploaded_book.txt").name
    dest = (raw_dir / safe_name).resolve()
    if not dest.is_relative_to(raw_dir):
        raise HTTPException(status_code=400, detail="非法文件名")
    dest.write_bytes(await file.read())

    return {
        "ok": True,
        "filename": safe_name,
        "savedTo": str(dest),
        "domain": safe_domain,
        "chunkTokens": chunk_tokens,
        "useOcr": use_ocr,
        "message": f"书籍 {safe_name} 已保存至 {dest.relative_to(REPO_ROOT)}，可直接执行 process_books.py 与 build_vector_store.py 完成向量入库。",
    }


# 1) 可选挂载原 Gradio 页面到 /gradio（零冲突共存）
GRADIO_MOUNTED = False
try:
    import gradio as gr
    from script.gradio_app import build_ui

    demo = build_ui()
    app = gr.mount_gradio_app(app, demo, path="/gradio")
    GRADIO_MOUNTED = True
except Exception:
    GRADIO_MOUNTED = False


# 2) 托管前端构建产物 web/dist（单端口直接运行新版 CareMate 网页）
if WEB_DIST_DIR.exists():
    assets_dir = WEB_DIST_DIR / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="web_assets")
    src_assets_dir = WEB_DIST_DIR / "src" / "assets"
    if src_assets_dir.exists():
        app.mount("/src/assets", StaticFiles(directory=str(src_assets_dir)), name="web_src_assets")

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        if full_path.startswith(("api/", "gradio")):
            raise HTTPException(status_code=404, detail="Not found")
        candidate = (WEB_DIST_DIR / full_path).resolve()
        if candidate.is_relative_to(WEB_DIST_DIR) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(WEB_DIST_DIR / "index.html")
`;
