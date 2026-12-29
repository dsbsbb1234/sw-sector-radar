# -*- coding: utf-8 -*-
"""
主构建脚本：串联 数据拉取 -> 指标计算 -> 近2年历史胜率统计 -> 五步风控信号引擎 -> 输出静态JSON
生成：
- web/data/overview.json        （首页轻量数据，秒开）
- web/data/sectors/{code}.json  （31个单行业深度详情按需加载）
- data/fetch_log.json           （采集健康检查日志）
"""
import datetime
import os
import sys
import time
import numpy as np

SRC_DIR = os.path.dirname(os.path.abspath(__file__))
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)

from fetch_data import BASE_DIR, DATA_DIR, fetch_all_raw, save_json
from indicators import compute_core_indicators, records_to_df, resample_weekly
from backtest_stats import compute_backtest_for_sector, summarize_market_backtest
from signal_engine import analyze_market_environment, analyze_sector

WEB_DATA_DIR = os.path.join(BASE_DIR, "web", "data")
SECTORS_DIR = os.path.join(WEB_DATA_DIR, "sectors")


def merge_sw_current_if_newer(recs, cur_item, bench_latest_date, sector_amt_yi=None):
    """若申万官网 history 尚未归档当日收盘，但 current 已有更新且与大盘最新日对齐，则补齐最新一根K线"""
    if not recs or not cur_item:
        return recs
    last_hist = recs[-1]
    c_new = cur_item.get("close")
    prev_new = cur_item.get("prev_close")
    if not c_new or not prev_new or not bench_latest_date:
        return recs
    # 判断 current 是否比 history 多出一天：current 的昨收接近 history 最后一天收盘，且大盘最新日期晚于 history
    if bench_latest_date > last_hist["date"] and abs(prev_new - last_hist["close"]) / max(last_hist["close"], 1.0) < 0.005:
        pct = round((c_new / prev_new - 1.0) * 100.0, 2)
        # 优先采用当日全成分股快照精准聚合的行业成交额(亿元)；其次用申万current的l5(百万元)/100
        l5_yi = (cur_item.get("volume_raw") or 0.0) / 100.0
        amt = sector_amt_yi if (sector_amt_yi and sector_amt_yi > 0) else (l5_yi if l5_yi > 0 else last_hist.get("amount", 0.0))
        new_bar = {
            "date": bench_latest_date,
            "open": cur_item.get("open") or c_new,
            "high": cur_item.get("high") or c_new,
            "low": cur_item.get("low") or c_new,
            "close": c_new,
            "volume": last_hist.get("volume", 0.0),
            "amount": round(float(amt), 2),
            "pct_chg": pct,
        }
        return recs + [new_bar]
    return recs


def compute_cross_sector_rps(sw_dfs):
    """横向计算 31 个申万一级行业的 20 日 / 60 日 RPS 百分位排名（0~100）"""
    ret20, ret60 = {}, {}
    for code, pair in sw_dfs.items():
        d = pair["d"]
        if len(d) >= 21:
            ret20[code] = float(d["close"].iloc[-1] / d["close"].iloc[-21] - 1.0)
        if len(d) >= 61:
            ret60[code] = float(d["close"].iloc[-1] / d["close"].iloc[-61] - 1.0)

    def _to_rps(d_map):
        if not d_map:
            return {}
        vals = np.array(list(d_map.values()), dtype=float)
        return {k: round(float(np.mean(vals <= v) * 100.0), 1) for k, v in d_map.items()}

    r20 = _to_rps(ret20)
    r60 = _to_rps(ret60)
    return {code: {"rps20": r20.get(code, 50.0), "rps60": r60.get(code, 50.0)} for code in sw_dfs}


def build_all(force_constituents=False):
    t_start = time.time()
    os.makedirs(SECTORS_DIR, exist_ok=True)
    raw = fetch_all_raw(force_constituents=force_constituents)
    params = raw["params"]
    ind_params = params.get("indicator_params", {})
    bt_params = params.get("backtest_params", {})

    print("[计算 1/3] 计算大盘基准与 31 个申万一级行业周/日线全套技术指标...")
    bench_dfs = {}
    for sym in ("sh000300", "sh000985", "sh000001"):
        d = compute_core_indicators(records_to_df(raw["benchmarks"].get(sym, [])), ind_params)
        w = compute_core_indicators(resample_weekly(d), ind_params) if not d.empty else d
        bench_dfs[sym] = {"d": d, "w": w}

    bench_latest_date = (
        bench_dfs["sh000300"]["d"]["date"].iloc[-1].strftime("%Y-%m-%d")
        if not bench_dfs["sh000300"]["d"].empty
        else datetime.date.today().strftime("%Y-%m-%d")
    )

    # 预先由全市场快照汇总各行业当日真实成交额（亿元），用于校准最新一根K线成交额口径
    sector_today_amt = {}
    quotes = raw["quotes"]
    for ind in raw["industries"]:
        code = ind["code"]
        s_amt = 0.0
        for st in raw["constituents"].get(code, []):
            sc = st["code"]
            sym = ("sh" if sc.startswith(("6", "9")) else ("bj" if sc.startswith(("4", "8", "92")) else "sz")) + sc
            q = quotes.get(sym)
            if q and q.get("amount_wan"):
                s_amt += q["amount_wan"] / 10000.0
        sector_today_amt[code] = round(s_amt, 2)

    sw_dfs = {}
    for ind in raw["industries"]:
        code = ind["code"]
        recs = merge_sw_current_if_newer(
            raw["sw_klines"].get(code, []),
            raw["sw_current"].get(code),
            bench_latest_date,
            sector_amt_yi=sector_today_amt.get(code),
        )
        d = compute_core_indicators(records_to_df(recs), ind_params)
        w = compute_core_indicators(resample_weekly(d), ind_params) if not d.empty else d
        sw_dfs[code] = {"d": d, "w": w}

    rps_map = compute_cross_sector_rps(sw_dfs)
    market_env = analyze_market_environment(raw, bench_dfs, sw_dfs, params)

    print("[计算 2/3] 执行近 2 年（500交易日）31 行业标准化信号轻量胜率统计...")
    bt_by_sector = {}
    all_bt_events = []
    lb = bt_params.get("lookback_days", 500)
    cd = bt_params.get("cooldown_days", 10)
    horizons = tuple(bt_params.get("horizons", [5, 10, 20]))
    for ind in raw["industries"]:
        code = ind["code"]
        pair = sw_dfs[code]
        bt_res, evs = compute_backtest_for_sector(pair["d"], pair["w"], lb, cd, horizons)
        bt_by_sector[code] = bt_res
        all_bt_events.extend(evs)
    market_bt = summarize_market_backtest(all_bt_events, horizons)

    print("[计算 3/3] 生成五步风控体检、RRG轮动轨迹、信号雷达与前端快照JSON...")
    summaries = []
    for ind in raw["industries"]:
        code = ind["code"]
        pair = sw_dfs[code]
        if pair["d"].empty:
            continue
        summary, detail = analyze_sector(
            ind=ind,
            df_d=pair["d"],
            df_w=pair["w"],
            bench_df_d=bench_dfs["sh000300"]["d"],
            rps_map=rps_map,
            market_env=market_env,
            raw=raw,
            bt_res=bt_by_sector.get(code, {}),
            market_bt=market_bt,
            params=params,
        )
        summaries.append(summary)
        save_json(os.path.join(SECTORS_DIR, f"{code}.json"), detail)

    # 按综合评分降序排列
    summaries.sort(key=lambda x: (x["total_score"], x["pct_chg"] or -99), reverse=True)

    # 构建每日信号雷达分组
    radar = {
        "buy_signals": [s for s in summaries if any(sig in s["signals"] for sig in ("主升回踩买点", "放量突破买点", "缩量变盘突破"))],
        "squeeze_watch": [s for s in summaries if "缩量变盘蓄势" in s["signals"]],
        "bottom_watch": [s for s in summaries if any(sig in s["signals"] for sig in ("底部背离预警", "超跌均值回归"))],
        "risk_alerts": [s for s in summaries if "高位钝化/背离警示" in s["signals"] or s["fund_status"] == "fail"],
    }

    # 若今日某买点分组为空，附带近2日刚触发信号或高分共振候选提示
    latest_trade_date = max((s["date"] for s in summaries), default=bench_latest_date)
    total_elapsed = round(time.time() - t_start, 2)
    raw["health"]["total_elapsed_sec"] = total_elapsed
    raw["health"]["latest_trade_date"] = latest_trade_date
    raw["health"]["sectors_built"] = len(summaries)

    overview = {
        "meta": {
            "title": "A股申万一级行业技术分析与ETF择时看板",
            "version": params.get("version", "1.0.0"),
            "trade_date": latest_trade_date,
            "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "elapsed_sec": total_elapsed,
            "sector_count": len(summaries),
            "degraded_count": len(raw["health"]["degraded_items"]),
            "degraded_items": raw["health"]["degraded_items"][:8],
        },
        "risk_defaults": params.get("risk_defaults", {}),
        "market_env": market_env,
        "market_backtest": market_bt,
        "radar": {
            k: [
                {
                    "code": x["code"],
                    "name": x["name"],
                    "regime": x["regime"],
                    "total_score": x["total_score"],
                    "pct_chg": x["pct_chg"],
                    "signals": x["signals"],
                    "warnings": x["warnings"],
                    "rr_ratio": x["rr_ratio"],
                    "stop_loss_pct": x["stop_loss_pct"],
                    "checklist_pass": x["checklist_pass"],
                    "primary_etf": x["primary_etf"],
                }
                for x in v
            ]
            for k, v in radar.items()
        },
        "sectors": summaries,
    }

    save_json(os.path.join(WEB_DATA_DIR, "overview.json"), overview)
    save_json(os.path.join(DATA_DIR, "fetch_log.json"), raw["health"])
    print(
        f"全部构建成功！交易日 {latest_trade_date}，共输出 {len(summaries)} 个申万一级行业，"
        f"全流程耗时 {total_elapsed} 秒。"
    )
    return overview


if __name__ == "__main__":
    force = "--force-constituents" in sys.argv
    build_all(force_constituents=force)
