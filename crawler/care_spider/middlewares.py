# -*- coding: utf-8 -*-
"""下载器中间件占位。

当前站点用 settings 中的固定 UA + 请求头即可满足，本文件只提供
标准工程骨架。后续如需代理池、JS 渲染（scrapy-playwright），
在此扩展并在 settings 中启用。
"""

from typing import Any


class CareSpiderDownloaderMiddleware:
    """默认透传中间件（不改变请求/响应）。"""

    def process_request(self, request: Any, spider: Any) -> None:
        return None

    def process_response(self, request: Any, response: Any, spider: Any):
        return response
