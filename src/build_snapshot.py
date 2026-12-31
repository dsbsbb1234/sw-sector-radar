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

from fetch_data import BASE_DIR, CONFIG_DIR, DATA_DIR, fetch_all_raw, load_json, save_json
from indicators import compute_core_indicators, records_to_df, resample_weekly
from backtest_stats import compute_backtest_for_sector, summarize_market_backtest
from signal_engine import analyze_market_environment, analyze_sector, build_capital_flow_history, pack_index_detail

WEB_DATA_DIR = os.path.join(BASE_DIR, "web", "data")
SECTORS_DIR = os.path.join(WEB_DATA_DIR, "sectors")
INDICES_DIR = os.path.join(WEB_DATA_DIR, "indices")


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

    buys = radar["action_buy"]
    buy_txt = "、".join(f"{x['name']}[{x['action']['label']}]" for x in buys[:3]) if buys else "暂无达标右侧可配行业，建议耐心观望"
    watches = radar["watch_squeeze"]
    lefts = radar["left_watch"]
    avoids = radar["avoid_risk"]
    avoid_names = "、".join(f"{x['name']}({x['action']['label']})" for x in avoids[:4])
    risk_txt = f"重点回避/防追高：{avoid_names}" if avoids else "暂无显著过热或集中雷区"
    line3 = f"【综合建议】可配/轻仓试错：{buy_txt}；自选待触发 {len(watches)} 个，左侧观察 {len(lefts)} 个；{risk_txt}。"

    return {
        "trade_date": trade_date,
        "lines": [line1, line2, line3],
        "copy_text": f"【申万行业盘后复盘简报 · {trade_date}】\n1. {line1}\n2. {line2}\n3. {line3}\n（注：基于量化技术面与排雷规则自动生成，仅供投研参考）",
    }


def build_all(force_constituents=False):
    t_start = time.time()
    os.makedirs(SECTORS_DIR, exist_ok=True)
    os.makedirs(INDICES_DIR, exist_ok=True)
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

    # 为独立主页面「资金风向 (capital.html)」输出全量多周期历史数据包（支持前端无限制自由选周期与自定义起止日期）
    cap_pkg = build_capital_flow_history(raw, bench_dfs, market_env.get("capital_flow", {}), max_days=650)
    save_json(os.path.join(WEB_DATA_DIR, "capital_flow.json"), cap_pkg)

    # 打包 6 大宽基指数完整 K 线与 MA/EMA/MACD/KDJ/RSI/OBV 数据（供点击指数查看详情与分时）
    sym_by_code = {"000001": "sh000001", "399001": "sz399001", "399006": "sz399006", "000688": "sh000688", "000985": "sh000985", "000300": "sh000300"}
    for idx_state in market_env.get("indices", []):
        ic = idx_state.get("code")
        sym = sym_by_code.get(ic)
        if sym and sym in bench_dfs:
            idx_state["symbol"] = sym
            save_json(
                os.path.join(INDICES_DIR, f"{ic}.json"),
                pack_index_detail(sym, idx_state, bench_dfs[sym]["d"], bench_dfs[sym]["w"]),
            )

    # 同步打包 10 只国家队核心宽基 ETF 详情与 K 线到 web/data/indices/{code}.json（支持点击直接看分时/五日/日K/周K）
    for betf in market_env.get("capital_flow", {}).get("etfs", []):
        bsym = betf["symbol"]
        brecs = raw["etf_klines"].get(bsym, [])
        bd = compute_core_indicators(records_to_df(brecs), ind_params)
        bw = compute_core_indicators(resample_weekly(bd), ind_params) if not bd.empty else bd
        if not bd.empty:
            b_state = {
                "code": betf["code"],
                "name": betf["name"],
                "symbol": bsym,
                "close": betf["price"],
                "pct_chg": betf["pct_chg"],
                "trend_label": f"{betf['tier_name']} · 量比 {betf['vol_ratio']}x",
                "pct_5d": round(float((bd["close"].iloc[-1] / bd["close"].iloc[-6] - 1.0) * 100.0), 2) if len(bd) >= 6 else None,
                "pct_20d": round(float((bd["close"].iloc[-1] / bd["close"].iloc[-21] - 1.0) * 100.0), 2) if len(bd) >= 21 else None,
            }
            save_json(
                os.path.join(INDICES_DIR, f"{betf['code']}.json"),
                pack_index_detail(bsym, b_state, bd, bw),
            )

    # 同步将 10 只宽基 ETF 写入 live_universe.json（供前端每15秒自动直连刷价并折算实时量比）
    broad_syms = [b["symbol"] for b in raw.get("broad_etf_specs", [])]
    for uni_path in (os.path.join(CONFIG_DIR, "live_universe.json"), os.path.join(WEB_DATA_DIR, "live_universe.json")):
        uni = load_json(uni_path)
        if isinstance(uni, dict):
            uni["broad_etfs"] = broad_syms
            save_json(uni_path, uni)

    # 计算 31 行业截面波动率排名 (ATR% 越低越稳健，v4低波因子)
    atr_vals = {}
    for c_k, pair in sw_dfs.items():
        if not pair["d"].empty and "atr_pct" in pair["d"].columns:
            v = pair["d"]["atr_pct"].iloc[-1]
            if v == v:
                atr_vals[c_k] = float(v)
    atr_arr = np.array(list(atr_vals.values()), dtype=float) if atr_vals else np.array([2.0])
    atr_rank_map = {k: round(float(np.mean(atr_arr <= v) * 100.0), 1) for k, v in atr_vals.items()}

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
            atr_rank_pct=atr_rank_map.get(code, 50.0),
        )
        summaries.append(summary)
        save_json(os.path.join(SECTORS_DIR, f"{code}.json"), detail)

    summaries.sort(key=lambda x: (x["total_score"], x["pct_chg"] or -99), reverse=True)

    # 严格互斥的4栏「每日综合操作建议雷达」（每个行业最多归属1栏，杜绝左右互搏！）
    radar = {
        "action_buy": [s for s in summaries if s["action"]["radar_bucket"] == "action_buy"],
        "watch_squeeze": [s for s in summaries if s["action"]["radar_bucket"] == "watch_squeeze"],
        "left_watch": [s for s in summaries if s["action"]["radar_bucket"] == "left_watch"],
        "avoid_risk": [s for s in summaries if s["action"]["radar_bucket"] == "avoid_risk"],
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
            "version": "4.2.1",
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
                    "action": x["action"],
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
