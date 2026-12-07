"""Web search (DDGS / Tavily) and main-text extraction (Trafilatura)."""

from __future__ import annotations

import hashlib
import logging
import os
from typing import Any, Dict, List
from urllib.parse import urlparse

import requests
import trafilatura
from ddgs import DDGS

logger = logging.getLogger(__name__)


_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    )
}


def fetch_clean_markdown(url: str, max_chars: int = 1800) -> str:
    """Download a page with requests and extract clean text via trafilatura."""
    if not url or not url.startswith(("http://", "https://")):
        return ""
    try:
        resp = requests.get(url, headers=_HEADERS, timeout=8)
        resp.raise_for_status()
        extracted = trafilatura.extract(
            resp.text,
            include_comments=False,
            include_tables=True,
            output_format="markdown",
        )
        if not extracted:
            return ""
        return extracted.strip()[:max_chars]
    except Exception as exc:
        logger.warning("网页正文提取失败 (%s): %s", url, exc)
        return ""


def search_web_with_extract(
    query: str, max_results: int = 4, fetch_top_n: int = 2
) -> List[Dict[str, str]]:
    """Search via DDGS (with query-shortening & Tavily fallback) and extract page bodies."""
    results: List[Dict[str, str]] = []
    queries_to_try = [query.strip()]
    parts = query.strip().split()
    if len(parts) > 3:
        queries_to_try.append(" ".join(parts[:3]))
    if len(parts) > 2:
        queries_to_try.append(" ".join(parts[:2]))

    for q in queries_to_try:
        try:
            raw = list(DDGS().text(q, max_results=max_results))
            for item in raw:
                results.append(
                    {
                        "title": str(item.get("title") or ""),
                        "url": str(item.get("href") or ""),
                        "snippet": str(item.get("body") or ""),
                        "content": "",
                    }
                )
            if results:
                break
        except Exception as exc:
            logger.warning("DDGS 检索失败 (query=%s): %s", q, exc)
            results = []

    if not results and os.getenv("TAVILY_API_KEY"):
        try:
            from tavily import TavilyClient

            client = TavilyClient(api_key=os.getenv("TAVILY_API_KEY"))
            resp = client.search(query=query, max_results=max_results)
            for item in resp.get("results", []):
                results.append(
                    {
                        "title": str(item.get("title") or ""),
                        "url": str(item.get("url") or ""),
                        "snippet": str(item.get("content") or ""),
                        "content": "",
                    }
                )
        except Exception as exc:
            logger.warning("Tavily 检索失败 (query=%s): %s", query, exc)

    for item in results[:fetch_top_n]:
        body = fetch_clean_markdown(item["url"])
        if body:
            item["content"] = body

    return results


def search_tieba_and_forums(
    keyword: str, platform: str = "all", domain: str = "auto"
) -> List[Dict[str, Any]]:
    """Search Baidu Tieba and hobbyist forums using DDGS site-scoped queries."""
    domain_hint = "观赏鱼 养鱼" if domain == "fish" else "养花 绿植" if domain == "flower" else ""
    if platform == "tieba":
        query = f"site:tieba.baidu.com {keyword} {domain_hint}".strip()
    elif platform == "forum":
        query = f"(site:bbs.tropica.cn OR site:ctafish.com OR site:iyanghua.com) {keyword}".strip()
    else:
        query = f"{keyword} {domain_hint} (贴吧 OR 论坛 OR 养护经验)".strip()

    cards: List[Dict[str, Any]] = []
    try:
        raw = list(DDGS().text(query, max_results=8))
    except Exception as exc:
        logger.warning("贴吧/论坛检索失败 (query=%s): %s", query, exc)
        raw = []

    for item in raw:
        url = str(item.get("href") or "")
        host = urlparse(url).netloc.lower()
        is_tieba = "tieba.baidu.com" in host
        card_platform = "tieba" if is_tieba else "forum"
        if platform in ("tieba", "forum") and card_platform != platform:
            continue
        title = str(item.get("title") or "未命名帖子")
        snippet = str(item.get("body") or "")
        inferred_domain = (
            domain
            if domain in ("fish", "flower")
            else ("fish" if any(k in title + snippet for k in ("鱼", "缸", "过滤", "水草")) else "flower")
        )
        uid = hashlib.md5(url.encode("utf-8")).hexdigest()[:12]
        cards.append(
            {
                "id": f"{card_platform}-{uid}",
                "platform": card_platform,
                "platformLabel": "百度贴吧" if is_tieba else (host or "养护论坛"),
                "title": title,
                "url": url,
                "author": host or "社区网友",
                "snippet": snippet,
                "domain": inferred_domain,
            }
        )
    return cards
