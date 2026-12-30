# -*- coding: utf-8 -*-
"""wmocr 静态服务 + WM API 代理（可选）。

前端本身是纯静态页面；由于 warframe.market API 只对自家域名开放 CORS，
用本脚本启动后会自动提供同源 /wm-proxy 代理，即可在本机/局域网直接查实时价格。

用法：
    python wmocr/serve.py            # http://127.0.0.1:8123/wmocr/
    python wmocr/serve.py --port 8123
"""
from __future__ import annotations

import argparse
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ALLOWED_PREFIX = "https://api.warframe.market/"
HEADERS = {
    "User-Agent": "Mozilla/5.0",
    "Accept": "application/json",
    "Language": "zh-hans",
    "Platform": "pc",
}


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".mjs": "application/javascript",
        ".js": "application/javascript",
        ".wasm": "application/wasm",
        ".json": "application/json",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path.startswith("/wm-proxy"):
            self._proxy()
            return
        if self.path in ("/", ""):
            self.send_response(302)
            self.send_header("Location", "/wmocr/index.html")
            self.end_headers()
            return
        super().do_GET()

    def _proxy(self):
        query = urllib.parse.urlparse(self.path).query
        target = urllib.parse.parse_qs(query).get("url", [""])[0]
        if not target.startswith(ALLOWED_PREFIX):
            self._send(403, b'{"error":"forbidden"}')
            return
        try:
            req = urllib.request.Request(target, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=15) as resp:
                body = resp.read()
                ctype = resp.headers.get("Content-Type", "application/json")
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception as exc:  # noqa: BLE001
            self._send(502, ('{"error":%r}' % str(exc)).replace("'", '"').encode())

    def _send(self, code: int, body: bytes):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):  # 静默静态资源日志，只保留错误
        pass

    def end_headers(self):
        # 禁止浏览器缓存静态资源，避免 MIME/文件更新后仍用旧缓存
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main() -> None:
    parser = argparse.ArgumentParser(description="wmocr 静态服务 + WM API 代理")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8123)
    args = parser.parse_args()
    print(f"[wmocr] 本机访问:   http://127.0.0.1:{args.port}/wmocr/")
    print(f"[wmocr] 局域网访问: http://<本机IP>:{args.port}/wmocr/")
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
