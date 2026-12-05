# -*- coding: utf-8 -*-
"""家庭养花大全（mlcscs.com）— 方案 3.2.2 专项：家庭盆栽实用技巧。

站点规模较小（数百篇），可全量爬取。模板结构未逐一核实，
同样采用 CrawlSpider 规则发现 + 多候选正文容器兜底。

运行：
    scrapy crawl mlcscs
    scrapy crawl mlcscs -a max_pages=20
"""

from __future__ import annotations

import re
from typing import Dict, List

from scrapy.linkextractors import LinkExtractor
from scrapy.spiders import CrawlSpider, Rule

from care_spider.spiders.iyanghua import IyanghuaSpider


class MlcscsSpider(IyanghuaSpider):
    """复用爱养花的容错文章解析，仅覆盖站点配置与发现规则。"""

    name = "mlcscs"
    site_name = "mlcscs"
    allowed_domains = ["mlcscs.com", "www.mlcscs.com"]
    start_urls = ["https://www.mlcscs.com/", "http://www.mlcscs.com/"]

    rules = (
        # 常见资讯站文章形态：/a/123.html、/article/123、/123.html
        Rule(LinkExtractor(allow=r"/(?:a|article|news|tech|yanghua|flowers)/[A-Za-z0-9_-]+\.(?:html|htm)"),
             callback="parse_article", follow=True),
        Rule(LinkExtractor(allow=r"/\d+\.html"),
             callback="parse_article", follow=True),
        # 栏目页继续跟进
        Rule(LinkExtractor(allow=r"/(?:list|category|channel|news|article|flowers|yanghua)/"),
             follow=True),
        Rule(LinkExtractor(restrict_xpaths='//nav | //div[contains(@class,"nav")]'),
             follow=True),
    )

    def parse_article(self, response):
        # 家庭诊疗类文章按标题细分 post_type
        for item in super().parse_article(response):
            title = item.get("title", "")
            if re.search(r"(怎么办|为什么|发黄|烂根|虫|病|救治)", title):
                item["post_type"] = "help"
            else:
                item["post_type"] = "article"
            item["source_site"] = self.site_name
            yield item
