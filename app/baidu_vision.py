"""Baidu Cloud Animal/Plant Image Recognition helper for CareMate."""

from __future__ import annotations

import logging
import time
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

import httpx

from app.config import runtime_config


logger = logging.getLogger(__name__)

_TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token"
_COMBINATION_URL = (
    "https://aip.baidubce.com/api/v1/solution/direct/imagerecognition/combination"
)
_ANIMAL_URL = "https://aip.baidubce.com/rest/2.0/image-classify/v1/animal"
_PLANT_URL = "https://aip.baidubce.com/rest/2.0/image-classify/v1/plant"

_TOKEN_CACHE: Dict[Tuple[str, str], Tuple[str, float]] = {}


def _strip_data_url(image_b64: str) -> str:
    raw = (image_b64 or "").strip()
    if raw.startswith("data:") and "," in raw:
        return raw.split(",", 1)[1].strip()
    return raw


def _get_access_token(api_key: str, secret_key: str, timeout: float = 10.0) -> str:
    cache_key = (api_key, secret_key)
    cached = _TOKEN_CACHE.get(cache_key)
    now = time.monotonic()
    if cached and cached[1] > now + 60:
        return cached[0]

    params = {
        "grant_type": "client_credentials",
        "client_id": api_key,
        "client_secret": secret_key,
    }
    with httpx.Client(timeout=timeout, trust_env=False) as client:
        resp = client.post(_TOKEN_URL, params=params)
        resp.raise_for_status()
        data = resp.json()

    token = str(data.get("access_token") or "").strip()
    if not token:
        err = data.get("error_description") or data.get("error") or data
        raise RuntimeError(f"获取百度 access_token 失败：{err}")

    expires_in = int(data.get("expires_in") or 2592000)
    _TOKEN_CACHE[cache_key] = (token, now + expires_in)
    return token


def _parse_items(raw_items: Any, kind: str, top_num: int = 3) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    for item in (raw_items or [])[:top_num]:
        name = str(item.get("name") or item.get("keyword") or "").strip()
        if not name or name in ("非动物", "非植物"):
            continue
        score = float(item.get("score") or 0.0)
        baike = item.get("baike_info") or {}
        results.append(
            {
                "kind": kind,
                "name": name,
                "score": score,
                "baike_url": str(baike.get("baike_url") or "").strip(),
                "description": str(baike.get("description") or "").strip(),
            }
        )
    return results


def _call_combination(
    image_b64: str, access_token: str, domain: Optional[str], baike_num: int = 2
) -> List[Dict[str, Any]]:
    if domain == "fish":
        scenes = ["animal", "advanced_general"]
    elif domain == "flower":
        scenes = ["plant", "advanced_general"]
    else:
        scenes = ["animal", "plant", "advanced_general"]

    scene_conf: Dict[str, Any] = {"advanced_general": {"baike_num": baike_num}}
    if "animal" in scenes:
        scene_conf["animal"] = {"baike_num": baike_num, "top_num": 3}
    if "plant" in scenes:
        scene_conf["plant"] = {"baike_num": baike_num}

    url = f"{_COMBINATION_URL}?access_token={urllib.parse.quote(access_token)}"
    with httpx.Client(timeout=15.0, trust_env=False) as client:
        resp = client.post(
            url,
            headers={
                "Content-Type": "application/json;charset=utf-8",
                "Accept": "application/json",
            },
            json={"image": image_b64, "scenes": scenes, "sceneConf": scene_conf},
        )
        resp.raise_for_status()
        data = resp.json()

    if "error_code" in data:
        raise RuntimeError(f"{data.get('error_code')}: {data.get('error_msg')}")

    result_map = data.get("result") or {}
    candidates: List[Dict[str, Any]] = []
    for scene in ("animal", "plant", "advanced_general"):
        block = result_map.get(scene)
        if isinstance(block, dict) and "error_code" not in block:
            candidates.extend(_parse_items(block.get("result"), kind=scene))
    return candidates


def _call_single(
    endpoint: str,
    image_b64: str,
    access_token: str = "",
    bearer_token: str = "",
    baike_num: int = 2,
) -> List[Dict[str, Any]]:
    headers = {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
    }
    url = endpoint
    if access_token:
        url = f"{endpoint}?access_token={urllib.parse.quote(access_token)}"
    elif bearer_token:
        headers["Authorization"] = f"Bearer {bearer_token}"

    form: Dict[str, str] = {"image": image_b64, "baike_num": str(baike_num)}
    if endpoint == _ANIMAL_URL:
        form["top_num"] = "3"

    with httpx.Client(timeout=12.0, trust_env=False) as client:
        resp = client.post(
            url, headers=headers, content=urllib.parse.urlencode(form).encode("utf-8")
        )
        resp.raise_for_status()
        data = resp.json()

    if "error_code" in data:
        raise RuntimeError(f"{data.get('error_code')}: {data.get('error_msg')}")

    kind = "animal" if endpoint == _ANIMAL_URL else "plant"
    return _parse_items(data.get("result"), kind=kind)


def identify_species_baidu_b64(
    image_b64: str, domain: Optional[str] = None
) -> Dict[str, Any]:
    """Identify animal/plant species from base64 image via Baidu Vision API."""
    cfg = runtime_config.snapshot()
    ak = str(cfg.get("baidu_api_key") or "").strip()
    sk = str(cfg.get("baidu_secret_key") or "").strip()
    bearer = str(cfg.get("baidu_bearer_token") or "").strip()
    if bearer.lower().startswith("bearer "):
        bearer = bearer[7:].strip()

    access_token = ""
    if ak and sk:
        access_token = _get_access_token(ak, sk)
    elif not bearer:
        return {"ok": False, "items": [], "summary": "", "citations": []}

    raw_b64 = _strip_data_url(image_b64)
    candidates: List[Dict[str, Any]] = []
    errors: List[str] = []

    if access_token:
        try:
            candidates = _call_combination(raw_b64, access_token, domain)
        except Exception as exc:
            logger.warning("百度组合识别失败，回退单接口: %s", exc)
            errors.append(str(exc))

    if not candidates:
        targets = (
            [(_ANIMAL_URL)]
            if domain == "fish"
            else [(_PLANT_URL)]
            if domain == "flower"
            else [_ANIMAL_URL, _PLANT_URL]
        )
        for ep in targets:
            try:
                candidates.extend(
                    _call_single(
                        ep, raw_b64, access_token=access_token, bearer_token=bearer
                    )
                )
            except Exception as exc:
                errors.append(str(exc))

    candidates.sort(key=lambda x: x["score"], reverse=True)
    top_items = candidates[:3]
    if not top_items:
        return {
            "ok": False,
            "items": [],
            "summary": f"百度识图未命中（{'; '.join(errors)}）" if errors else "百度识图未命中",
            "citations": [],
        }

    lines: List[str] = []
    citations: List[str] = []
    for item in top_items:
        line = f"{item['name']} (置信度 {item['score']:.2f})"
        if item["description"]:
            line += f"：{item['description'][:120]}"
        lines.append(line)
        if item["baike_url"]:
            citations.append(f"百度百科·{item['name']} ({item['baike_url']})")

    return {
        "ok": True,
        "items": top_items,
        "summary": "；".join(lines),
        "citations": citations,
    }
