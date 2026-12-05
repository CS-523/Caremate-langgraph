# -*- coding: utf-8 -*-
"""爱养花（iyanghua.com）— 方案 3.2.2 专项：系统花卉百科 + 栽培知识。

站点 URL 规范（方案 3.2.2）：文章形如 ``/articles/garden/{id}.html``。
具体栏目模板结构未逐一核实，因此采用 CrawlSpider 规则自动发现，
文章解析使用多候选正文容器 + <p> 兜底，避免依赖单一模板。

运行：
    scrapy crawl iyanghua                  # 全站自动发现（受 DEPTH_LIMIT 约束）
    scrapy crawl iyanghua -a max_pages=200 # 限制文章数量（试水）
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

import scrapy
from scrapy.linkextractors import LinkExtractor
from scrapy.spiders import CrawlSpider, Rule

from care_spider.items import CarePostItem


class IyanghuaSpider(CrawlSpider):
    name = "iyanghua"
    site_name = "iyanghua"
    allowed_domains = ["iyanghua.com", "www.iyanghua.com"]
    start_urls = ["https://www.iyanghua.com/", "http://www.iyanghua.com/"]

    max_pages = 0   # 0 = 不限；命令行 -a max_pages=N 试水

    # 文章页：方案给出的规范路径；同时兼容 /xx/数字.html
    rules = (
        Rule(LinkExtractor(allow=r"/articles/[A-Za-z]+/\d+\.html"),
             callback="parse_article", follow=True),
        Rule(LinkExtractor(allow=r"/[A-Za-z]+/\d+\.html"),
             callback="parse_article", follow=True),
        Rule(LinkExtractor(allow=r"/(articles|list|category|garden|knowledge)/"),
             follow=True),
    )

    def __init__(self, *args, **kwargs):
        max_pages = kwargs.pop("max_pages", 0)
        super().__init__(*args, **kwargs)
        self.max_pages = int(max_pages)
        self._seen = 0

    def parse_article(self, response):
        if self.max_pages and self._seen >= self.max_pages:
            return
        title = self._extract_title(response)
        content, images = self._extract_content(response)
        if len(re.sub(r"\s", "", content)) < 80:
            return  # 非文章页或正文提取失败
        self._seen += 1

        section = self._section_from_url(response.url)
        item = CarePostItem()
        item["source_site"] = self.site_name
        item["domain"] = "flower"
        item["post_type"] = "baike" if section in ("garden", "baike", "flowers") else "article"
        item["url"] = response.url
        item["section"] = section
        item["fid"] = ""
        item["tid"] = ""
        item["title"] = title
        item["author"] = self._extract_meta(response, "author")
        item["post_time"] = self._extract_meta(response, "time")
        item["content"] = content
        item["images"] = images
        item["replies"] = []
        item["reply_count"] = 0
        item["view_count"] = self._extract_view_count(response)
        item["is_digest"] = False
        item["is_top"] = False
        yield item

    # ------------------------------------------------------------------ #
    # 容错解析
    # ------------------------------------------------------------------ #
    @staticmethod
    def _extract_title(response) -> str:
        for xpath in ('//h1//text()', '//div[contains(@class,"title")]//h2//text()'):
            title = " ".join(t.strip() for t in response.xpath(xpath).getall() if t.strip())
            if title:
                return title
        m = re.search(r"<title>([^_|-]+)", response.text)
        return m.group(1).strip() if m else ""

    def _extract_content(self, response):
        body = response.xpath(
            '//div[contains(@class,"article-content")]'
            ' | //div[contains(@class,"content")]'
            ' | //article'
            ' | //div[@id="article"]'
            ' | //div[contains(@class,"detail")]'
        )
        if body:
            node = body[0]
            text = "\n".join(
                " ".join(p.xpath(".//text()").getall()).strip()
                for p in node.xpath('.//p | .//div[contains(@class,"para")]')
            )
            if not text:
                text = "\n".join(t.strip() for t in node.xpath(".//text()").getall()
                                 if t.strip())
            images = self._extract_images(node, response)
            return text.strip(), images
        # 兜底：全文 <p> 长段落
        paras = [p for p in response.xpath("//p//text()").getall()
                 if len(p.strip()) > 20]
        return "\n".join(p.strip() for p in paras), []

    @staticmethod
    def _extract_images(node, response) -> List[Dict[str, str]]:
        images = []
        for src in node.xpath('.//img/@src | .//img/@data-src').getall():
            if re.search(r"\.(jpg|jpeg|png|webp)", src.lower().split("?")[0]):
                images.append({"url": response.urljoin(src),
                               "caption": ""})
        return images[:8]

    @staticmethod
    def _section_from_url(url: str) -> str:
        m = re.search(r"/(?:articles/)?([A-Za-z]+)/\d+\.html", url)
        return m.group(1) if m else ""

    @staticmethod
    def _extract_meta(response, kind: str) -> str:
        patterns = {
            "author": ['//*[contains(@class,"author")]//text()',
                       '//meta[@name="author"]/@content'],
            "time": ['//*[contains(@class,"time")]//text()',
                     '//*[contains(@class,"date")]//text()',
                     '//meta[contains(@name,"date")]/@content'],
        }
        for xpath in patterns[kind]:
            value = " ".join(t.strip() for t in response.xpath(xpath).getall() if t.strip())
            m = re.search(r"\d{4}[-/年]\d{1,2}[-/月]\d{1,2}", value)
            if kind == "time" and m:
                return m.group()
            if value and kind == "author":
                return value[:30]
        return ""

    @staticmethod
    def _extract_view_count(response) -> int:
        m = re.search(r"(?:阅读|浏览|热)[^0-9]{0,3}([\d.]+万?)", response.text)
        if not m:
            return 0
        value = float(re.search(r"[\d.]+", m.group(1)).group())
        if "万" in m.group(1):
            value *= 10000
        return int(value)
