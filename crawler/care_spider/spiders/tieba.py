# -*- coding: utf-8 -*-
"""百度贴吧 — 方案 3.2.2 专项。

按指定贴吧名遍历帖子列表，再进详情页提取楼主正文与前 N 楼回复。
贴吧内容质量参差，列表级只取"回复数达标"或"精品"主题。

运行：
    scrapy crawl tieba                                   # 默认 P0 贴吧
    scrapy crawl tieba -a bars="观赏鱼,热带鱼,金鱼"      # 指定贴吧
    scrapy crawl tieba -a bars="兰花,绿萝" -a domain=flower
    scrapy crawl tieba -a max_list_pages=10
"""

from __future__ import annotations

import re
from typing import Any, Dict, List
from urllib.parse import quote, urljoin

import scrapy

from care_spider.items import CarePostItem

_BASE = "https://tieba.baidu.com"


def _to_int(text: Any) -> int:
    m = re.search(r"[\d.]+", str(text or "").replace(",", ""))
    if not m:
        return 0
    value = float(m.group())
    if "万" in str(text):
        value *= 10000
    return int(value)


class TiebaSpider(scrapy.Spider):
    name = "tieba"
    site_name = "tieba"
    allowed_domains = ["tieba.baidu.com"]

    # 默认 P0：养鱼相关贴吧；养花贴吧通过 -a domain=flower -a bars=... 指定
    _default_bars = ["观赏鱼", "热带鱼", "金鱼"]
    min_replies = 5             # 回复太少的水帖不进详情
    max_list_pages = 20         # 每贴吧最多翻页（每页 50 帖，pn 步长 50）
    max_reply_floors = 15

    def start_requests(self):
        bars_arg = getattr(self, "bars", None)
        self.bars = [b.strip() for b in bars_arg.split(",")] if bars_arg else self._default_bars
        self.domain = getattr(self, "domain", "fish")
        self.min_replies = int(getattr(self, "min_replies_arg", self.min_replies))
        self.max_list_pages = int(getattr(self, "max_list_pages_arg", self.max_list_pages))
        self.max_reply_floors = int(getattr(self, "max_reply_floors_arg", self.max_reply_floors))

        for bar in self.bars:
            url = f"{_BASE}/f?kw={quote(bar)}&ie=utf-8&pn=0"
            yield scrapy.Request(url, callback=self.parse_list,
                                 meta={"bar": bar, "pn": 0, "page": 1})

    def parse_list(self, response):
        bar = response.meta["bar"]
        page = response.meta["page"]

        rows = response.xpath('//ul[@id="thread_list"]/li[contains(@class,"j_thread_list")]')
        accepted = 0
        for row in rows:
            link = row.xpath('.//a[contains(@class,"j_th_tit")]')
            href = link.xpath("@href").get() or ""
            title = " ".join(link.xpath(".//text()").getall()).strip()
            tid_match = re.search(r"/p/(\d+)", href)
            if not tid_match:
                continue
            tid = tid_match.group(1)
            replies = _to_int(row.xpath('.//span[contains(@class,"threadlist_rep_num")]//text()').get())
            is_digest = bool(row.xpath('.//*[@title="精品" or contains(text(),"精")]'))
            is_top = bool(row.xpath('.//*[contains(@class,"icon_top")]'))
            if not (is_digest or is_top) and replies < self.min_replies:
                continue
            accepted += 1
            yield scrapy.Request(
                urljoin(_BASE, f"/p/{tid}"),
                callback=self.parse_detail,
                meta={"bar": bar, "tid": tid, "title": title,
                      "reply_count": replies, "is_digest": is_digest,
                      "is_top": is_top},
            )
        self.logger.info("[%s吧 第%s页] %d 帖，%d 帖通过筛选",
                         bar, page, len(rows), accepted)

        # 翻页：pn 每次 +50
        if page < self.max_list_pages and accepted > 0:
            pn = response.meta["pn"] + 50
            next_url = f"{_BASE}/f?kw={quote(bar)}&ie=utf-8&pn={pn}"
            yield scrapy.Request(next_url, callback=self.parse_list,
                                 meta={"bar": bar, "pn": pn, "page": page + 1})

    def parse_detail(self, response):
        m = response.meta
        floors = response.xpath(
            '//div[contains(@class,"l_post") and .//div[contains(@class,"d_post_content")]]'
        )
        content = ""
        images: List[Dict[str, str]] = []
        replies: List[Dict[str, Any]] = []
        author, post_time = "", ""

        for idx, floor in enumerate(floors):
            body = floor.xpath('.//div[contains(@class,"d_post_content")]')[0]
            text = "\n".join(t.strip() for t in body.xpath(".//text()").getall()
                             if t.strip())
            f_author = " ".join(
                floor.xpath('.//div[contains(@class,"d_name")]//a//text()').getall()
            ).strip()
            f_time = " ".join(
                floor.xpath('.//span[contains(@class,"tail-info")]//text()').getall()
            ).strip()
            floor_images = [
                {"url": response.urljoin(src), "caption": ""}
                for src in body.xpath('.//img/@src').getall()
                if re.search(r"\.(jpg|jpeg|png|webp)", src.lower())
            ]

            if idx == 0:
                content, images = text, floor_images
                author, post_time = f_author, f_time
            elif len(replies) < self.max_reply_floors and text:
                replies.append({"floor": idx + 1, "author": f_author,
                                "time": f_time, "content": text})

        item = CarePostItem()
        item["source_site"] = self.site_name
        item["domain"] = self.domain
        item["post_type"] = "help" if re.search(
            r"(求助|求救|怎么办|咋办|为什么|怎么回事|请问)", m["title"]) else "knowledge"
        item["url"] = response.url
        item["section"] = f"{m['bar']}吧"
        item["fid"] = ""
        item["tid"] = m["tid"]
        item["title"] = m["title"]
        item["author"] = author
        item["post_time"] = post_time
        item["content"] = content
        item["images"] = images
        item["replies"] = replies
        item["reply_count"] = m["reply_count"]
        item["view_count"] = 0
        item["is_digest"] = m["is_digest"]
        item["is_top"] = m["is_top"]
        yield item
