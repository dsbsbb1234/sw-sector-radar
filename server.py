# -*- coding: utf-8 -*-
"""
申万一级行业技术分析与ETF择时看板 — 本地静态服务与一键更新接口
默认端口 8766（避开现有消费看板 8765 端口），纯标准库零依赖。
"""
import argparse
import http.server
import json
import os
import socketserver
import sys
import threading
import time
import webbrowser

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, "web")
SRC_DIR = os.path.join(BASE_DIR, "src")
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)

REFRESH_LOCK = threading.Lock()


class DashboardHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB_DIR, **kwargs)

    def log_message(self, fmt, *args):
        sys.stdout.write(f"[HTTP] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path.split("?")[0] == "/api/refresh":
            if not REFRESH_LOCK.acquire(blocking=False):
                self._send_json(409, {"ok": False, "error": "数据正在更新中，请稍候"})
                return
            try:
                t0 = time.time()
                from build_snapshot import build_all

                ov = build_all(force_constituents=False)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "trade_date": ov["meta"]["trade_date"],
                        "elapsed_sec": round(time.time() - t0, 2),
                    },
                )
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            finally:
                REFRESH_LOCK.release()
            return
        self._send_json(404, {"ok": False, "error": "Not Found"})


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser(description="申万一级行业技术分析与ETF择时看板本地服务")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--open", action="store_true", help="启动后自动打开浏览器")
    args = parser.parse_args()

    url = f"http://{args.host}:{args.port}/"
    print(f"启动《申万一级行业技术分析与ETF择时看板》服务: {url}")
    print(f"静态根目录: {WEB_DIR}")
    print("按 Ctrl+C 停止服务。")

    with ReusableTCPServer((args.host, args.port), DashboardHandler) as httpd:
        if args.open:
            threading.Timer(0.6, lambda: webbrowser.open(url)).start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n服务已停止。")


if __name__ == "__main__":
    main()
