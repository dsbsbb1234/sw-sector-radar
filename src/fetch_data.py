# -*- coding: utf-8 -*-
"""
A股申万一级行业技术分析与ETF择时看板 — 免费公开数据源采集与缓存模块
零第三方网络库依赖（仅使用 Python 标准库 urllib + concurrent.futures），
支持并发采集、本地缓存兜底、异常优雅降级与详细采集健康日志。
"""
import concurrent.futures
import datetime
import json
import os
import ssl
import sys
import time
import urllib.parse
import urllib.request

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_DIR = os.path.join(BASE_DIR, "config")
DATA_DIR = os.path.join(BASE_DIR, "data")
CACHE_DIR = os.path.join(DATA_DIR, "cache")

SSL_CTX = ssl._create_unverified_context()

# 10 只中央汇金/国家队核心重仓宽基 ETF（三梯队：大盘权重 / 中小盘扩散 / 双创弹性）
BROAD_ETF_SPECS = [
    {"symbol": "sh510300", "code": "510300", "name": "沪深300ETF华泰", "tier": "big", "tier_name": "300/50蓝筹"},
    {"symbol": "sh510310", "code": "510310", "name": "沪深300ETF易方达", "tier": "big", "tier_name": "300/50蓝筹"},
    {"symbol": "sh510330", "code": "510330", "name": "沪深300ETF华夏", "tier": "big", "tier_name": "300/50蓝筹"},
    {"symbol": "sz159919", "code": "159919", "name": "沪深300ETF嘉实", "tier": "big", "tier_name": "300/50蓝筹"},
    {"symbol": "sh510050", "code": "510050", "name": "上证50ETF", "tier": "big", "tier_name": "300/50蓝筹"},
    {"symbol": "sh510500", "code": "510500", "name": "中证500ETF南方", "tier": "mid", "tier_name": "500/1000中小"},
    {"symbol": "sh512100", "code": "512100", "name": "中证1000ETF南方", "tier": "mid", "tier_name": "500/1000中小"},
    {"symbol": "sz159845", "code": "159845", "name": "中证1000ETF华夏", "tier": "mid", "tier_name": "500/1000中小"},
    {"symbol": "sh512050", "code": "512050", "name": "A500ETF基金", "tier": "mid", "tier_name": "A500对照", "exclude_tier_sum": True},
    {"symbol": "sz159915", "code": "159915", "name": "创业板ETF易方达", "tier": "gem", "tier_name": "双创弹性"},
    {"symbol": "sh588000", "code": "588000", "name": "科创50ETF华夏", "tier": "gem", "tier_name": "双创弹性"},
]
SSE_SHARE_TARGET_CODES = ("510300", "510310", "510330", "510050", "510500", "512100", "512050", "588000")
DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept-Language": "zh-CN,zh;q=0.9",
}


def ensure_dirs():
    os.makedirs(DATA_DIR, exist_ok=True)
    os.makedirs(CACHE_DIR, exist_ok=True)


IS_CI = str(os.environ.get("CI", "")).lower() == "true"
SW_FAIL_STREAK = 0


def http_get_text(url, headers=None, timeout=15, encoding="utf-8", retries=2):
    global SW_FAIL_STREAK
    is_sw = "swsresearch.com" in url
    if IS_CI:
        timeout = min(timeout, 10)
        retries = min(retries, 1)
        if is_sw and SW_FAIL_STREAK >= 5:
            raise TimeoutError("swsresearch circuit-breaker open in CI")
    h = dict(DEFAULT_HEADERS)
    if headers:
        h.update(headers)
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=h)
            with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
                if is_sw:
                    SW_FAIL_STREAK = 0
                return resp.read().decode(encoding, errors="replace")
        except Exception as e:
            last_err = e
            if attempt < retries:
                time.sleep(0.4 * (attempt + 1))
    if is_sw:
        SW_FAIL_STREAK += 1
    raise last_err


def http_get_json(url, headers=None, timeout=15, retries=2):
    return json.loads(http_get_text(url, headers=headers, timeout=timeout, retries=retries))


def load_json(path, default=None):
    if not os.path.exists(path):
        return default
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def save_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def safe_float(val, default=None):
    if val is None or val == "" or val == "-":
        return default
    try:
        v = float(val)
        if v != v:  # NaN
            return default
        return v
    except Exception:
        return default


def stock_to_qq_symbol(code):
    code = str(code).strip().zfill(6)
    if code.startswith(("6", "9")):
        return "sh" + code
    elif code.startswith(("4", "8")) or code.startswith("92"):
        return "bj" + code
    else:
        return "sz" + code


# ---------------------------------------------------------------------------
# 1. 申万一级行业指数历史日线 + 最新实时/收盘补齐 + 5年估值历史
# ---------------------------------------------------------------------------
def fetch_sw_current():
    url = (
        "https://www.swsresearch.com/institute-sw/api/index_publish/current/"
        "?page=1&page_size=40&indextype=" + urllib.parse.quote("一级行业")
    )
    data = http_get_json(url, timeout=15)
    out = {}
    for row in data.get("data", {}).get("results", []):
        code = str(row.get("swindexcode", "")).strip()
        if not code:
            continue
        out[code] = {
            "code": code,
            "name": row.get("swindexname", ""),
            "prev_close": safe_float(row.get("l3")),
            "open": safe_float(row.get("l4")),
            "amount_yi": safe_float(row.get("l11")),  # 申万current中l11通常为成交额(亿元)
            "volume_raw": safe_float(row.get("l5")),
            "high": safe_float(row.get("l6")),
            "low": safe_float(row.get("l7")),
            "close": safe_float(row.get("l8")),
        }
    return out


def fetch_sw_history_single(code):
    """拉取单个申万一级行业近2年+日线 OHLCV（申万官方 history 接口，支持本地缓存增量更新）"""
    cache_path = os.path.join(CACHE_DIR, f"sw_kline_{code}.json")
    cached = load_json(cache_path) or []
    is_incremental = len(cached) >= 400
    try:
        end_str = datetime.date.today().strftime("%Y-%m-%d")
        lookback_days = 35 if is_incremental else 900
        start_str = (datetime.date.today() - datetime.timedelta(days=lookback_days)).strftime("%Y-%m-%d")
        page_size = 50 if is_incremental else 650
        url = (
            f"https://www.swsresearch.com/institute-sw/api/index_publish/history/"
            f"?index_code={code}&page=1&page_size={page_size}&start_date={start_str}&end_date={end_str}"
        )
        res = http_get_json(url, timeout=18)
        rows = res.get("data", {}).get("results", [])
        records = []
        for r in rows:
            if str(r.get("swindexcode", "")).strip() not in ("", code):
                continue
            dt = str(r.get("bargaindate", ""))[:10]
            o = safe_float(r.get("openindex"))
            h = safe_float(r.get("maxindex"))
            l = safe_float(r.get("minindex"))
            c = safe_float(r.get("closeindex"))
            v = safe_float(r.get("bargainamount"), 0.0)  # 亿股
            amt = safe_float(r.get("bargainsum"), 0.0)   # 亿元
            pct = safe_float(r.get("markup"), 0.0)
            if dt and c is not None and c > 0:
                records.append({
                    "date": dt,
                    "open": o if o and o > 0 else c,
                    "high": h if h and h > 0 else c,
                    "low": l if l and l > 0 else c,
                    "close": c,
                    "volume": v,
                    "amount": amt,
                    "pct_chg": pct,
                })
        # 与本地缓存合并去重，按日期升序
        dedup = {rec["date"]: rec for rec in cached}
        for rec in records:
            dedup[rec["date"]] = rec
        ordered = [dedup[k] for k in sorted(dedup.keys())][-700:]
        if ordered:
            save_json(cache_path, ordered)
            return ordered, "ok"
        raise ValueError("empty history")
    except Exception as e:
        if cached:
            return cached, f"cached:{e}"
        return [], f"error:{e}"


def fetch_sw_valuation_single(code):
    """拉取单个申万一级行业近5年每日估值(PE/PB/股息率/换手率/成交额占比)，支持增量合并"""
    cache_path = os.path.join(CACHE_DIR, f"sw_val_{code}.json")
    cached = load_json(cache_path) or []
    is_incremental = len(cached) >= 800
    try:
        end_str = datetime.date.today().strftime("%Y-%m-%d")
        lookback_days = 35 if is_incremental else (365 * 5 + 30)
        start_str = (datetime.date.today() - datetime.timedelta(days=lookback_days)).strftime("%Y-%m-%d")
        page_size = 50 if is_incremental else 1300
        idx_type = urllib.parse.quote("一级行业")
        all_rows = []
        url = (
            f"https://www.swsresearch.com/institute-sw/api/index_analysis/index_analysis_report/"
            f"?page=1&page_size={page_size}&index_type={idx_type}&start_date={start_str}&end_date={end_str}"
            f"&type=DAY&swindexcode={code}"
        )
        res = http_get_json(url, timeout=20)
        data = res.get("data", {})
        all_rows.extend(data.get("results", []))
        if (not is_incremental) and data.get("next") and len(all_rows) < int(data.get("count", 0)):
            url2 = (
                f"https://www.swsresearch.com/institute-sw/api/index_analysis/index_analysis_report/"
                f"?page=2&page_size={page_size}&index_type={idx_type}&start_date={start_str}&end_date={end_str}"
                f"&type=DAY&swindexcode={code}"
            )
            res2 = http_get_json(url2, timeout=20)
            all_rows.extend(res2.get("data", {}).get("results", []))

        dedup = {rec["date"]: rec for rec in cached}
        for r in all_rows:
            dt = str(r.get("bargaindate", ""))[:10]
            if not dt:
                continue
            dedup[dt] = {
                "date": dt,
                "pe": safe_float(r.get("pe")),
                "pb": safe_float(r.get("pb")),
                "dp": safe_float(r.get("dp")),  # 股息率 %
                "turnover": safe_float(r.get("turnoverrate")),  # 换手率 %
                "amount_share_pct": safe_float(r.get("bargainsumrate")),  # 占全市场成交额 %
            }
        ordered = [dedup[k] for k in sorted(dedup.keys())][-1300:]
        if ordered:
            save_json(cache_path, ordered)
            return ordered, "ok"
        raise ValueError("empty valuation")
    except Exception as e:
        if cached:
            return cached, f"cached:{e}"
        return [], f"error:{e}"


# ---------------------------------------------------------------------------
# 2. 申万一级行业成分股静态缓存（每14天自动刷新一次）
# ---------------------------------------------------------------------------
def fetch_sw_constituents(industries, force_refresh=False):
    cache_path = os.path.join(DATA_DIR, "sw_constituents.json")
    existing = load_json(cache_path)
    if existing and not force_refresh:
        updated_at = existing.get("updated_at", "")
        try:
            dt = datetime.date.fromisoformat(updated_at[:10])
            if (datetime.date.today() - dt).days < 14 and len(existing.get("industries", {})) >= 31:
                return existing, "cached_fresh"
        except Exception:
            pass

    def _fetch_one(code):
        stocks = []
        page = 1
        while True:
            url = (
                f"https://www.swsresearch.com/institute-sw/api/index_publish/details/component_stocks/"
                f"?swindexcode={code}&page={page}&page_size=200"
            )
            res = http_get_json(url, timeout=15)
            d = res.get("data", {})
            rows = d.get("results", [])
            for r in rows:
                sc = str(r.get("stockcode", "")).strip().zfill(6)
                if sc:
                    stocks.append({
                        "code": sc,
                        "name": str(r.get("stockname", "")).strip(),
                        "weight": safe_float(r.get("newweight"), 0.0),
                    })
            total = int(d.get("count", 0) or 0)
            if not rows or len(stocks) >= total or page >= 10:
                break
            page += 1
        return code, stocks

    result = {}
    errors = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        futs = [ex.submit(_fetch_one, ind["code"]) for ind in industries]
        for f in concurrent.futures.as_completed(futs):
            try:
                code, stocks = f.result()
                result[code] = stocks
            except Exception as e:
                errors.append(str(e))

    if len(result) >= 28:
        payload = {
            "updated_at": datetime.date.today().isoformat(),
            "industries": result,
        }
        save_json(cache_path, payload)
        return payload, "ok" if not errors else f"partial:{len(errors)}"
    if existing:
        return existing, f"cached_fallback:{errors[:2]}"
    return {"updated_at": "", "industries": result}, f"error:{errors[:2]}"


# ---------------------------------------------------------------------------
# 3. 腾讯批量实时/收盘快照（5000+成分股2~3秒拉完） + 指数/ETF日K线
# ---------------------------------------------------------------------------
def fetch_qq_batch_quotes(qq_symbols):
    """通过腾讯 qt.gtimg.cn 并发批量拉取股票/ETF/指数收盘快照"""
    unique_syms = list(dict.fromkeys(qq_symbols))
    chunk_size = 80
    chunks = [unique_syms[i : i + chunk_size] for i in range(0, len(unique_syms), chunk_size)]

    def _fetch_chunk(syms):
        url = "https://qt.gtimg.cn/q=" + ",".join(syms)
        txt = http_get_text(url, encoding="gbk", timeout=12)
        parsed = {}
        for line in txt.strip().splitlines():
            if "=" not in line or "~" not in line:
                continue
            left, right = line.split("=", 1)
            sym = left.replace("v_", "").strip()
            body = right.strip().strip(";").strip('"')
            parts = body.split("~")
            if len(parts) < 47:
                continue
            price = safe_float(parts[3], 0.0)
            prev_close = safe_float(parts[4], 0.0)
            open_p = safe_float(parts[5], 0.0)
            pct = safe_float(parts[32], 0.0)
            amt_wan = safe_float(parts[37], 0.0)
            turnover = safe_float(parts[38], 0.0)
            pe = safe_float(parts[39])
            pb = safe_float(parts[46])
            high_p = safe_float(parts[33], price)
            low_p = safe_float(parts[34], price)
            ts = parts[30] if len(parts) > 30 else ""
            trade_date = f"{ts[:4]}-{ts[4:6]}-{ts[6:8]}" if len(ts) >= 8 and ts[:8].isdigit() else ""
            parsed[sym] = {
                "symbol": sym,
                "name": parts[1].strip(),
                "code": parts[2].strip(),
                "price": price,
                "prev_close": prev_close,
                "open": open_p,
                "high": high_p,
                "low": low_p,
                "pct_chg": pct,
                "amount_wan": amt_wan,
                "turnover": turnover,
                "pe": pe,
                "pb": pb,
                "date": trade_date,
            }
        return parsed

    all_quotes = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
        futs = [ex.submit(_fetch_chunk, ch) for ch in chunks]
        for f in concurrent.futures.as_completed(futs):
            try:
                all_quotes.update(f.result())
            except Exception:
                pass
    return all_quotes


def fetch_qq_kline(qq_symbol, count=600, is_etf=False):
    """拉取腾讯前复权日K线（用于沪深300、中证全指、上证指数及代表性ETF）"""
    cache_path = os.path.join(CACHE_DIR, f"qq_kline_{qq_symbol}.json")
    try:
        url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={qq_symbol},day,,,{count},qfq"
        res = http_get_json(url, timeout=15)
        node = res.get("data", {}).get(qq_symbol, {})
        rows = node.get("qfqday") or node.get("day") or []
        records = []
        prev_c = None
        for r in rows:
            if len(r) < 6:
                continue
            dt = str(r[0])[:10]
            o = safe_float(r[1])
            c = safe_float(r[2])
            h = safe_float(r[3])
            l = safe_float(r[4])
            vol = safe_float(r[5], 0.0)  # 手
            if not dt or c is None or c <= 0:
                continue
            pct = round((c / prev_c - 1.0) * 100.0, 2) if prev_c and prev_c > 0 else 0.0
            # ETF成交额估算(万元): 成交手数 * 100 * 收盘价 / 10000 = vol * c / 100
            est_amt_wan = round(vol * c / 100.0, 2) if is_etf else 0.0
            records.append({
                "date": dt,
                "open": o if o and o > 0 else c,
                "high": h if h and h > 0 else c,
                "low": l if l and l > 0 else c,
                "close": c,
                "volume": vol,
                "amount_wan": est_amt_wan,
                "pct_chg": pct,
            })
            prev_c = c
        if records:
            save_json(cache_path, records)
            return records, "ok"
        raise ValueError("empty qq kline")
    except Exception as e:
        cached = load_json(cache_path)
        if cached:
            return cached, f"cached:{e}"
        return [], f"error:{e}"


# ---------------------------------------------------------------------------
# 4. 东方财富数据中心：业绩预告暴雷、高股权质押、宏观两融与10年期国债
# ---------------------------------------------------------------------------
def fetch_em_earnings_forecast():
    """拉取近150天发布的业绩预告，按个股保留最新一条用于行业暴雷密度聚合"""
    cache_path = os.path.join(CACHE_DIR, "em_forecast.json")
    try:
        cutoff = (datetime.date.today() - datetime.timedelta(days=150)).strftime("%Y-%m-%d")
        flt = urllib.parse.quote(f"(NOTICE_DATE>='{cutoff}')")
        by_code = {}
        report_dates = {}
        for page in range(1, 12):
            url = (
                "https://datacenter-web.eastmoney.com/api/data/v1/get"
                "?reportName=RPT_PUBLIC_OP_NEWPREDICT"
                "&columns=SECURITY_CODE,SECURITY_NAME_ABBR,PREDICT_TYPE,REPORT_DATE,NOTICE_DATE"
                f"&pageSize=500&pageNumber={page}&sortColumns=NOTICE_DATE&sortTypes=-1&filter={flt}"
            )
            res = http_get_json(url, timeout=15)
            result = res.get("result") or {}
            rows = result.get("data") or []
            if not rows:
                break
            for r in rows:
                sc = str(r.get("SECURITY_CODE", "")).strip().zfill(6)
                if not sc or sc in by_code:
                    continue
                pt = str(r.get("PREDICT_TYPE", "")).strip()
                rd = str(r.get("REPORT_DATE", ""))[:10]
                nd = str(r.get("NOTICE_DATE", ""))[:10]
                by_code[sc] = {"predict_type": pt, "report_date": rd, "notice_date": nd}
                if rd:
                    report_dates[rd] = report_dates.get(rd, 0) + 1
            pages = int(result.get("pages", 1) or 1)
            if page >= pages:
                break
        dominant_rd = max(report_dates.items(), key=lambda x: x[1])[0] if report_dates else ""
        payload = {
            "cutoff_date": cutoff,
            "dominant_report_date": dominant_rd,
            "total_stocks": len(by_code),
            "by_code": by_code,
        }
        save_json(cache_path, payload)
        return payload, "ok"
    except Exception as e:
        cached = load_json(cache_path)
        if cached:
            return cached, f"cached:{e}"
        return {"by_code": {}, "total_stocks": 0, "dominant_report_date": ""}, f"error:{e}"


def fetch_em_high_pledge(threshold=30.0):
    """拉取最新中登股权质押数据中，质押比例 >= threshold% 的高风险个股"""
    cache_path = os.path.join(CACHE_DIR, "em_high_pledge.json")
    try:
        p1 = http_get_json(
            "https://datacenter-web.eastmoney.com/api/data/v1/get"
            "?reportName=RPT_CSDC_LIST&columns=TRADE_DATE&pageSize=1&sortColumns=TRADE_DATE&sortTypes=-1",
            timeout=12,
        )
        rows0 = (p1.get("result") or {}).get("data") or []
        if not rows0:
            raise ValueError("no pledge trade_date")
        latest_td = str(rows0[0].get("TRADE_DATE", ""))[:10]
        flt = urllib.parse.quote(f"(TRADE_DATE='{latest_td}')(PLEDGE_RATIO>={threshold})")
        by_code = {}
        for page in range(1, 5):
            url = (
                "https://datacenter-web.eastmoney.com/api/data/v1/get"
                "?reportName=RPT_CSDC_LIST&columns=SECURITY_CODE,SECURITY_NAME_ABBR,PLEDGE_RATIO,TRADE_DATE"
                f"&pageSize=500&pageNumber={page}&filter={flt}"
            )
            res = http_get_json(url, timeout=15)
            result = res.get("result") or {}
            rows = result.get("data") or []
            for r in rows:
                sc = str(r.get("SECURITY_CODE", "")).strip().zfill(6)
                ratio = safe_float(r.get("PLEDGE_RATIO"))
                if sc and ratio is not None:
                    by_code[sc] = round(ratio, 2)
            pages = int(result.get("pages", 1) or 1)
            if page >= pages or not rows:
                break
        payload = {"trade_date": latest_td, "threshold": threshold, "by_code": by_code}
        save_json(cache_path, payload)
        return payload, "ok"
    except Exception as e:
        cached = load_json(cache_path)
        if cached:
            return cached, f"cached:{e}"
        return {"trade_date": "", "threshold": threshold, "by_code": {}}, f"degraded:{e}"


def fetch_em_macro_liquidity():
    """拉取宏观流动性参考：两融余额与融资买入活跃度(全量近700日增量缓存，T-1披露) + 10年期中债国债收益率(近30日)"""
    cache_path = os.path.join(CACHE_DIR, "em_macro.json")
    prev_cache = load_json(cache_path, {})
    prev_rzrq = prev_cache.get("rzrq", []) if isinstance(prev_cache, dict) else []
    out = {"rzrq": prev_rzrq, "bond10y": prev_cache.get("bond10y", []) if isinstance(prev_cache, dict) else [], "status": {}}
    try:
        # 已有完整长历史(>=500天)则仅增量拉最近40天，否则一次性拉2页(700天)覆盖2024年至今
        need_full = len(prev_rzrq) < 500 or not prev_rzrq[0].get("rzmre_yi")
        pages = (1, 2) if need_full else (1,)
        psize = 360 if need_full else 40
        fetched_rows = []
        for pg in pages:
            r1 = http_get_json(
                f"https://datacenter-web.eastmoney.com/api/data/v1/get"
                f"?reportName=RPTA_RZRQ_LSHJ&columns=DIM_DATE,RZYE,RQYE,RZRQYE,RZMRE,RZJME&pageSize={psize}&pageNumber={pg}&sortColumns=DIM_DATE&sortTypes=-1",
                timeout=14,
            )
            fetched_rows.extend((r1.get("result") or {}).get("data") or [])
        dedup = {x["date"]: x for x in prev_rzrq if x.get("date") and x.get("rzmre_yi") is not None}
        for x in fetched_rows:
            dt = str(x.get("DIM_DATE", ""))[:10]
            if not dt:
                continue
            dedup[dt] = {
                "date": dt,
                "rzye_yi": round(safe_float(x.get("RZYE"), 0.0) / 1e8, 2),
                "rzrqye_yi": round(safe_float(x.get("RZRQYE"), 0.0) / 1e8, 2),
                "rzmre_yi": round(safe_float(x.get("RZMRE"), 0.0) / 1e8, 2),
                "rzjme_yi": round(safe_float(x.get("RZJME"), 0.0) / 1e8, 2),
            }
        out["rzrq"] = [dedup[k] for k in sorted(dedup.keys())][-750:]
        out["status"]["rzrq"] = "ok"
    except Exception as e:
        out["status"]["rzrq"] = f"degraded:{e}"

    try:
        r2 = http_get_json(
            "https://datacenter-web.eastmoney.com/api/data/v1/get"
            "?reportName=RPTA_WEB_TREASURYYIELD&columns=SOLAR_DATE,EMM00166466&pageSize=30&sortColumns=SOLAR_DATE&sortTypes=-1",
            timeout=12,
        )
        rows2 = (r2.get("result") or {}).get("data") or []
        out["bond10y"] = [
            {
                "date": str(x.get("SOLAR_DATE", ""))[:10],
                "yield_pct": round(safe_float(x.get("EMM00166466"), 0.0), 4),
            }
            for x in reversed(rows2)
            if x.get("SOLAR_DATE") and safe_float(x.get("EMM00166466")) is not None
        ]
        out["status"]["bond10y"] = "ok"
    except Exception as e:
        out["status"]["bond10y"] = f"degraded:{e}"

    if out["rzrq"] or out["bond10y"]:
        save_json(cache_path, out)
        return out
    return load_json(cache_path, out)


def fetch_sse_etf_shares(trade_dates):
    """
    从上交所官方免费接口增量拉取核心宽基 ETF 每日真实场内份额（亿份，T-1 公布），
    本地缓存 data/cache/sse_etf_shares.json 避免重复拉取历史。
    """
    cache_path = os.path.join(CACHE_DIR, "sse_etf_shares.json")
    cached = load_json(cache_path, {})
    if not isinstance(cached, dict):
        cached = {}
    # 拉取全量近 450 个交易日（覆盖 2025年初至今完整建仓/减仓/回补大周期），本地永久缓存后每日仅增量补最新2天
    recent_dates = list(trade_dates[-450:]) if trade_dates else []
    missing = [d for d in recent_dates if d not in cached]
    if recent_dates:
        for d in recent_dates[-2:]:
            if d not in missing:
                missing.append(d)

    if missing:
        hdr_sse = {"Referer": "https://www.sse.com.cn/"}

        def _one_day(dt_str):
            u = f"https://query.sse.com.cn/commonQuery.do?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE={dt_str}"
            try:
                j = http_get_json(u, headers=hdr_sse, timeout=10, retries=1)
                out = {}
                for x in (j.get("result") or []):
                    sc = str(x.get("SEC_CODE", "")).strip()
                    if sc in SSE_SHARE_TARGET_CODES:
                        v = safe_float(x.get("TOT_VOL"))
                        if v and v > 0:
                            out[sc] = round(v / 1e4, 2)
                return dt_str, out
            except Exception:
                return dt_str, {}

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            for dt_str, res in ex.map(_one_day, missing):
                if res.get("510300"):
                    cached[dt_str] = res

        keep_keys = sorted(cached.keys())[-500:]
        cached = {k: cached[k] for k in keep_keys}
        save_json(cache_path, cached)
    return cached


def fetch_qq_tail15_ratios(symbols):
    """拉取核心宽基 ETF 最新交易日分时，精确计算尾盘最后 15 分钟(14:45-15:00)成交量占全天比例"""
    out = {}

    def _one(sym):
        try:
            u = f"https://web.ifzq.gtimg.cn/appstock/app/minute/query?code={sym}"
            j = http_get_json(u, timeout=8, retries=1)
            pts = (((j.get("data") or {}).get(sym) or {}).get("data") or {}).get("data") or []
            if len(pts) < 30:
                return sym, None
            last_parts = str(pts[-1]).split()
            if len(last_parts) < 3 or last_parts[0] < "1450":
                return sym, None
            tot_vol = safe_float(last_parts[2], 0.0)
            if tot_vol <= 0:
                return sym, None
            pre_tail_vol = 0.0
            for line in pts:
                p = str(line).split()
                if len(p) >= 3 and p[0] <= "1445":
                    pre_tail_vol = safe_float(p[2], pre_tail_vol)
            return sym, round(max(0.0, (tot_vol - pre_tail_vol) / tot_vol * 100.0), 1)
        except Exception:
            return sym, None

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        for sym, r in ex.map(_one, symbols):
            if r is not None:
                out[sym] = r
    return out


# ---------------------------------------------------------------------------
# 主编排：并发拉取所有原始数据并汇总健康日志
# ---------------------------------------------------------------------------
def fetch_all_raw(force_constituents=False):
    t0 = time.time()
    ensure_dirs()
    industries = load_json(os.path.join(CONFIG_DIR, "sw_industries.json"), [])
    etf_mapping = load_json(os.path.join(CONFIG_DIR, "etf_mapping.json"), {})
    params = load_json(os.path.join(CONFIG_DIR, "strategy_params.json"), {})

    health = {
        "started_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "modules": {},
        "degraded_items": [],
    }

    # A. 并行启动：申万最新快照、成分股映射、业绩预告、高股权质押、宏观流动性、六大基准指数K线
    print("[1/4] 拉取申万行业结构、六大基准指数、业绩预告与宏观流动性...")
    pledge_th = params.get("fundamental_thresholds", {}).get("high_pledge_ratio_threshold", 30.0)
    bench_syms = ("sh000001", "sz399001", "sz399006", "sh000688", "sh000985", "sh000300")
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
        fut_sw_cur = ex.submit(fetch_sw_current)
        fut_const = ex.submit(fetch_sw_constituents, industries, force_constituents)
        fut_forecast = ex.submit(fetch_em_earnings_forecast)
        fut_pledge = ex.submit(fetch_em_high_pledge, pledge_th)
        fut_macro = ex.submit(fetch_em_macro_liquidity)
        bench_futs = {sym: ex.submit(fetch_qq_kline, sym, 600, False) for sym in bench_syms}

        try:
            sw_current = fut_sw_cur.result()
            health["modules"]["sw_current"] = f"ok({len(sw_current)})"
        except Exception as e:
            sw_current = {}
            health["modules"]["sw_current"] = f"degraded:{e}"
            health["degraded_items"].append(f"sw_current:{e}")

        constituents_pkg, c_status = fut_const.result()
        health["modules"]["sw_constituents"] = c_status

        forecast_pkg, f_status = fut_forecast.result()
        health["modules"]["em_forecast"] = f_status
        if not f_status.startswith("ok"):
            health["degraded_items"].append(f"em_forecast:{f_status}")

        pledge_pkg, p_status = fut_pledge.result()
        health["modules"]["em_high_pledge"] = p_status
        if not p_status.startswith("ok"):
            health["degraded_items"].append(f"em_high_pledge:{p_status}")

        macro_pkg = fut_macro.result()
        health["modules"]["em_macro"] = macro_pkg.get("status", {})

        benchmarks = {}
        for key, fut in bench_futs.items():
            recs, st = fut.result()
            benchmarks[key] = recs
            health["modules"][f"bench_{key}"] = f"{st}({len(recs)})"

    # B. 并发拉取 31 个申万一级行业历史 OHLCV + 近 5 年估值（分批温和并发防官网限流）
    print("[2/4] 并发拉取 31 个申万一级行业历史日线与 5 年估值分位...")
    sw_klines = {}
    sw_valuations = {}
    kline_ok, val_ok = 0, 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        k_futs = {ex.submit(fetch_sw_history_single, ind["code"]): ind["code"] for ind in industries}
        for f in concurrent.futures.as_completed(k_futs):
            code = k_futs[f]
            recs, st = f.result()
            sw_klines[code] = recs
            if st == "ok":
                kline_ok += 1
            else:
                health["degraded_items"].append(f"sw_kline_{code}:{st}")
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        v_futs = {ex.submit(fetch_sw_valuation_single, ind["code"]): ind["code"] for ind in industries}
        for f in concurrent.futures.as_completed(v_futs):
            code = v_futs[f]
            recs, st = f.result()
            sw_valuations[code] = recs
            if st == "ok":
                val_ok += 1
            else:
                health["degraded_items"].append(f"sw_val_{code}:{st}")
    health["modules"]["sw_klines"] = f"ok({kline_ok}/{len(industries)})"
    health["modules"]["sw_valuations"] = f"ok({val_ok}/{len(industries)})"

    # C. 并发拉取所有代表性 ETF 日线历史
    print("[3/4] 并发拉取代表性行业 ETF 历史日线与流动性...")
    unique_etfs = {}
    for cfg in etf_mapping.values():
        for e in cfg.get("etfs", []):
            sym = f"{e['market']}{e['code']}"
            unique_etfs[sym] = e
    for b in BROAD_ETF_SPECS:
        unique_etfs[b["symbol"]] = b
    etf_klines = {}
    etf_ok = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        broad_set = {b["symbol"] for b in BROAD_ETF_SPECS}
        e_futs = {ex.submit(fetch_qq_kline, sym, 620 if sym in broad_set else 260, True): sym for sym in unique_etfs}
        for f in concurrent.futures.as_completed(e_futs):
            sym = e_futs[f]
            recs, st = f.result()
            etf_klines[sym] = recs
            if st == "ok":
                etf_ok += 1
            else:
                health["degraded_items"].append(f"etf_{sym}:{st}")
    health["modules"]["etf_klines"] = f"ok({etf_ok}/{len(unique_etfs)})"

    # D. 批量拉取全市场成分股 + 基准 + ETF 当日收盘快照（用于内部宽度与精准当日成交额）
    print("[4/4] 极速拉取全市场成分股当日收盘广度快照...")
    const_map = constituents_pkg.get("industries", {})
    all_stock_syms = []
    for stocks in const_map.values():
        for s in stocks:
            all_stock_syms.append(stock_to_qq_symbol(s["code"]))
    all_quote_syms = ["sh000001", "sz399001", "sz399006", "sh000688", "sh000985", "sh000300"] + list(unique_etfs.keys()) + all_stock_syms
    quotes = fetch_qq_batch_quotes(all_quote_syms)
    health["modules"]["qq_quotes"] = f"ok({len(quotes)}/{len(set(all_quote_syms))})"

    hs_dates = [r["date"] for r in benchmarks.get("sh000300", []) if r.get("date")]
    sse_shares = fetch_sse_etf_shares(hs_dates)
    tail15_map = fetch_qq_tail15_ratios([b["symbol"] for b in BROAD_ETF_SPECS])
    health["modules"]["sse_etf_shares"] = f"ok({len(sse_shares)}d)"

    elapsed = round(time.time() - t0, 2)
    health["elapsed_sec"] = elapsed
    health["finished_at"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"原始数据采集完成，总耗时 {elapsed} 秒（成分股/行情快照 {len(quotes)} 条）。")

    return {
        "industries": industries,
        "etf_mapping": etf_mapping,
        "params": params,
        "sw_current": sw_current,
        "sw_klines": sw_klines,
        "sw_valuations": sw_valuations,
        "constituents": const_map,
        "benchmarks": benchmarks,
        "etf_klines": etf_klines,
        "broad_etf_specs": BROAD_ETF_SPECS,
        "sse_shares": sse_shares,
        "broad_tail15": tail15_map,
        "quotes": quotes,
        "forecast": forecast_pkg,
        "pledge": pledge_pkg,
        "macro": macro_pkg,
        "health": health,
    }
