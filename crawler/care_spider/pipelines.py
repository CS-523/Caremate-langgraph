# -*- coding: utf-8 -*-
"""爬虫数据管道（方案 3.2.2 / 3.3）。

管道顺序（settings 中配置）：
1. CareCleaningPipeline  — 文本规整、数值字段归一
2. QualityPipeline       — 质量打分、求助/经验分类、低质内容丢弃
3. DedupPipeline         — URL 去重 + 正文片段相似度去重
4. JsonlExportPipeline   — 按站点输出到 data/crawled/<site>/items_<时间>.jsonl
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import time
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional

from scrapy.exceptions import DropItem

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
OUTPUT_ROOT = REPO_ROOT / "data" / "crawled"

MIN_CONTENT_CHARS = 80      # 正文过短直接丢弃（除非有合格回复）
MIN_REPLY_LEN = 20          # 有效回复最短长度


def _clean_text(text: Any) -> str:
    text = str(text or "")
    # 常见样板/广告噪音行
    junk = re.compile(
        r"(扫码|点击下载|扫一扫|关注公众号|广告|copyright|版权所有|登录后查看|"
        r"powered by|本帖最后由|回复举报|回顶部|上一篇|下一篇)",
        re.IGNORECASE,
    )
    lines = []
    for line in text.splitlines():
        line = re.sub(r"\s+", " ", line).strip()
        if not line or junk.search(line):
            continue
        lines.append(line)
    return "\n".join(lines).strip()


def _to_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


class CareCleaningPipeline:
    """文本规整 + 字段类型归一。"""

    def process_item(self, item, spider):
        item["content"] = _clean_text(item.get("content"))
        item["title"] = re.sub(r"\s+", " ", str(item.get("title", ""))).strip()
        item["reply_count"] = _to_int(item.get("reply_count"))
        item["view_count"] = _to_int(item.get("view_count"))
        item["is_digest"] = bool(item.get("is_digest"))
        item["is_top"] = bool(item.get("is_top"))

        replies = []
        for reply in item.get("replies") or []:
            content = _clean_text(reply.get("content"))
            if len(content) >= MIN_REPLY_LEN:
                replies.append({
                    "floor": _to_int(reply.get("floor")),
                    "author": str(reply.get("author", ""))[:30],
                    "time": str(reply.get("time", ""))[:30],
                    "content": content,
                })
        item["replies"] = replies
        item["images"] = item.get("images") or []
        item["crawl_time"] = time.strftime("%Y-%m-%d %H:%M:%S")
        return item


class QualityPipeline:
    """质量打分（对齐方案：加精 > 高回复 > 高浏览 > 普通），低质丢弃。"""

    def process_item(self, item, spider):
        content_len = len(item.get("content", ""))
        replies = item.get("replies") or []
        score = 0.0
        score += min(content_len / 20, 20)                 # 正文充实度，上限 20
        score += min(len(replies) * 2, 10)                 # 有效回复
        if item.get("is_digest"):
            score += 30
        if item.get("is_top"):
            score += 15
        score += min(math.log1p(item.get("reply_count", 0)) * 5, 15)
        score += min(math.log1p(item.get("view_count", 0)) * 3, 10)
        item["quality_score"] = round(score, 2)

        # 丢弃门槛：正文太短且没有有效回复（求助帖楼主短，靠回复承载，保留）
        if content_len < MIN_CONTENT_CHARS and not replies:
            raise DropItem(f"正文过短（{content_len} 字）且无有效回复")
        if not item.get("post_type"):
            item["post_type"] = self._classify(item.get("title", ""))
        return item

    @staticmethod
    def _classify(title: str) -> str:
        if re.search(r"(求助|求救|怎么办|咋办|为什么|怎么回事|请问)", title):
            return "help"
        if re.search(r"(教程|经验|分享|记录|方法|技巧|百科|图鉴)", title):
            return "knowledge"
        return "article"


class DedupPipeline:
    """URL 去重 + 正文 10-gram 高相似去重（方案 3.3 的轻量实现）。"""

    def __init__(self) -> None:
        self._urls: set = set()
        self._shingles: List[set] = []

    def process_item(self, item, spider):
        url = item.get("url", "")
        if url in self._urls:
            raise DropItem(f"重复 URL：{url}")
        self._urls.add(url)

        sig = self._signature(item.get("content", ""))
        if sig:
            for existing in self._shingles:
                inter = len(sig & existing)
                union = len(sig | existing) or 1
                if inter / union > 0.7:
                    raise DropItem("正文与已采内容高度重复")
            self._shingles.append(sig)
        return item

    @staticmethod
    def _signature(text: str, n: int = 10, sample: int = 200) -> set:
        compact = re.sub(r"\s+", "", text)
        if len(compact) < n:
            return set()
        grams = {compact[i:i + n] for i in range(len(compact) - n + 1)}
        if len(grams) <= sample:
            return grams
        # 稳定哈希最小值采样（类 MinHash）：与 set 迭代顺序无关，
        # 相同文本在任何进程/任意 PYTHONHASHSEED 下得到相同子集。
        hashed = sorted(
            (int.from_bytes(
                hashlib.blake2b(gram.encode("utf-8"), digest_size=8).digest(),
                "little",
            ), gram)
            for gram in grams
        )
        return {gram for _, gram in hashed[:sample]}


class JsonlExportPipeline:
    """按站点输出 JSONL（与灌库流程对齐的扁平记录）。"""

    def __init__(self) -> None:
        self._handles: Dict[str, Any] = {}
        self._counts: Dict[str, int] = defaultdict(int)

    def open_spider(self, spider):
        site = getattr(spider, "site_name", spider.name)
        out_dir = OUTPUT_ROOT / site
        out_dir.mkdir(parents=True, exist_ok=True)
        path = out_dir / f"items_{time.strftime('%Y%m%d-%H%M%S')}.jsonl"
        handle = open(path, "w", encoding="utf-8")
        self._handles[spider.name] = handle
        spider.logger.info("爬取结果将写入：%s", path.relative_to(REPO_ROOT))

    def process_item(self, item, spider):
        record = dict(item)
        handle = self._handles[spider.name]
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        self._counts[spider.name] += 1
        return item

    def close_spider(self, spider):
        handle = self._handles.pop(spider.name, None)
        if handle:
            handle.close()
        spider.logger.info("共导出 %d 条记录", self._counts.get(spider.name, 0))
