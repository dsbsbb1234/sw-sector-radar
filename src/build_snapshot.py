# -*- coding: utf-8 -*-
"""
主构建脚本（v2.0）：串联 数据拉取 -> 指标计算 -> 条件胜率回测 -> 五步风控信号 -> 6大风格主线与3句话盘后简报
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
    """盘中/盘后实时融合申万最新行情：支持追加新交易日或盘中覆盖刷新当日最新一根K线"""
    if not recs or not cur_item:
        return recs
    last_hist = recs[-1]
    c_new = cur_item.get("close")
    prev_new = cur_item.get("prev_close")
    if not c_new or not prev_new or not bench_latest_date:
        return recs

    l5_yi = (cur_item.get("volume_raw") or 0.0) / 100.0
    amt = sector_amt_yi if (sector_amt_yi and sector_amt_yi > 0) else (l5_yi if l5_yi > 0 else last_hist.get("amount", 0.0))
    pct = round((c_new / prev_new - 1.0) * 100.0, 2)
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

    if bench_latest_date > last_hist["date"] and abs(prev_new - last_hist["close"]) / max(last_hist["close"], 1.0) < 0.006:
        return recs + [new_bar]
    if bench_latest_date == last_hist["date"] and len(recs) >= 2:
        prev_bar_close = recs[-2]["close"]
        if abs(prev_new - prev_bar_close) / max(prev_bar_close, 1.0) < 0.006:
            return recs[:-1] + [new_bar]
    return recs


def merge_qq_quote_if_newer(recs, quote, is_etf=False):
    """用腾讯最新实时快照补齐/刷新当日基准指数或ETF的最新一根K线（确保盘中点击立即更新实时生效）"""
    if not recs or not quote or not quote.get("price") or quote["price"] <= 0:
        return recs
    q_date = quote.get("date", "")
    if not q_date:
        return recs
    last = recs[-1]
    c = float(quote["price"])
    bar = {
        "date": q_date,
        "open": float(quote.get("open") or c),
        "high": float(quote.get("high") or c),
        "low": float(quote.get("low") or c),
        "close": c,
        "volume": last.get("volume", 0.0),
        "amount_wan": float(quote.get("amount_wan") or 0.0) if is_etf else 0.0,
        "pct_chg": float(quote.get("pct_chg") or 0.0),
    }
    if q_date > last["date"]:
        return recs + [bar]
    if q_date == last["date"]:
        return recs[:-1] + [bar]
    return recs


def compute_cross_sector_rps(sw_dfs):
    """横向计算 31 个申万一级行业的 20日/60日 及 5日前20日 RPS 排名"""
    ret20, ret60, ret20_prev5 = {}, {}, {}
    for code, pair in sw_dfs.items():
        d = pair["d"]
        if len(d) >= 21:
            ret20[code] = float(d["close"].iloc[-1] / d["close"].iloc[-21] - 1.0)
        if len(d) >= 61:
            ret60[code] = float(d["close"].iloc[-1] / d["close"].iloc[-61] - 1.0)
        if len(d) >= 26:
            ret20_prev5[code] = float(d["close"].iloc[-6] / d["close"].iloc[-26] - 1.0)

    def _to_rps(d_map):
        if not d_map:
            return {}
        vals = np.array(list(d_map.values()), dtype=float)
        return {k: round(float(np.mean(vals <= v) * 100.0), 1) for k, v in d_map.items()}

    r20 = _to_rps(ret20)
    r60 = _to_rps(ret60)
    r20_p5 = _to_rps(ret20_prev5)
    return {
        code: {
            "rps20": r20.get(code, 50.0),
            "rps60": r60.get(code, 50.0),
            "rps20_prev5": r20_p5.get(code, 50.0),
        }
        for code in sw_dfs
    }


def build_style_groups(summaries):
    """将 31 个申万一级行业聚合为 6 大买方风格主线（消费含医药或独立列示，按核心风格展示）"""
    order = ["科技成长", "红利防御", "周期", "消费", "金融地产", "制造", "医药"]
    groups = []
    for g in order:
        sub = [s for s in summaries if s.get("group") == g]
        if not sub:
            continue
        avg_pct = round(float(np.mean([x["pct_chg"] for x in sub if x["pct_chg"] is not None])), 2)
        avg_score = round(float(np.mean([x["total_score"] for x in sub])), 1)
        avg_delta = round(float(np.mean([x["score_delta_5d"] for x in sub])), 1)
        crowd_vals = [x["crowding_pctile_5y"] for x in sub if x.get("crowding_pctile_5y") is not None]
        avg_crowd = round(float(np.mean(crowd_vals)), 0) if crowd_vals else None
        amt_share = round(float(sum(x["amount_share_pct"] or 0 for x in sub)), 1)
        leader = max(sub, key=lambda x: (x["total_score"], x["pct_chg"] or -99))
        groups.append({
            "group": g,
            "count": len(sub),
            "avg_pct": avg_pct,
            "avg_score": avg_score,
            "avg_delta_5d": avg_delta,
            "avg_crowding_pctile": avg_crowd,
            "amount_share_pct": amt_share,
            "leader_name": leader["name"],
            "leader_code": leader["code"],
            "leader_score": leader["total_score"],
        })
    groups.sort(key=lambda x: x["avg_score"], reverse=True)
    return groups


def build_daily_brief(trade_date, market_env, style_groups, summaries, radar):
    """生成可直接一键复制的 3 句话专业盘后策略简报"""
    b = market_env["breadth"]
    pos_pct = int(round(market_env["position_factor"] * 100))
    line1 = (
        f"【环境与仓位】{trade_date} 大盘处于「{market_env['regime']}」（温度 {market_env['temperature_score']} 分），"
        f"全市场剔除 ST 后上涨占比 {b['up_ratio_pct']}%，两市成交 {int(b['total_amount_yi'])} 亿（较20日均额 {b['amount_vs_ma20']}x）；"
        f"建议单行业仓位系数控制在 {pos_pct}% 以内。"
    )

    top_styles = "、".join(f"{g['group']}(均分{g['avg_score']})" for g in style_groups[:2])
    rising_delta = sorted(summaries, key=lambda x: x["score_delta_5d"], reverse=True)[:3]
    delta_txt = "、".join(f"{x['name']}({x['score_delta_5d']:+d})" for x in rising_delta if x["score_delta_5d"] > 0) or "暂无显著跃升板块"
    line2 = f"【主线与边际】当前占优风格：{top_styles}；近5日技术面边际改善最快：{delta_txt}。"

    buys = radar["buy_signals"]
    buy_txt = "、".join(f"{x['name']}({x['primary_etf']['name']})" for x in buys[:3]) if buys else "暂无达标右侧买点，保持耐心观望"
    hot_crowd = [x["name"] for x in summaries if (x.get("crowding_pctile_5y") or 0) >= 90]
    risk_txt = f"交易拥挤过热警示：{'、'.join(hot_crowd[:4])}" if hot_crowd else (
        f"排雷/高位警示：{'、'.join(x['name'] for x in radar['risk_alerts'][:3])}" if radar["risk_alerts"] else "暂无极端拥挤或集中雷区"
    )
    line3 = f"【行动与避坑】今日右侧信号：{buy_txt}；缩量蓄势 {len(radar['squeeze_watch'])} 个，底部观察 {len(radar['bottom_watch'])} 个；{risk_txt}。"

    return {
        "trade_date": trade_date,
        "lines": [line1, line2, line3],
        "copy_text": f"【申万行业盘后复盘简报 · {trade_date}】\n1. {line1}\n2. {line2}\n3. {line3}\n（注：基于量化技术面与排雷规则自动生成，仅供投研参考）",
    }


def build_all(force_constituents=False):
    t_start = time.time()
    os.makedirs(SECTORS_DIR, exist_ok=True)
    raw = fetch_all_raw(force_constituents=force_constituents)
    params = raw["params"]
    ind_params = params.get("indicator_params", {})
    bt_params = params.get("backtest_params", {})

    print("[计算 1/3] 计算大盘基准与 31 个申万一级行业周/日线全套技术指标...", flush=True)
    quotes = raw["quotes"]
    bench_dfs = {}
    for sym in ("sh000001", "sz399001", "sz399006", "sh000688", "sh000985", "sh000300"):
        b_recs = merge_qq_quote_if_newer(raw["benchmarks"].get(sym, []), quotes.get(sym), is_etf=False)
        d = compute_core_indicators(records_to_df(b_recs), ind_params)
        w = compute_core_indicators(resample_weekly(d), ind_params) if not d.empty else d
        bench_dfs[sym] = {"d": d, "w": w}

    # 同步刷新所有代表ETF最新盘中/收盘K线
    for sym, e_recs in list(raw["etf_klines"].items()):
        raw["etf_klines"][sym] = merge_qq_quote_if_newer(e_recs, quotes.get(sym), is_etf=True)

    bench_latest_date = (
        bench_dfs["sh000300"]["d"]["date"].iloc[-1].strftime("%Y-%m-%d")
        if not bench_dfs["sh000300"]["d"].empty
        else datetime.date.today().strftime("%Y-%m-%d")
    )

    sector_today_amt = {}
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

    print("[计算 2/3] 执行近 2 年（500交易日）大盘顺/逆风条件胜率统计...", flush=True)
    bt_by_sector = {}
    all_bt_events = []
    lb = bt_params.get("lookback_days", 500)
    cd = bt_params.get("cooldown_days", 10)
    horizons = tuple(bt_params.get("horizons", [5, 10, 20]))
    zzqz_d = bench_dfs["sh000985"]["d"]
    for ind in raw["industries"]:
        code = ind["code"]
        pair = sw_dfs[code]
        bt_res, evs = compute_backtest_for_sector(pair["d"], pair["w"], zzqz_d, lb, cd, horizons)
        bt_by_sector[code] = bt_res
        all_bt_events.extend(evs)
    market_bt = summarize_market_backtest(all_bt_events, horizons)

    print("[计算 3/3] 生成五步风控体检、双基准RRG、6大风格主线与3句话盘后简报...", flush=True)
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
            hs300_df_d=bench_dfs["sh000300"]["d"],
            zzqz_df_d=zzqz_d,
            rps_map=rps_map,
            market_env=market_env,
            raw=raw,
            bt_res=bt_by_sector.get(code, {}),
            market_bt=market_bt,
            params=params,
        )
        summaries.append(summary)
        save_json(os.path.join(SECTORS_DIR, f"{code}.json"), detail)

    summaries.sort(key=lambda x: (x["total_score"], x["pct_chg"] or -99), reverse=True)

    radar = {
        "buy_signals": [s for s in summaries if any(sig in s["signals"] for sig in ("主升回踩买点", "放量突破买点", "缩量变盘突破"))],
        "squeeze_watch": [s for s in summaries if "缩量变盘蓄势" in s["signals"]],
        "bottom_watch": [s for s in summaries if any(sig in s["signals"] for sig in ("底部背离预警", "超跌均值回归"))],
        "risk_alerts": [
            s for s in summaries
            if "高位钝化/背离警示" in s["signals"]
            or s["fund_status"] == "fail"
            or (s.get("crowding_pctile_5y") or 0) >= 90.0
        ],
    }

    style_groups = build_style_groups(summaries)
    latest_trade_date = max((s["date"] for s in summaries), default=bench_latest_date)
    daily_brief = build_daily_brief(latest_trade_date, market_env, style_groups, summaries, radar)

    total_elapsed = round(time.time() - t_start, 2)
    raw["health"]["total_elapsed_sec"] = total_elapsed
    raw["health"]["latest_trade_date"] = latest_trade_date
    raw["health"]["sectors_built"] = len(summaries)

    overview = {
        "meta": {
            "title": "A股申万一级行业技术分析与ETF择时看板",
            "version": "2.1.0",
            "trade_date": latest_trade_date,
            "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "elapsed_sec": total_elapsed,
            "sector_count": len(summaries),
            "degraded_count": len(raw["health"]["degraded_items"]),
            "degraded_items": raw["health"]["degraded_items"][:8],
            "github_repo": os.environ.get("GITHUB_REPOSITORY", "dsbsbb1234/sw-sector-radar"),
            "github_workflow": "daily_update.yml",
        },
        "risk_defaults": params.get("risk_defaults", {}),
        "daily_brief": daily_brief,
        "market_env": market_env,
        "style_groups": style_groups,
        "market_backtest": market_bt,
        "radar": {
            k: [
                {
                    "code": x["code"],
                    "name": x["name"],
                    "regime": x["regime"],
                    "total_score": x["total_score"],
                    "score_delta_5d": x["score_delta_5d"],
                    "pct_chg": x["pct_chg"],
                    "signals": x["signals"],
                    "warnings": x["warnings"],
                    "rr_ratio": x["rr_ratio"],
                    "stop_loss_pct": x["stop_loss_pct"],
                    "crowding_pctile_5y": x["crowding_pctile_5y"],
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
        f"全部构建成功（v2.0）！交易日 {latest_trade_date}，共输出 {len(summaries)} 个申万一级行业，"
        f"全流程耗时 {total_elapsed} 秒。",
        flush=True,
    )
    return overview


if __name__ == "__main__":
    force = "--force-constituents" in sys.argv
    build_all(force_constituents=force)
