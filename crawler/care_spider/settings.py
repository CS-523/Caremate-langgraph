# -*- coding: utf-8 -*-
"""Scrapy 工程设置（爬虫礼仪 + 质量管道）。"""

BOT_NAME = "care_spider"

SPIDER_MODULES = ["care_spider.spiders"]
NEWSPIDER_MODULE = "care_spider.spiders"

# 遵守 robots.txt（方案 3.2.2 明确要求）
ROBOTSTXT_OBEY = True

# 浏览器标识与中文请求头
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
DEFAULT_REQUEST_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9",
}

# 爬虫礼仪：低并发 + 间隔 + 自动节流（CTA/贴吧等站更敏感）
CONCURRENT_REQUESTS = 8
CONCURRENT_REQUESTS_PER_DOMAIN = 4
DOWNLOAD_DELAY = 2.5               # 同域名请求间隔 2.5s（含 0.5–1.5 随机抖动）
AUTOTHROTTLE_ENABLED = True
AUTOTHROTTLE_START_DELAY = 2
AUTOTHROTTLE_MAX_DELAY = 15
AUTOTHROTTLE_TARGET_CONCURRENCY = 2.0

# 不使用 cookie，降低被识别概率
COOKIES_ENABLED = False

# 超时与重试
DOWNLOAD_TIMEOUT = 20
RETRY_TIMES = 2

# 文章站自动发现的深度上限（避免无限跟进）
DEPTH_LIMIT = 4

# 数据管道（顺序即优先级，数字越小越早执行）
ITEM_PIPELINES = {
    "care_spider.pipelines.CareCleaningPipeline": 100,
    "care_spider.pipelines.QualityPipeline": 200,
    "care_spider.pipelines.DedupPipeline": 300,
    "care_spider.pipelines.JsonlExportPipeline": 400,
}

FEED_EXPORT_ENCODING = "utf-8"

# 关闭不需要的控制台服务
TELNETCONSOLE_ENABLED = False

LOG_LEVEL = "INFO"
