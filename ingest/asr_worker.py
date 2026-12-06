"""Offline Bilibili audio download (yt-dlp) + FunASR local transcription worker.

Intended to be executed inside the `caremate_ingest` conda environment.
Outputs JSON to stdout: {"ok": True, "segments": [...]} or {"ok": False, "error": "..."}.
"""

from __future__ import annotations

import argparse
import json
import shutil
import tempfile
from pathlib import Path
from typing import Any, Dict, List

import imageio_ffmpeg
import torch
import yt_dlp
from funasr import AutoModel


def _resolve_model(root: str, model_id: str) -> str:
    base = Path(root)
    for p in (
        base / model_id,
        base / model_id.replace("/", "--"),
        base / "iic" / model_id.replace("/", "--"),
        base / "iic" / model_id.split("/")[-1],
    ):
        if p.is_dir():
            snaps = p / "snapshots"
            if snaps.is_dir():
                for child in sorted(snaps.iterdir()):
                    if child.is_dir() and (
                        (child / "config.yaml").is_file()
                        or (child / "configuration.json").is_file()
                    ):
                        return str(child)
            return str(p)
    return model_id


def _format_sec(sec: float) -> str:
    total = max(0, int(sec))
    m, s = divmod(total, 60)
    h, m = divmod(m, 60)
    return f"{h:02d}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def _group_sentences(
    bvid: str, sentence_info: List[Dict[str, Any]], full_text: str, window_sec: int
) -> List[Dict[str, Any]]:
    if not sentence_info:
        if not full_text.strip():
            return []
        return [
            {
                "segmentId": f"{bvid}-asr-1",
                "startSec": 0,
                "endSec": window_sec,
                "timestamp": f"00:00 - {_format_sec(window_sec)}",
                "deepUrl": f"https://www.bilibili.com/video/{bvid}?t=0",
                "text": full_text.strip(),
            }
        ]

    segments: List[Dict[str, Any]] = []
    cur_start = float(sentence_info[0].get("start", 0)) / 1000.0
    cur_end = cur_start
    texts: List[str] = []

    for sent in sentence_info:
        s_sec = float(sent.get("start", 0)) / 1000.0
        e_sec = float(sent.get("end", s_sec * 1000)) / 1000.0
        txt = str(sent.get("text") or "").strip()
        if not txt:
            continue
        if texts and (s_sec - cur_start) >= window_sec:
            segments.append(
                {
                    "segmentId": f"{bvid}-asr-{len(segments) + 1}",
                    "startSec": int(cur_start),
                    "endSec": int(cur_end),
                    "timestamp": f"{_format_sec(cur_start)} - {_format_sec(cur_end)}",
                    "deepUrl": f"https://www.bilibili.com/video/{bvid}?t={int(cur_start)}",
                    "text": "".join(texts),
                }
            )
            cur_start = s_sec
            texts = []
        cur_end = max(cur_end, e_sec)
        texts.append(txt)

    if texts:
        segments.append(
            {
                "segmentId": f"{bvid}-asr-{len(segments) + 1}",
                "startSec": int(cur_start),
                "endSec": int(cur_end),
                "timestamp": f"{_format_sec(cur_start)} - {_format_sec(cur_end)}",
                "deepUrl": f"https://www.bilibili.com/video/{bvid}?t={int(cur_start)}",
                "text": "".join(texts),
            }
        )
    return segments


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bvid", required=True)
    parser.add_argument("--window-sec", type=int, default=45)
    parser.add_argument("--cookie", default="")
    parser.add_argument("--models-root", required=True)
    parser.add_argument("--asr-model", required=True)
    parser.add_argument("--vad-model", required=True)
    parser.add_argument("--punc-model", required=True)
    args = parser.parse_args()

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"caremate_asr_{args.bvid}_"))
    try:
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        out_tmpl = str(tmp_dir / "%(id)s.%(ext)s")
        ydl_opts: Dict[str, Any] = {
            "format": "bestaudio/best",
            "outtmpl": out_tmpl,
            "ffmpeg_location": ffmpeg_exe,
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "wav",
                    "preferredquality": "192",
                }
            ],
            "postprocessor_args": ["-ar", "16000", "-ac", "1"],
            "quiet": True,
            "no_warnings": True,
        }
        if args.cookie.strip():
            ydl_opts["http_headers"] = {
                "Cookie": args.cookie.strip(),
                "Referer": "https://www.bilibili.com/",
            }

        video_url = f"https://www.bilibili.com/video/{args.bvid}"
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info_dict = ydl.extract_info(video_url, download=True) or {}

        wav_files = list(tmp_dir.glob("*.wav"))
        if not wav_files:
            raise RuntimeError("yt-dlp 未能提取到音频 wav 文件")

        device = "cuda:0" if torch.cuda.is_available() else "cpu"
        model = AutoModel(
            model=_resolve_model(args.models_root, args.asr_model),
            vad_model=_resolve_model(args.models_root, args.vad_model),
            punc_model=_resolve_model(args.models_root, args.punc_model),
            device=device,
            disable_update=True,
        )
        res = model.generate(input=str(wav_files[0]), batch_size_s=300)
        item = res[0] if isinstance(res, list) and res else {}
        segments = _group_sentences(
            args.bvid,
            item.get("sentence_info") or [],
            str(item.get("text") or ""),
            max(10, args.window_sec),
        )
        meta = {
            "title": str(info_dict.get("title") or args.bvid),
            "uploader": str(info_dict.get("uploader") or "UP主"),
            "desc": str(info_dict.get("description") or ""),
            "duration": int(info_dict.get("duration") or 0),
            "view_count": info_dict.get("view_count") or 0,
        }
        print(json.dumps({"ok": True, "segments": segments, "meta": meta}, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
