"""Runtime configuration for CareMate FastAPI + LangGraph backend."""

from __future__ import annotations

import json
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict
from urllib.parse import urlparse


PROJECT_ROOT = Path(__file__).resolve().parent.parent
SETTINGS_FILE = PROJECT_ROOT / "runtime_settings.json"

_PERSISTED_FIELDS = (
    "llm_endpoint",
    "llm_model",
    "vlm_model",
    "embedding_endpoint",
    "embedding_model",
    "clip_model",
    "asr_models_root",
    "asr_model",
    "vad_model",
    "punc_model",
    "text_strong_score",
    "text_weak_score",
    "top_k",
    "max_iterations",
    "default_chunk_tokens",
    "enable_mineru_ocr",
)


def is_local_endpoint(url: str) -> bool:
    """Return True when the URL targets loopback so callers can bypass HTTP proxies."""
    host = (urlparse(url).hostname or "").lower()
    return host in {"localhost", "127.0.0.1", "::1", "0.0.0.0"}


@dataclass
class RuntimeConfig:
    """Thread-safe mutable runtime settings synchronized with frontend /api/settings."""

    qdrant_path: str = field(
        default_factory=lambda: os.getenv(
            "CAREMATE_QDRANT_PATH", str(PROJECT_ROOT / "qdrant_storage")
        )
    )
    llm_endpoint: str = field(
        default_factory=lambda: os.getenv(
            "CAREMATE_LLM_ENDPOINT", "http://localhost:11434/v1"
        )
    )
    llm_model: str = field(
        default_factory=lambda: os.getenv(
            "CAREMATE_LLM_MODEL",
            "modelscope.cn/Qwen/Qwen3-VL-4B-Instruct-GGUF:Q8_0",
        )
    )
    vlm_model: str = field(
        default_factory=lambda: os.getenv(
            "CAREMATE_VLM_MODEL",
            "modelscope.cn/Qwen/Qwen3-VL-4B-Instruct-GGUF:Q8_0",
        )
    )
    llm_api_key: str = field(
        default_factory=lambda: os.getenv("CAREMATE_LLM_API_KEY", "ollama")
    )
    embedding_endpoint: str = field(
        default_factory=lambda: os.getenv(
            "CAREMATE_EMBEDDING_ENDPOINT", "http://localhost:8002/v1"
        )
    )
    embedding_model: str = field(
        default_factory=lambda: os.getenv(
            "CAREMATE_EMBEDDING_MODEL", "Qwen3-Embedding-0.6B"
        )
    )
    clip_model: str = ""
    asr_models_root: str = ""
    asr_model: str = ""
    vad_model: str = ""
    punc_model: str = ""
    text_strong_score: float = 0.65
    text_weak_score: float = 0.35
    top_k: int = 5
    max_iterations: int = 3
    default_chunk_tokens: int = 400
    enable_mineru_ocr: bool = False
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def __post_init__(self) -> None:
        self._load_persisted()

    def _load_persisted(self) -> None:
        if not SETTINGS_FILE.is_file():
            return
        try:
            saved = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(saved, dict):
            return
        with self._lock:
            for attr in _PERSISTED_FIELDS:
                if attr in saved and saved[attr] is not None:
                    setattr(self, attr, saved[attr])

    def _save_persisted_locked(self) -> None:
        data = {attr: getattr(self, attr) for attr in _PERSISTED_FIELDS}
        SETTINGS_FILE.write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    def update_from_dict(self, data: Dict[str, Any]) -> None:
        """Apply camelCase settings payload from the frontend."""
        mapping = {
            "llmEndpoint": "llm_endpoint",
            "llmModel": "llm_model",
            "vlmModel": "vlm_model",
            "embeddingEndpoint": "embedding_endpoint",
            "embeddingModel": "embedding_model",
            "clipModel": "clip_model",
            "asrModelsRoot": "asr_models_root",
            "asrModel": "asr_model",
            "vadModel": "vad_model",
            "puncModel": "punc_model",
            "textStrongScore": "text_strong_score",
            "textWeakScore": "text_weak_score",
            "topK": "top_k",
            "maxIterations": "max_iterations",
            "defaultChunkTokens": "default_chunk_tokens",
            "enableMineruOcr": "enable_mineru_ocr",
        }
        with self._lock:
            for src_key, attr in mapping.items():
                if src_key in data and data[src_key] is not None:
                    setattr(self, attr, data[src_key])
            self._save_persisted_locked()

    def snapshot(self) -> Dict[str, Any]:
        """Return a thread-safe copy of key runtime settings."""
        with self._lock:
            return {
                "qdrant_path": self.qdrant_path,
                "llm_endpoint": self.llm_endpoint,
                "llm_model": self.llm_model,
                "vlm_model": self.vlm_model,
                "llm_api_key": self.llm_api_key,
                "embedding_endpoint": self.embedding_endpoint,
                "embedding_model": self.embedding_model,
                "text_strong_score": self.text_strong_score,
                "text_weak_score": self.text_weak_score,
                "top_k": self.top_k,
                "max_iterations": self.max_iterations,
                "default_chunk_tokens": self.default_chunk_tokens,
                "enable_mineru_ocr": self.enable_mineru_ocr,
            }


runtime_config = RuntimeConfig()
