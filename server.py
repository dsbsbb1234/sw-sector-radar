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


def fetch_fast_live_snapshot():
    """与 functions/api/live.js 完全同口径的 1~3 秒极速实时快照接口"""
    import concurrent.futures
    import datetime
    from fetch_data import CONFIG_DIR, fetch_qq_batch_quotes, fetch_sw_current, load_json

    t0 = time.time()
    uni = load_json(os.path.join(CONFIG_DIR, "live_universe.json"), {})
    benchmarks = uni.get("benchmarks", ["sh000001", "sz399001", "sz399006", "sh000688", "sh000985", "sh000300"])
    etfs_list = uni.get("etfs", [])
    sec_stocks_raw = uni.get("sector_core_stocks", {})
    sec_stocks = {
        k: [item[0] if isinstance(item, list) else item for item in arr]
        for k, arr in sec_stocks_raw.items()
    }
    all_syms = list(dict.fromkeys(benchmarks + etfs_list + [s for arr in sec_stocks.values() for s in arr]))

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        f_sw = ex.submit(fetch_sw_current)
        f_qq = ex.submit(fetch_qq_batch_quotes, all_syms)
        try:
            sw_raw = f_sw.result()
        except Exception:
            sw_raw = {}
        quotes = f_qq.result()

    sw_current = {}
    sw_amt_sum = 0.0
    for code, r in sw_raw.items():
        prev = r.get("prev_close")
        close = r.get("close")
        pct = round((close / prev - 1.0) * 100.0, 2) if (prev and close) else None
        l5 = r.get("volume_raw")
        amt_yi = round(l5 / 100.0, 2) if (l5 and l5 > 0) else None
        if amt_yi:
            sw_amt_sum += amt_yi
        sw_current[code] = {
            "code": code,
            "open": r.get("open") or close,
            "high": r.get("high") or close,
            "low": r.get("low") or close,
            "close": close,
            "prev_close": prev,
            "pct_chg": pct,
            "amount_yi": amt_yi,
        }

    indices = {}
    latest_date = ""
    for sym in benchmarks:
        q = quotes.get(sym)
        if q:
            indices[sym] = q
            if q.get("date", "") > latest_date:
                latest_date = q["date"]

    etfs = {sym: quotes[sym] for sym in etfs_list if sym in quotes}
    sector_breadth = {}
    mkt_valid = mkt_up = mkt_down = mkt_big_up = mkt_big_down = 0
    seen_core = set()

    for sec_code, syms in sec_stocks.items():
        valid = up = down = big_up = big_down = limit_up = 0
        cands = []
        for sym in syms:
            q = quotes.get(sym)
            if not q or not q.get("price") or q["price"] <= 0:
                continue
            valid += 1
            pct = q.get("pct_chg") or 0.0
            if pct > 0.01:
                up += 1
            elif pct < -0.01:
                down += 1
            if pct >= 5.0:
                big_up += 1
            if pct <= -5.0:
                big_down += 1
            lim = 19.5 if q["code"].startswith(("30", "68")) else 9.5
            if pct >= lim:
                limit_up += 1
            cands.append({
                "code": q["code"],
                "name": q["name"],
                "price": round(q["price"], 2),
                "pct_chg": round(pct, 2),
                "amount_yi": round((q.get("amount_wan") or 0.0) / 10000.0, 2),
                "turnover": round(q.get("turnover") or 0.0, 2),
            })
            if sym not in seen_core:
                seen_core.add(sym)
                mkt_valid += 1
                if pct > 0.01:
                    mkt_up += 1
                elif pct < -0.01:
                    mkt_down += 1
                if pct >= 5.0:
                    mkt_big_up += 1
                if pct <= -5.0:
                    mkt_big_down += 1
        cands.sort(key=lambda x: (x["pct_chg"], x["amount_yi"]), reverse=True)
        sector_breadth[sec_code] = {
            "sample_size": valid,
            "up_count": up,
            "down_count": down,
            "up_ratio_pct": round(up / valid * 100.0, 1) if valid > 0 else None,
            "big_up_count": big_up,
            "big_down_count": big_down,
            "limit_up_count": limit_up,
            "top_gainers": cands[:5],
        }

    return {
        "ok": True,
        "mode": "local_live",
        "trade_date": latest_date,
        "updated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "elapsed_ms": int((time.time() - t0) * 1000),
        "sw_ok": len(sw_current),
        "indices": indices,
        "etfs": etfs,
        "sw_current": sw_current,
        "sector_breadth": sector_breadth,
        "market_breadth_core": {
            "sample_size": mkt_valid,
            "up_count": mkt_up,
            "down_count": mkt_down,
            "up_ratio_pct": round(mkt_up / mkt_valid * 100.0, 1) if mkt_valid > 0 else None,
            "big_up_count": mkt_big_up,
            "big_down_count": mkt_big_down,
            "sw_total_amount_yi": round(sw_amt_sum) if sw_amt_sum > 0 else None,
        },
    }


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

    def do_GET(self):
        if self.path.split("?")[0] == "/api/live":
            try:
                payload = fetch_fast_live_snapshot()
                self._send_json(200, payload)
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            return
        super().do_GET()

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
