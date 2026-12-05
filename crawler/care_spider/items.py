# -*- coding: utf-8 -*-
"""爬虫工程定义的 Item（方案 3.2.2 统一数据结构）。

所有站点的爬取结果统一为 ``CarePostItem``，经管道清洗打分后输出 JSONL，
字段与后续知识库灌库流程对齐。
"""

import scrapy


class CarePostItem(scrapy.Item):
    # ---- 来源与定位 ----
    source_site = scrapy.Field()    # znds / cta / tieba / iyanghua / mlcscs
    domain = scrapy.Field()         # fish 养鱼 | flower 养花
    url = scrapy.Field()
    section = scrapy.Field()        # 版块 / 栏目名
    fid = scrapy.Field()            # Discuz 版块 id（无则为空）
    tid = scrapy.Field()            # Discuz 主题 id / 贴吧帖子 id（无则为空）

    # ---- 内容 ----
    title = scrapy.Field()
    author = scrapy.Field()
    post_time = scrapy.Field()
    content = scrapy.Field()        # 楼主 / 文章正文
    images = scrapy.Field()         # [{"url": 绝对URL, "caption": 图注}]

    # ---- 互动与质量信号 ----
    replies = scrapy.Field()        # [{"floor":1,"author":"","time":"","content":""}]
    reply_count = scrapy.Field()
    view_count = scrapy.Field()
    is_digest = scrapy.Field()      # 是否加精
    is_top = scrapy.Field()         # 是否置顶
    post_type = scrapy.Field()      # help 求助 | knowledge 经验教程 | article 文章
    quality_score = scrapy.Field()
    crawl_time = scrapy.Field()
