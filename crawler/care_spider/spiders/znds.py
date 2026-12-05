# -*- coding: utf-8 -*-
"""ZNDS 养鱼论坛（yu.znds.com）— 方案 3.2.2 专项。

Discuz! 架构，约 2700 主题，小而精：
- forum.php：9 个版块（养鱼知识 P0，其余按方案优先级全收，站点小不做列表门槛）
- portal.php：编辑精选门户文章，量小质高，优先采集

运行：
    scrapy crawl znds                         # forum + portal 全量
    scrapy crawl znds -a max_list_pages=3     # 每版块只翻 3 页（试水）
"""

from care_spider.spiders.discuz import DiscuzForumSpider


class ZndsSpider(DiscuzForumSpider):
    name = "znds"
    site_name = "znds"
    base_url = "https://yu.znds.com/"
    allowed_domains = ["yu.znds.com"]
    domain = "fish"

    # 方案 3.2.2 的九个版块（按名称在 forum 首页匹配 fid）
    boards = [
        "养鱼知识",      # P0
        "新手入门",      # P1
        "交流讨论",      # P1
        "鱼缸造景",      # P1
        "当贝鱼缸",      # P1
        "鱼缸品牌",      # P2
        "米家鱼缸",      # P2
        "鱼缸配件",      # P2
        "森森鱼缸",      # P2
    ]

    # 站点仅 2700 主题，不做列表级质量门槛，全量采集（管道端再打分）
    min_replies = 0
    min_views = 0

    # portal 门户精选文章一起采
    crawl_portal = True
