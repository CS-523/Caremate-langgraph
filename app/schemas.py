"""Pydantic schemas aligned with web/src/services/caremateApi.ts."""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field


CareDomain = Literal["auto", "fish", "flower"]
StrictDomain = Literal["fish", "flower"]
KnowledgeCollection = Literal[
    "text_chunks", "video_segments", "images", "crawled_notes", "case_memory"
]


class ChatStreamRequest(BaseModel):
    text: str
    session_id: str = "default-session"
    domain: CareDomain = "auto"
    allow_web: bool = True
    history_text: str = ""
    image_base64: Optional[str] = None


class SettingsUpdateRequest(BaseModel):
    llmEndpoint: Optional[str] = None
    llmModel: Optional[str] = None
    vlmModel: Optional[str] = None
    embeddingEndpoint: Optional[str] = None
    embeddingModel: Optional[str] = None
    clipModel: Optional[str] = None
    asrModelsRoot: Optional[str] = None
    asrModel: Optional[str] = None
    vadModel: Optional[str] = None
    puncModel: Optional[str] = None
    baiduApiKey: Optional[str] = None
    baiduSecretKey: Optional[str] = None
    baiduBearerToken: Optional[str] = None
    textStrongScore: Optional[float] = None
    textWeakScore: Optional[float] = None
    topK: Optional[int] = None
    maxIterations: Optional[int] = None
    defaultChunkTokens: Optional[int] = None
    enableMineruOcr: Optional[bool] = None


class TestEndpointsRequest(BaseModel):
    llmEndpoint: str = ""
    llmModel: str = ""
    vlmModel: str = ""
    embeddingEndpoint: str = ""
    embeddingModel: str = ""


class CreateKbNoteRequest(BaseModel):
    title: str
    content: str
    domain: StrictDomain = "fish"
    collection: Literal["crawled_notes", "text_chunks", "case_memory"] = "crawled_notes"
    chapter: Optional[str] = None
    citation: Optional[str] = None
    source_label: Optional[str] = None
    chunk_tokens: int = Field(default=400, ge=50, le=4000)
    feedback: Optional[Literal["positive", "negative"]] = None
    verified_citations: Optional[List[str]] = None


class ToggleKbItemRequest(BaseModel):
    enabled: bool


class BilibiliIngestRequest(BaseModel):
    bvid: str
    domain: StrictDomain = "fish"
    window_sec: int = 45


class DomainKeywordRequest(BaseModel):
    domain: StrictDomain
    keyword: str = Field(..., min_length=1, max_length=20)
