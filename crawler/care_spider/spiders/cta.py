# -*- coding: utf-8 -*-
"""CTA 南美水族论坛（bbs.tropica.cn）— 方案 3.2.2 专项。

国内最大水族社区，Discuz! 架构，体量巨大（水草版块约 23 万主题），
**必须精选，不可全量爬**。本 Spider 只采方案列出的 P0 水草核心版块，
并在列表级执行质量筛选：加精/置顶恒收，否则需 回复≥50 或 浏览≥1万。

运行：
    scrapy crawl cta                                     # P0 版块 + 质量筛选
    scrapy crawl cta -a min_replies=100 -a min_views=0   # 命令行调门槛
    scrapy crawl cta -a include_p1=1                     # 追加方案 P1 观赏鱼版块
"""

from care_spider.spiders.discuz import DiscuzForumSpider


class CtaSpider(DiscuzForumSpider):
    name = "cta"
    site_name = "cta"
    base_url = "https://bbs.tropica.cn/"
    allowed_domains = ["bbs.tropica.cn"]
    domain = "fish"

    # P0：水草/草缸核心版块
    boards = [
        "水草种植",
        "水草造景",
        "辣椒榕",
        "椒草",
        "深绿",
        "水族硬件",
        "新手入门",
    ]

    # P1：观赏鱼补充版块（-a include_p1=1 时追加）
    _p1_boards = [
        "悠悠神仙", "神秘异型", "小型鱼类", "三湖慈鲷",
        "短鲷", "国粹金鱼", "孔雀", "虾螺",
    ]

    # 列表级质量门槛（方案：回复>50 或 浏览>1万）
    min_replies = 50
    min_views = 10000

    # 体量大，放慢节奏（settings 已有限速，这里更保守）
    max_list_pages = 100

    crawl_portal = False

    def start_requests(self):
        if getattr(self, "include_p1", None):
            self.boards = self.boards + self._p1_boards
        yield from super().start_requests()
