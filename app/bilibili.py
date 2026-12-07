"""Bilibili search, video details, cookie verification, and KB ingestion helpers."""

from __future__ import annotations

import base64
import io
import json
import logging
import os
import re
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

from app.config import PROJECT_ROOT, get_asr_pipeline_status, runtime_config
from app.kb_store import kb_store


logger = logging.getLogger(__name__)

_BILI_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Referer": "https://www.bilibili.com/",
}


def _strip_em_tags(text: str) -> str:
    return re.sub(r"</?em[^>]*>", "", text or "").strip()


def _format_count(value: Any) -> str:
    try:
        n = int(value)
    except Exception:
        return str(value or "0")
    if n >= 10000:
        return f"{n / 10000:.1f}万"
    return str(n)


def _format_sec(sec: float) -> str:
    total = max(0, int(sec))
    m, s = divmod(total, 60)
    h, m = divmod(m, 60)
    return f"{h:02d}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def _headers(cookie: str = "") -> Dict[str, str]:
    h = dict(_BILI_HEADERS)
    if cookie.strip():
        h["Cookie"] = cookie.strip()
    return h


def _search_bili_via_ddgs(keyword: str, domain: str) -> List[Dict[str, Any]]:
    """Fallback Bilibili video search via DDGS when Bilibili API returns HTTP 412."""
    try:
        from ddgs import DDGS

        raw = list(DDGS().text(f"site:bilibili.com/video {keyword}", max_results=10))
    except Exception as exc:
        logger.warning("DDGS B站兜底检索失败 (keyword=%s): %s", keyword, exc)
        return []

    items: List[Dict[str, Any]] = []
    seen_bvid = set()
    for row in raw:
        url = str(row.get("href") or "")
        m = re.search(r"/(BV[0-9A-Za-z]+)", url)
        if not m:
            continue
        bvid = m.group(1)
        if bvid in seen_bvid:
            continue
        seen_bvid.add(bvid)
        title = str(row.get("title") or bvid).replace("_哔哩哔哩_bilibili", "").strip()
        snippet = str(row.get("body") or title)
        inferred = (
            domain
            if domain in ("fish", "flower")
            else ("fish" if any(k in title + snippet for k in ("鱼", "缸", "过滤", "水草")) else "flower")
        )
        items.append(
            {
                "id": f"bili-{bvid}",
                "platform": "bilibili",
                "platformLabel": "Bilibili",
                "title": title,
                "url": f"https://www.bilibili.com/video/{bvid}",
                "author": "B站UP主",
                "snippet": snippet,
                "domain": inferred,
                "bvid": bvid,
            }
        )
    return items


def search_bilibili_videos(
    keyword: str, order: str = "totalrank", domain: str = "auto", cookie: str = ""
) -> Dict[str, Any]:
    url = "https://api.bilibili.com/x/web-interface/search/type"
    params = {
        "search_type": "video",
        "keyword": keyword,
        "order": order or "totalrank",
        "page": 1,
        "page_size": 12,
    }
    try:
        resp = requests.get(
            url, params=params, headers=_headers(cookie), timeout=10
        )
        data = _safe_json(resp)
        code = data.get("code", -1) if data else -1
        if code != 0:
            ddgs_items = _search_bili_via_ddgs(keyword, domain)
            if ddgs_items:
                return {
                    "items": ddgs_items,
                    "channel": "ddgs_bilibili_fallback",
                    "note": f"B站游客接口受限 (HTTP {resp.status_code})，已自动通过 DDGS 检索到 {len(ddgs_items)} 条 B站视频",
                }
            return {
                "items": [],
                "channel": "bilibili_api",
                "note": f"B站接口返回 HTTP {resp.status_code}（建议点击右上角扫码登录 B站）",
            }
        raw_list = data.get("data", {}).get("result") or []
        items: List[Dict[str, Any]] = []
        for row in raw_list:
            bvid = str(row.get("bvid") or "")
            if not bvid:
                continue
            title = _strip_em_tags(str(row.get("title") or ""))
            desc = _strip_em_tags(str(row.get("description") or ""))
            pic = str(row.get("pic") or "")
            if pic.startswith("//"):
                pic = f"https:{pic}"
            inferred = (
                domain
                if domain in ("fish", "flower")
                else ("fish" if any(k in title + desc for k in ("鱼", "缸", "过滤", "水草")) else "flower")
            )
            items.append(
                {
                    "id": f"bili-{bvid}",
                    "platform": "bilibili",
                    "platformLabel": "Bilibili",
                    "title": title,
                    "url": f"https://www.bilibili.com/video/{bvid}",
                    "author": str(row.get("author") or "UP主"),
                    "snippet": desc or title,
                    "domain": inferred,
                    "bvid": bvid,
                    "duration": str(row.get("duration") or ""),
                    "playCount": _format_count(row.get("play")),
                    "pic": pic,
                }
            )
        return {"items": items, "channel": "bilibili_api"}
    except Exception as exc:
        ddgs_items = _search_bili_via_ddgs(keyword, domain)
        if ddgs_items:
            return {
                "items": ddgs_items,
                "channel": "ddgs_bilibili_fallback",
                "note": f"B站直连受限，已通过 DDGS 检索到 {len(ddgs_items)} 条视频",
            }
        return {
            "items": [],
            "channel": "bilibili_api",
            "note": f"B站搜索请求失败: {exc}",
        }


def _safe_json(resp: requests.Response) -> Dict[str, Any]:
    if not resp.text or not resp.text.strip():
        return {}
    try:
        data = resp.json()
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _run_local_asr_fallback(
    bvid: str, window_sec: int, cookie: str = "", with_media: bool = False
) -> tuple[List[Dict[str, Any]], Dict[str, Any], str]:
    ingest_py = os.getenv(
        "CAREMATE_INGEST_PYTHON",
        "/remote-home/LLM/miniconda3/envs/caremate_ingest/bin/python",
    )
    worker = PROJECT_ROOT / "ingest" / "asr_worker.py"
    if not Path(ingest_py).is_file() or not worker.is_file():
        return [], {}, "未找到 caremate_ingest 环境或 ingest/asr_worker.py"

    cfg = runtime_config.snapshot()
    cmd = [
        ingest_py,
        str(worker),
        "--bvid",
        bvid,
        "--window-sec",
        str(window_sec),
        "--models-root",
        str(cfg["asr_models_root"]),
        "--asr-model",
        str(cfg["asr_model"]),
        "--vad-model",
        str(cfg["vad_model"]),
        "--punc-model",
        str(cfg["punc_model"]),
    ]
    if cookie.strip():
        cmd.extend(["--cookie", cookie.strip()])
    if with_media:
        media_dir = PROJECT_ROOT / "media" / "video_frames" / bvid
        cmd.extend(["--media-dir", str(media_dir)])

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
    lines = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
    for ln in reversed(lines):
        if ln.startswith("{"):
            try:
                parsed = json.loads(ln)
                if parsed.get("ok"):
                    return parsed.get("segments") or [], parsed.get("meta") or {}, ""
                return [], {}, str(parsed.get("error") or "FunASR 转写失败")
            except Exception:
                pass
    return [], {}, (proc.stderr or "FunASR 子进程未返回有效结果")[-200:]


def get_bilibili_video_details(
    bvid: str,
    window_sec: int = 45,
    cookie: str = "",
    allow_asr: bool = True,
    with_media: bool = False,
) -> Dict[str, Any]:
    view_url = "https://api.bilibili.com/x/web-interface/view"
    resp = requests.get(
        view_url, params={"bvid": bvid}, headers=_headers(cookie), timeout=10
    )
    data = _safe_json(resp)
    cid = None
    title = bvid
    uploader = "UP主"
    desc = ""
    duration_sec = 0
    play_count = "0"

    if data and data.get("code") == 0:
        info = data.get("data", {})
        cid = info.get("cid")
        title = str(info.get("title") or bvid)
        uploader = str((info.get("owner") or {}).get("name") or "UP主")
        desc = str(info.get("desc") or "")
        duration_sec = int(info.get("duration") or 0)
        play_count = _format_count((info.get("stat") or {}).get("view"))
    elif not (allow_asr and get_asr_pipeline_status().get("ready")):
        if not data:
            raise ValueError(f"B站视频接口返回空响应 (HTTP {resp.status_code})")
        raise ValueError(data.get("message") or f"B站视频查询失败 (code={data.get('code')})")

    segments: List[Dict[str, Any]] = []
    subtitle_status = "未获取到官方 CC 字幕"

    if cid:
        for player_ep in (
            "https://api.bilibili.com/x/player/wbi/v2",
            "https://api.bilibili.com/x/player/v2",
        ):
            try:
                player_resp = requests.get(
                    player_ep,
                    params={"bvid": bvid, "cid": cid},
                    headers=_headers(cookie),
                    timeout=10,
                )
                pdata = _safe_json(player_resp)
                sub_list = (
                    ((pdata.get("data") or {}).get("subtitle") or {}).get("subtitles") or []
                )
                if sub_list:
                    sub_url = str(sub_list[0].get("subtitle_url") or "")
                    if sub_url.startswith("//"):
                        sub_url = f"https:{sub_url}"
                    if sub_url:
                        sub_json = _safe_json(
                            requests.get(sub_url, headers=_headers(cookie), timeout=10)
                        )
                        body = sub_json.get("body") or []
                        segments = _group_subtitles(bvid, body, window_sec=max(10, window_sec))
                        if segments:
                            subtitle_status = f"已获取 CC 字幕，按 {window_sec}s 聚合为 {len(segments)} 个片段"
                            break
            except Exception as exc:
                logger.warning("B站 CC 字幕拉取失败 (%s, bvid=%s): %s", player_ep, bvid, exc)
                continue

    if not segments and allow_asr and get_asr_pipeline_status().get("ready"):
        asr_segs, asr_meta, asr_err = _run_local_asr_fallback(
            bvid, window_sec, cookie, with_media=with_media
        )
        if asr_meta:
            if title == bvid and asr_meta.get("title"):
                title = str(asr_meta["title"])
            if uploader == "UP主" and asr_meta.get("uploader"):
                uploader = str(asr_meta["uploader"])
            if not desc and asr_meta.get("desc"):
                desc = str(asr_meta["desc"])
            if not duration_sec and asr_meta.get("duration"):
                duration_sec = int(asr_meta["duration"])
            if play_count == "0" and asr_meta.get("view_count"):
                play_count = _format_count(asr_meta["view_count"])
        if asr_segs:
            segments = asr_segs
            subtitle_status = f"无 CC 字幕，已通过本地 FunASR 语音转写生成 {len(segments)} 个片段"
        elif asr_err:
            subtitle_status = f"未获取到 CC 字幕；FunASR 转写跳过（{asr_err}）"

    return {
        "bvid": bvid,
        "title": title,
        "uploader": uploader,
        "desc": desc,
        "durationLabel": _format_sec(duration_sec),
        "playCount": play_count,
        "url": f"https://www.bilibili.com/video/{bvid}",
        "subtitleCount": len(segments),
        "subtitleStatus": subtitle_status,
        "segments": segments,
    }


def _group_subtitles(
    bvid: str, body: List[Dict[str, Any]], window_sec: int = 45
) -> List[Dict[str, Any]]:
    if not body:
        return []
    segments: List[Dict[str, Any]] = []
    cur_start = float(body[0].get("from", 0.0))
    cur_end = cur_start
    texts: List[str] = []

    for idx, line in enumerate(body, start=1):
        f_sec = float(line.get("from", 0.0))
        t_sec = float(line.get("to", f_sec))
        txt = str(line.get("content") or "").strip()
        if not txt:
            continue
        if texts and (f_sec - cur_start) >= window_sec:
            segments.append(
                {
                    "segmentId": f"{bvid}-seg-{len(segments) + 1}",
                    "startSec": int(cur_start),
                    "endSec": int(cur_end),
                    "timestamp": f"{_format_sec(cur_start)} - {_format_sec(cur_end)}",
                    "deepUrl": f"https://www.bilibili.com/video/{bvid}?t={int(cur_start)}",
                    "text": " ".join(texts),
                }
            )
            cur_start = f_sec
            texts = []
        cur_end = max(cur_end, t_sec)
        texts.append(txt)

    if texts:
        segments.append(
            {
                "segmentId": f"{bvid}-seg-{len(segments) + 1}",
                "startSec": int(cur_start),
                "endSec": int(cur_end),
                "timestamp": f"{_format_sec(cur_start)} - {_format_sec(cur_end)}",
                "deepUrl": f"https://www.bilibili.com/video/{bvid}?t={int(cur_start)}",
                "text": " ".join(texts),
            }
        )
    return segments


def verify_bilibili_cookie(cookie: str = "") -> Dict[str, Any]:
    try:
        resp = requests.get(
            "https://api.bilibili.com/x/web-interface/nav",
            headers=_headers(cookie),
            timeout=8,
        )
        data = resp.json()
        d = data.get("data") or {}
        is_login = bool(d.get("isLogin"))
        uname = d.get("uname")
        return {
            "reachable": True,
            "isLogin": is_login,
            "uname": uname,
            "message": f"已登录：{uname}" if is_login else "未登录（仅支持游客态基础检索）",
        }
    except Exception as exc:
        return {
            "reachable": False,
            "isLogin": False,
            "message": f"无法访问 B站接口: {exc}",
        }


def generate_bili_qrcode() -> Dict[str, str]:
    resp = requests.get(
        "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
        headers=_BILI_HEADERS,
        timeout=8,
    )
    data = resp.json()
    if data.get("code") != 0:
        raise ValueError(data.get("message") or "生成二维码失败")
    d = data["data"]
    qr_url = str(d["url"])
    qr_key = str(d["qrcode_key"])
    # Render minimal SVG/PNG-free data URL fallback if qrcode pkg is not installed
    qr_data_url = ""
    try:
        import qrcode  # type: ignore

        img = qrcode.make(qr_url)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        qr_data_url = f"data:image/png;base64,{b64}"
    except Exception:
        qr_data_url = ""
    return {"qrcodeKey": qr_key, "url": qr_url, "qrImageDataUrl": qr_data_url}


def poll_bili_qrcode(qrcode_key: str) -> Dict[str, Any]:
    resp = requests.get(
        "https://passport.bilibili.com/x/passport-login/web/qrcode/poll",
        params={"qrcode_key": qrcode_key},
        headers=_BILI_HEADERS,
        timeout=8,
    )
    data = resp.json()
    if data.get("code") != 0:
        return {"status": "error", "code": int(data.get("code", -1)), "message": str(data.get("message", "轮询失败"))}
    d = data.get("data") or {}
    code = int(d.get("code", -1))
    if code == 86101:
        return {"status": "pending", "code": code, "message": "等待扫码"}
    if code == 86090:
        return {"status": "scanned", "code": code, "message": "已扫码，请在手机端确认"}
    if code == 86038:
        return {"status": "expired", "code": code, "message": "二维码已过期"}
    if code == 0:
        cookies = resp.cookies.get_dict()
        sessdata = cookies.get("SESSDATA", "")
        bili_jct = cookies.get("bili_jct", "")
        dede_uid = cookies.get("DedeUserID", "")
        raw_cookie = "; ".join(f"{k}={v}" for k, v in cookies.items())
        nav = verify_bilibili_cookie(raw_cookie)
        return {
            "status": "confirmed",
            "code": 0,
            "message": "登录成功",
            "uname": nav.get("uname"),
            "credentials": {
                "accountLabel": nav.get("uname") or "B站账号",
                "sessdata": sessdata,
                "biliJct": bili_jct,
                "dedeUserId": dede_uid,
                "rawCookie": raw_cookie,
            },
        }
    return {"status": "error", "code": code, "message": str(d.get("message", "未知状态"))}


def ingest_bilibili_video(
    bvid: str, domain: str, window_sec: int = 45, cookie: str = ""
) -> Dict[str, Any]:
    details = get_bilibili_video_details(
        bvid, window_sec=window_sec, cookie=cookie, with_media=True
    )
    segments = details.get("segments") or []
    created = 0
    images_created = 0
    if segments:
        for seg in segments:
            extra: Dict[str, Any] = {
                "bvid": bvid,
                "url": seg["deepUrl"],
                "timestampRange": seg["timestamp"],
            }
            if seg.get("imageUrl"):
                extra["imageUrl"] = seg["imageUrl"]
            recs = kb_store.add_chunks(
                title=f"{details['title']} [{seg['timestamp']}]",
                content=seg["text"],
                domain=domain,
                collection="video_segments",
                citation=f"B站 {bvid} ({seg['timestamp']})",
                source_label=f"Bilibili · {details['uploader']}",
                extra_metadata=extra,
            )
            created += len(recs)
            if seg.get("imageUrl"):
                img_recs = kb_store.add_chunks(
                    title=f"{details['title']} 关键画面 [{seg['timestamp']}]",
                    content=seg["text"][:300],
                    domain=domain,
                    collection="images",
                    citation=f"B站 {bvid} ({seg['timestamp']})",
                    source_label=f"Bilibili 视频帧 · {details['uploader']}",
                    extra_metadata={
                        "bvid": bvid,
                        "url": seg["deepUrl"],
                        "timestampRange": seg["timestamp"],
                        "imageUrl": seg["imageUrl"],
                    },
                )
                images_created += len(img_recs)
    else:
        summary_text = f"视频标题：{details['title']}\nUP主：{details['uploader']}\n简介：{details['desc']}"
        recs = kb_store.add_chunks(
            title=details["title"],
            content=summary_text,
            domain=domain,
            collection="video_segments",
            citation=f"B站 {bvid}",
            source_label=f"Bilibili · {details['uploader']}",
            extra_metadata={"bvid": bvid, "url": details["url"]},
        )
        created += len(recs)

    return {
        "ok": True,
        "chunksCreated": created + images_created,
        "message": (
            f"已将 {details['title']} 写入向量库（新增 {created} 条语音片段"
            + (f"、{images_created} 张关键帧/GIF" if images_created else "")
            + "）"
        ),
    }
