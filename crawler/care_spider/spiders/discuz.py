# -*- coding: utf-8 -*-
"""Discuz! X 论坛通用 Spider 基类（ZNDS 与 CTA 共用）。

Discuz! 标准 URL：
- 版块列表：forum.php?mod=forumdisplay&fid={fid}
- 帖子详情：forum.php?mod=viewthread&tid={tid}
- 门户文章：portal.php?mod=view&aid={aid}

子类只需配置站点、版块名单和列表级质量门槛；本基类负责：
forum 首页版块发现 → 版块列表翻页 → 质量筛选 → 详情解析（正文+楼层+图片）
以及 portal 门户栏目 → 文章列表 → 文章详情。
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urljoin, urlparse

import scrapy

from care_spider.items import CarePostItem

# 从 Discuz URL 中取参数
_Q_FID = re.compile(r"[?&]fid=(\d+)")
_Q_TID = re.compile(r"[?&]tid=(\d+)")
_Q_AID = re.compile(r"[?&]aid=(\d+)")
_Q_CATID = re.compile(r"[?&]catid=(\d+)")


def _query_value(url: str, key: str) -> str:
    qs = parse_qs(urlparse(url).query)
    return (qs.get(key) or [""])[0]


def _first_text(node, xpath: str) -> str:
    vals = node.xpath(xpath).getall()
    return " ".join(v.strip() for v in vals if v.strip()).strip()


def _to_int(text: Any) -> int:
    if text is None:
        return 0
    m = re.search(r"[\d.]+", str(text).replace(",", ""))
    if not m:
        return 0
    value = float(m.group())
    # "1.2万" 之类
    if "万" in str(text):
        value *= 10000
    return int(value)


class DiscuzForumSpider(scrapy.Spider):
    """Discuz! 论坛基类。子类需配置以下类属性。"""

    site_name = "discuz"
    base_url = ""                  # 如 https://yu.znds.com/
    domain = "fish"
    boards: List[str] = []         # 要采集的版块名（forum 首页按名称匹配 fid）
    extra_board_fids: List[str] = []   # 无法从首页发现时直接指定 fid
    max_list_pages = 50            # 每个版块最多翻多少页
    max_reply_floors = 15          # 每帖最多保留多少个回复楼层
    # 列表级质量门槛（CTA 用；ZNDS 设为 0 全收）
    min_replies = 0
    min_views = 0
    # 是否同时采集 portal 门户
    crawl_portal = False
    portal_categories: List[str] = []

    # -------------------------------------------------------------- #
    # 入口
    # -------------------------------------------------------------- #
    def start_requests(self):
        # 命令行可覆盖：scrapy crawl znds -a max_list_pages=10
        self.max_list_pages = int(getattr(self, "max_list_pages_arg", self.max_list_pages))
        self.max_reply_floors = int(getattr(self, "max_reply_floors_arg", self.max_reply_floors))
        self.min_replies = int(getattr(self, "min_replies_arg", self.min_replies))
        self.min_views = int(getattr(self, "min_views_arg", self.min_views))

        forum_url = urljoin(self.base_url, "forum.php")
        yield scrapy.Request(forum_url, callback=self.parse_forum_index,
                             dont_filter=True)
        if self.crawl_portal:
            portal_url = urljoin(self.base_url, "portal.php")
            yield scrapy.Request(portal_url, callback=self.parse_portal_index,
                                 dont_filter=True)

    # -------------------------------------------------------------- #
    # forum 首页：按版块名发现 fid
    # -------------------------------------------------------------- #
    def parse_forum_index(self, response):
        found: Dict[str, str] = {}
        for href, name in self._forum_links(response):
            fid = _query_value(href, "fid")
            if fid and name and name not in found:
                found[name] = fid

        targets = set(self.extra_board_fids)
        for board in self.boards:
            matched = [(n, f) for n, f in found.items() if board in n]
            if matched:
                for _n, fid in matched:
                    targets.add(fid)
            else:
                self.logger.warning("版块 %r 未在首页发现，跳过（可加入 extra_board_fids）", board)

        self.logger.info("共定位 %d 个版块：%s", len(targets), sorted(targets))
        for fid in sorted(targets):
            url = self._forum_url("forum.php?mod=forumdisplay", fid=fid, page=1)
            yield scrapy.Request(url, callback=self.parse_board_list,
                                 meta={"fid": fid, "page": 1,
                                       "section": self._board_name(found, fid)})

    def _forum_links(self, response):
        """提取首页全部 (href, 版块名)。兼容 Discuz 各模板。"""
        links = response.xpath(
            '//a[contains(@href,"forumdisplay")]'
        )
        for a in links:
            href = a.xpath("@href").get() or ""
            name = " ".join(t.strip() for t in a.xpath(".//text()").getall()
                            if t.strip()).strip()
            if _query_value(href, "fid"):
                yield response.urljoin(href), name

    @staticmethod
    def _board_name(name_map: Dict[str, str], fid: str) -> str:
        for name, f in name_map.items():
            if f == fid:
                return name
        return fid

    def _forum_url(self, path: str, **params) -> str:
        from urllib.parse import urlencode

        query = urlencode({k: v for k, v in params.items() if v not in ("", None)})
        return urljoin(self.base_url, f"{path}&{query}")

    # -------------------------------------------------------------- #
    # 版块列表：质量筛选 + 翻页
    # -------------------------------------------------------------- #
    def parse_board_list(self, response):
        fid = response.meta["fid"]
        page = response.meta["page"]
        section = response.meta["section"]

        rows = response.xpath(
            '//tbody[starts-with(@id,"normalthread_") or starts-with(@id,"stickthread_")]'
        )
        accepted = 0
        for row in rows:
            meta = self._parse_thread_row(row)
            if not meta["tid"]:
                continue
            if not self._accept_thread(meta):
                continue
            accepted += 1
            url = self._forum_url("forum.php?mod=viewthread", extra=f"tid={meta['tid']}")
            yield scrapy.Request(
                url,
                callback=self.parse_thread,
                meta={"section": section, "fid": fid, "list_meta": meta},
            )
        self.logger.info("[%s 第%s页] %d 条主题，%d 条通过质量筛选",
                         section, page, len(rows), accepted)

        # 翻页
        if page < self.max_list_pages and accepted > 0:
            next_href = response.xpath(
                '//a[contains(@class,"nxt")]/@href'
                ' | //a[normalize-space(text())="下一页"]/@href'
            ).get()
            if next_href:
                yield scrapy.Request(
                    response.urljoin(next_href),
                    callback=self.parse_board_list,
                    meta={"fid": fid, "page": page + 1, "section": section},
                )

    def _parse_thread_row(self, row) -> Dict[str, Any]:
        tbody_id = row.xpath("@id").get() or ""
        is_top = "stickthread" in tbody_id
        title_node = row.xpath('.//a[contains(@class,"xst")]')
        if not title_node:
            title_node = row.xpath(".//th//a[contains(@href,'viewthread')]")
        title = " ".join(title_node.xpath(".//text()").getall()).strip()
        href = title_node.xpath("@href").get() or ""
        tid = _query_value(href, "tid") or tbody_id.split("_")[-1]

        replies = _to_int(_first_text(row, './/td[contains(@class,"num")]/a/text()'))
        views = _to_int(_first_text(row, './/td[contains(@class,"num")]/em/text()'))
        # 精华标记：多种模板信号
        is_digest = bool(row.xpath(
            './/img[contains(@class,"digest")]'
            ' | .//*[contains(@title,"精华")]'
            ' | .//*[contains(@alt,"Digest")]'
            ' | .//a[contains(@href,"digest=1")]'
        ))
        author = _first_text(row, './/td[contains(@class,"by")]//cite//a/text()'
                                  ' | .//td[contains(@class,"by")]//a/text()')
        return {
            "tid": tid, "title": title, "author": author,
            "reply_count": replies, "view_count": views,
            "is_digest": is_digest, "is_top": is_top,
        }

    def _accept_thread(self, meta: Dict[str, Any]) -> bool:
        """列表级质量筛选：加精/置顶恒收；否则需满足回复或浏览门槛。"""
        if meta["is_digest"] or meta["is_top"]:
            return True
        if self.min_replies and meta["reply_count"] < self.min_replies:
            return False
        if self.min_views and meta["view_count"] < self.min_views:
            return False
        return True

    # -------------------------------------------------------------- #
    # 帖子详情
    # -------------------------------------------------------------- #
    def parse_thread(self, response):
        list_meta = response.meta["list_meta"]
        title = _first_text(response, '//span[@id="thread_subject"]//text()'
                                      ' | //h1//text()') or list_meta["title"]

        floors = response.xpath('//div[starts-with(@id,"post_")]')
        replies: List[Dict[str, Any]] = []
        content = ""
        images: List[Dict[str, str]] = []
        author = list_meta.get("author") or ""
        post_time = ""

        for floor_no, floor in enumerate(floors):
            body = floor.xpath('.//td[contains(@class,"t_f")]')
            if not body:
                continue
            text, floor_images = self._extract_post_body(body[0], response)
            f_author = _first_text(
                floor, './/div[contains(@class,"authi")]//a[1]//text()'
                       ' | .//a[contains(@class,"xw1")]//text()'
            )
            f_time = _first_text(
                floor, './/em[starts-with(@id,"authorposton")]//text()'
                       ' | .//div[contains(@class,"authi")]/em//text()'
            )
            f_time = re.sub(r"^发表于\s*", "", f_time)

            if floor_no == 0 and not content:
                content, images, author, post_time = text, floor_images, f_author, f_time
            elif len(replies) < self.max_reply_floors and text:
                replies.append({
                    "floor": floor_no + 1,
                    "author": f_author,
                    "time": f_time,
                    "content": text,
                })

        item = CarePostItem()
        item["source_site"] = self.site_name
        item["domain"] = self.domain
        item["post_type"] = "help" if self._looks_like_help(title) else "knowledge"
        item["url"] = response.url
        item["section"] = response.meta["section"]
        item["fid"] = response.meta["fid"]
        item["tid"] = list_meta["tid"]
        item["title"] = title
        item["author"] = author
        item["post_time"] = post_time
        item["content"] = content
        item["images"] = images
        item["replies"] = replies
        item["reply_count"] = list_meta["reply_count"]
        item["view_count"] = list_meta["view_count"]
        item["is_digest"] = list_meta["is_digest"]
        item["is_top"] = list_meta["is_top"]
        yield item

    def _extract_post_body(self, body, response):
        """提取正文文本与正文图片（跳过表情/装饰图）。"""
        # 图片：优先 Discuz 附件原图（file/zoomfile 属性），其次 img src
        images: List[Dict[str, str]] = []
        seen = set()
        for img in body.xpath('.//img[@file or @zoomfile or contains(@class,"zoom")]'):
            src = (img.xpath("@file").get() or img.xpath("@zoomfile").get()
                   or img.xpath("@src").get() or "")
            src = response.urljoin(src)
            if src not in seen and self._is_content_image(src, img):
                seen.add(src)
                caption = img.xpath("@alt").get() or ""
                images.append({"url": src, "caption": caption})

        # 文本：去掉脚本/样式，保留换行
        for bad in body.xpath('.//script | .//style | .//div[contains(@class,"jammer")]'):
            pass  # XPath 无法原地删除，改用 ::text 时忽略（jammer 内容混在文本中，管道再清）
        texts = body.xpath('.//text()').getall()
        text = "\n".join(t.strip() for t in texts if t.strip())
        text = re.sub(r"\n{3,}", "\n\n", text)

        # 未命中附件规则时补抓普通正文图
        if not images:
            for src in body.xpath('.//img/@src').getall():
                src = response.urljoin(src)
                if src not in seen and self._is_content_image(src, None):
                    seen.add(src)
                    images.append({"url": src, "caption": ""})
        return text, images

    @staticmethod
    def _is_content_image(src: str, img_node) -> bool:
        lower = src.lower().split("?")[0]
        if re.search(r"(smiley|emot|icon|static/|logo|btn|/face|ads)", lower):
            return False
        if lower.endswith((".gif",)) and "attachment" not in lower:
            return False
        return True

    @staticmethod
    def _looks_like_help(title: str) -> bool:
        return bool(re.search(r"(求助|求救|怎么办|咋办|为什么|怎么回事|请问|急[！!]?)", title))

    # -------------------------------------------------------------- #
    # portal 门户
    # -------------------------------------------------------------- #
    def parse_portal_index(self, response):
        """门户首页：找栏目页（catid），同时兜底直收已有文章链接。"""
        cat_hrefs = set()
        article_hrefs = set()
        for a in response.xpath('//a[contains(@href,"portal.php")]'):
            href = response.urljoin(a.xpath("@href").get() or "")
            if _query_value(href, "catid"):
                cat_hrefs.add(href)
            elif _query_value(href, "aid"):
                article_hrefs.add(href)

        for href in sorted(cat_hrefs):
            yield scrapy.Request(href, callback=self.parse_portal_list,
                                 meta={"page": 1})
        for href in sorted(article_hrefs):
            yield scrapy.Request(href, callback=self.parse_portal_article)

    def parse_portal_list(self, response):
        page = response.meta["page"]
        article_hrefs = response.xpath(
            '//a[contains(@href,"portal.php") and contains(@href,"aid=")]/@href'
        ).getall()
        for href in article_hrefs:
            yield scrapy.Request(response.urljoin(href),
                                 callback=self.parse_portal_article)
        if page < self.max_list_pages:
            next_href = response.xpath(
                '//a[contains(@class,"nxt")]/@href'
                ' | //a[normalize-space(text())="下一页"]/@href'
            ).get()
            if next_href:
                yield scrapy.Request(response.urljoin(next_href),
                                     callback=self.parse_portal_list,
                                     meta={"page": page + 1})

    def parse_portal_article(self, response):
        title = _first_text(response, '//h1//text() | //span[@class="title"]//text()')
        body = response.xpath(
            '//div[contains(@class,"pct")] | //td[contains(@class,"t_f")]'
            ' | //div[contains(@class,"pcb")] | //div[contains(@class,"article")]'
        )
        content, images = "", []
        if body:
            content, images = self._extract_post_body(body[0], response)
        if not content:
            content = "\n".join(
                t.strip() for t in response.xpath("//p//text()").getall()
                if len(t.strip()) > 20
            )

        item = CarePostItem()
        item["source_site"] = self.site_name
        item["domain"] = self.domain
        item["post_type"] = "article"
        item["url"] = response.url
        item["section"] = "portal"
        item["fid"] = ""
        item["tid"] = ""
        item["title"] = title
        item["author"] = _first_text(response, '//span[contains(@class,"author")]//text()')
        item["post_time"] = _first_text(response, '//span[contains(@class,"time")]//text()'
                                                   ' | //p[contains(@class,"xg1")]//text()')
        item["content"] = content
        item["images"] = images
        item["replies"] = []
        item["reply_count"] = 0
        item["view_count"] = 0
        item["is_digest"] = False
        item["is_top"] = False
        yield item
