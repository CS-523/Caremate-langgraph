"""Offline Bilibili audio download (yt-dlp) + FunASR local transcription worker.

Intended to be executed inside the `caremate_ingest` conda environment.
Outputs JSON to stdout: {"ok": True, "segments": [...]} or {"ok": False, "error": "..."}.
"""

from __future__ import annotations

import argparse
import json
import logging
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

import imageio_ffmpeg
import torch
import yt_dlp
from funasr import AutoModel


logger = logging.getLogger(__name__)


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


def _extract_segment_media(
    video_path: Path,
    ffmpeg_exe: str,
    bvid: str,
    segments: List[Dict[str, Any]],
    media_dir: Path,
    max_gif_sec: float = 10.0,
) -> None:
    """Use PySceneDetect scene intervals + ffmpeg to extract a keyframe JPG and scene-aligned GIF."""
    if not video_path.is_file() or not segments:
        return
    media_dir.mkdir(parents=True, exist_ok=True)

    scenes: List[tuple[float, float]] = []
    try:
        from scenedetect import ContentDetector, SceneManager, open_video

        video = open_video(str(video_path))
        sm = SceneManager()
        sm.add_detector(ContentDetector(threshold=27.0))
        sm.detect_scenes(video, show_progress=False)
        for s_time, e_time in sm.get_scene_list():
            scenes.append((s_time.get_seconds(), e_time.get_seconds()))
    except Exception as exc:
        logger.warning("PySceneDetect 场景检测失败，将按时间窗口切分 (%s): %s", video_path.name, exc)
        scenes = []

    for idx, seg in enumerate(segments, start=1):
        s_sec = float(seg.get("startSec", 0))
        e_sec = max(s_sec + 1.0, float(seg.get("endSec", s_sec + 10)))

        # Pick the longest PySceneDetect scene overlapping this segment
        overlaps: List[tuple[float, float]] = []
        for sc_start, sc_end in scenes:
            ov_start = max(s_sec, sc_start)
            ov_end = min(e_sec, sc_end)
            if ov_end > ov_start:
                overlaps.append((ov_start, ov_end))

        if overlaps:
            best_start, best_end = max(overlaps, key=lambda pair: pair[1] - pair[0])
            gif_start = best_start
            gif_duration = min(max_gif_sec, max(2.0, best_end - best_start))
            t_key = (best_start + best_end) / 2.0
        else:
            gif_start = s_sec
            gif_duration = min(max_gif_sec, max(2.0, e_sec - s_sec))
            t_key = s_sec + gif_duration / 2.0

        jpg_path = media_dir / f"seg_{idx}.jpg"
        gif_path = media_dir / f"seg_{idx}.gif"

        try:
            subprocess.run(
                [
                    ffmpeg_exe, "-y", "-ss", f"{t_key:.2f}", "-i", str(video_path),
                    "-frames:v", "1", "-q:v", "3", str(jpg_path),
                ],
                capture_output=True,
                timeout=30,
            )
        except Exception as exc:
            logger.warning("ffmpeg 截取关键帧失败 (%s seg_%d): %s", bvid, idx, exc)

        try:
            subprocess.run(
                [
                    ffmpeg_exe, "-y", "-ss", f"{gif_start:.2f}", "-t", f"{gif_duration:.2f}",
                    "-i", str(video_path),
                    "-vf", "fps=6,scale=360:-1:flags=lanczos",
                    "-loop", "0", str(gif_path),
                ],
                capture_output=True,
                timeout=60,
            )
        except Exception as exc:
            logger.warning("ffmpeg 生成 GIF 动图失败 (%s seg_%d): %s", bvid, idx, exc)

        if gif_path.is_file() and gif_path.stat().st_size > 0:
            seg["imageUrl"] = f"/api/media/video_frames/{bvid}/seg_{idx}.gif"
            seg["gifDuration"] = round(gif_duration, 1)
        elif jpg_path.is_file() and jpg_path.stat().st_size > 0:
            seg["imageUrl"] = f"/api/media/video_frames/{bvid}/seg_{idx}.jpg"
        if jpg_path.is_file() and jpg_path.stat().st_size > 0:
            seg["frameUrl"] = f"/api/media/video_frames/{bvid}/seg_{idx}.jpg"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bvid", required=True)
    parser.add_argument("--window-sec", type=int, default=45)
    parser.add_argument("--cookie", default="")
    parser.add_argument("--models-root", required=True)
    parser.add_argument("--asr-model", required=True)
    parser.add_argument("--vad-model", required=True)
    parser.add_argument("--punc-model", required=True)
    parser.add_argument("--media-dir", default="")
    args = parser.parse_args()

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"caremate_asr_{args.bvid}_"))
    try:
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        out_tmpl = str(tmp_dir / "%(id)s.%(ext)s")
        want_media = bool(args.media_dir.strip())
        ydl_opts: Dict[str, Any] = {
            "format": (
                "best[height<=480][ext=mp4]/bestvideo[height<=480]+bestaudio/best"
                if want_media
                else "bestaudio/best"
            ),
            "outtmpl": out_tmpl,
            "ffmpeg_location": ffmpeg_exe,
            "quiet": True,
            "no_warnings": True,
        }
        if not want_media:
            ydl_opts["postprocessors"] = [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "wav",
                    "preferredquality": "192",
                }
            ]
            ydl_opts["postprocessor_args"] = ["-ar", "16000", "-ac", "1"]
        if args.cookie.strip():
            ydl_opts["http_headers"] = {
                "Cookie": args.cookie.strip(),
                "Referer": "https://www.bilibili.com/",
            }

        video_url = f"https://www.bilibili.com/video/{args.bvid}"
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info_dict = ydl.extract_info(video_url, download=True) or {}

        video_file: Optional[Path] = None
        if want_media:
            media_candidates = [
                p for p in tmp_dir.iterdir()
                if p.is_file() and p.suffix.lower() in {".mp4", ".mkv", ".webm", ".flv"}
            ]
            if not media_candidates:
                media_candidates = [p for p in tmp_dir.iterdir() if p.is_file()]
            if not media_candidates:
                raise RuntimeError("yt-dlp 未能下载视频文件")
            video_file = media_candidates[0]
            wav_path = tmp_dir / "audio_16k.wav"
            subprocess.run(
                [
                    ffmpeg_exe, "-y", "-i", str(video_file),
                    "-vn", "-ar", "16000", "-ac", "1", str(wav_path),
                ],
                check=True,
                capture_output=True,
                timeout=60,
            )
        else:
            wav_files = list(tmp_dir.glob("*.wav"))
            if not wav_files:
                raise RuntimeError("yt-dlp 未能提取到音频 wav 文件")
            wav_path = wav_files[0]

        device = "cuda:0" if torch.cuda.is_available() else "cpu"
        model = AutoModel(
            model=_resolve_model(args.models_root, args.asr_model),
            vad_model=_resolve_model(args.models_root, args.vad_model),
            punc_model=_resolve_model(args.models_root, args.punc_model),
            device=device,
            disable_update=True,
        )
        res = model.generate(input=str(wav_path), batch_size_s=300)
        item = res[0] if isinstance(res, list) and res else {}
        segments = _group_sentences(
            args.bvid,
            item.get("sentence_info") or [],
            str(item.get("text") or ""),
            max(10, args.window_sec),
        )
        if want_media and video_file is not None:
            _extract_segment_media(
                video_file,
                ffmpeg_exe,
                args.bvid,
                segments,
                Path(args.media_dir.strip()),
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
