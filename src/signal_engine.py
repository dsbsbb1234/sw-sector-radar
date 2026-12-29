# -*- coding: utf-8 -*-
"""
A股申万一级行业 — 五步全维风控闭环 & 四维正交信号引擎
Step 1: 宏观流动性与大盘环境
Step 2: 行业基本面估值安全垫与暴雷排雷护盾
Step 3: 行情状态自动判定与四维正交自适应打分（显性列出启用/屏蔽指标）
Step 4: 量价结构、标准买卖信号、2:1盈亏比门槛与概率统计衔接
Step 5: ATR/结构止损锚点、防误用警示徽章与代表性ETF联动
"""
import math
import numpy as np
import pandas as pd

from indicators import compute_core_indicators, compute_rrg_series, detect_divergence_at, records_to_df, resample_weekly
from backtest_stats import evaluate_signals_at_day

POS_PREDICT_KEYWORDS = ("预增", "略增", "扭亏", "续盈")
NEG_PREDICT_KEYWORDS = ("预减", "略减", "首亏", "续亏", "增亏", "减亏", "不确定")


def _r(val, digits=2):
    if val is None or (isinstance(val, float) and (math.isnan(val) or math.isinf(val))):
        return None
    return round(float(val), digits)


def _pctile_rank(series_vals, current_val):
    arr = np.array([x for x in series_vals if x is not None and x > 0], dtype=float)
    if len(arr) < 20 or current_val is None or current_val <= 0:
        return None
    return round(float(np.mean(arr <= current_val) * 100.0), 1)


def _is_st_name(name):
    if not name:
        return False
    u = str(name).upper()
    return ("ST" in u) or ("退" in u)


def _summarize_index_state(df_d, df_w, name, code, quote=None):
    if df_d.empty:
        return {"code": code, "name": name, "status": "数据缺失"}
    last_d = df_d.iloc[-1]
    last_w = df_w.iloc[-1] if not df_w.empty else last_d
    d_bull = bool(last_d["close"] > last_d["ema20"] and last_d["ema20"] >= last_d["ema60"] * 0.995)
    w_bull = bool(last_w["close"] > last_w["ema20"])
    w_top_pressure = False
    if len(df_w) >= 52:
        w_high52 = df_w["high"].iloc[-53:-1].max()
        w_top_pressure = bool(last_w["close"] >= w_high52 * 0.96 and last_w["close"] <= w_high52 * 1.01)

    if w_bull and d_bull:
        trend_label = "周日共振多头"
    elif w_bull and not d_bull:
        trend_label = "周多日调（震荡）"
    elif not w_bull and d_bull:
        trend_label = "周空日弹（弱反）"
    else:
        trend_label = "周日共振空头"

    return {
        "code": code,
        "name": name,
        "date": last_d["date"].strftime("%Y-%m-%d"),
        "close": _r(last_d["close"], 2),
        "pct_chg": _r(quote["pct_chg"] if quote and quote.get("pct_chg") is not None else last_d["pct_chg"], 2),
        "pct_5d": _r((last_d["close"] / df_d["close"].iloc[-6] - 1.0) * 100.0, 2) if len(df_d) >= 6 else None,
        "pct_20d": _r((last_d["close"] / df_d["close"].iloc[-21] - 1.0) * 100.0, 2) if len(df_d) >= 21 else None,
        "ema20": _r(last_d["ema20"], 2),
        "ema60": _r(last_d["ema60"], 2),
        "adx": _r(last_d["adx"], 1),
        "rsi": _r(last_d["rsi"], 1),
        "d_bull": d_bull,
        "w_bull": w_bull,
        "w_top_pressure": w_top_pressure,
        "trend_label": trend_label,
    }


def analyze_market_environment(raw, bench_dfs, sw_dfs, params):
    """Step 1: 宏观流动性 + 沪深300/中证全指趋势 + 全市场广度温度计"""
    quotes = raw["quotes"]
    constituents = raw["constituents"]
    macro = raw["macro"]
    risk_cfg = params.get("risk_defaults", {})

    hs300_state = _summarize_index_state(
        bench_dfs["sh000300"]["d"], bench_dfs["sh000300"]["w"], "沪深300", "000300", quotes.get("sh000300")
    )
    zzqz_state = _summarize_index_state(
        bench_dfs["sh000985"]["d"], bench_dfs["sh000985"]["w"], "中证全指", "000985", quotes.get("sh000985")
    )
    sh_state = _summarize_index_state(
        bench_dfs["sh000001"]["d"], bench_dfs["sh000001"]["w"], "上证指数", "000001", quotes.get("sh000001")
    )

    # 全市场成分股广度（去重、剔除停牌和ST统计真实广度，但单独保留ST总数）
    seen = set()
    up_cnt = down_cnt = flat_cnt = big_up = big_down = limit_up = limit_down = st_cnt = 0
    total_amt_yi = 0.0
    for stocks in constituents.values():
        for s in stocks:
            sc = s["code"]
            if sc in seen:
                continue
            seen.add(sc)
            sym = ("sh" if sc.startswith(("6", "9")) else ("bj" if sc.startswith(("4", "8", "92")) else "sz")) + sc
            q = quotes.get(sym)
            if not q or q["price"] <= 0:
                continue
            total_amt_yi += (q["amount_wan"] or 0.0) / 10000.0
            if _is_st_name(q["name"]) or _is_st_name(s.get("name")):
                st_cnt += 1
                continue
            pct = q["pct_chg"] or 0.0
            if pct > 0.01:
                up_cnt += 1
            elif pct < -0.01:
                down_cnt += 1
            else:
                flat_cnt += 1
            if pct >= 5.0:
                big_up += 1
            if pct <= -5.0:
                big_down += 1
            lim = 19.5 if sc.startswith(("30", "68")) else (29.5 if sc.startswith(("4", "8", "92")) else 9.5)
            if pct >= lim:
                limit_up += 1
            if pct <= -lim:
                limit_down += 1

    valid_total = up_cnt + down_cnt + flat_cnt
    up_ratio = round(up_cnt / valid_total * 100.0, 1) if valid_total > 0 else 50.0
    big_down_ratio = round(big_down / valid_total * 100.0, 2) if valid_total > 0 else 0.0

    # 用31个申万行业近20日日均成交额总和作为两市流动性水位基线
    sw_latest_amt = 0.0
    sw_ma20_amt = 0.0
    for code, pair in sw_dfs.items():
        d = pair["d"]
        if not d.empty and "amount" in d.columns:
            sw_latest_amt += float(d["amount"].iloc[-1] or 0.0)
            sw_ma20_amt += float(d["amount"].tail(20).mean() or 0.0)
    amt_vs_ma20 = round(sw_latest_amt / sw_ma20_amt, 2) if sw_ma20_amt > 0 else 1.0
    market_amt_display = round(total_amt_yi if total_amt_yi > 1000 else sw_latest_amt, 0)

    # 宏观流动性（两融与10年国债）
    rzrq_list = macro.get("rzrq", [])
    rzrq_latest = rzrq_list[-1] if rzrq_list else None
    rzrq_chg_5d = None
    if len(rzrq_list) >= 6:
        rzrq_chg_5d = round(rzrq_list[-1]["rzrqye_yi"] - rzrq_list[-6]["rzrqye_yi"], 1)

    bond_list = macro.get("bond10y", [])
    bond_latest = bond_list[-1] if bond_list else None

    # 判定市场环境温度（顺风 / 震荡中性 / 逆风预警）
    score = 50
    score += 18 if hs300_state.get("w_bull") else -18
    score += 12 if hs300_state.get("d_bull") else -12
    score += 15 if zzqz_state.get("w_bull") else -15
    score += 10 if zzqz_state.get("d_bull") else -10
    if up_ratio >= 60:
        score += 8
    elif up_ratio <= 35:
        score -= 10
    if amt_vs_ma20 >= 1.1:
        score += 5
    elif amt_vs_ma20 <= 0.8:
        score -= 8
    if big_down_ratio >= 5.0 or limit_down >= 40:
        score -= 15
    score = max(0, min(100, int(round(score))))

    liquidity_alerts = []
    if amt_vs_ma20 <= 0.78:
        liquidity_alerts.append(f"两市成交额较20日均额萎缩({amt_vs_ma20:.2f}x)，流动性偏紧")
    if limit_down >= 30 or big_down_ratio >= 5.0:
        liquidity_alerts.append(f"市场局部恐慌（大跌≥5%达{big_down}家、跌停约{limit_down}家），防范系统性情绪击穿技术支撑")
    if rzrq_chg_5d is not None and rzrq_chg_5d < -300:
        liquidity_alerts.append(f"近5日两融余额净流出 {abs(rzrq_chg_5d):.0f} 亿元，杠杆资金收缩")

    if score >= 62 and not (limit_down >= 45):
        regime = "顺风区"
        pos_factor = risk_cfg.get("tailwind_position_factor", 1.0)
        advice = "大盘周日线整体偏多，适合按行业轮动与右侧回踩/突破信号执行正常仓位。"
    elif score >= 38:
        regime = "震荡中性区"
        pos_factor = risk_cfg.get("neutral_position_factor", 0.8)
        advice = "指数处于震荡或周日分歧阶段，宜聚焦 RRG 领先/改善象限强势行业，重回踩低吸、忌盲目追高。"
    else:
        regime = "逆风预警区"
        pos_factor = risk_cfg.get("headwind_position_factor", 0.5)
        advice = "大盘处于空头或流动性承压环境，单行业右侧突破假信号概率显著上升，建议仓位上限折半并严守止损。"

    return {
        "regime": regime,
        "temperature_score": score,
        "position_factor": pos_factor,
        "advice": advice,
        "indices": [hs300_state, zzqz_state, sh_state],
        "breadth": {
            "valid_stocks": valid_total,
            "st_excluded": st_cnt,
            "up_count": up_cnt,
            "down_count": down_cnt,
            "flat_count": flat_cnt,
            "up_ratio_pct": up_ratio,
            "big_up_count": big_up,
            "big_down_count": big_down,
            "limit_up_est": limit_up,
            "limit_down_est": limit_down,
            "total_amount_yi": market_amt_display,
            "amount_vs_ma20": amt_vs_ma20,
        },
        "macro": {
            "rzrq_yi": rzrq_latest["rzrqye_yi"] if rzrq_latest else None,
            "rzrq_date": rzrq_latest["date"] if rzrq_latest else "",
            "rzrq_chg_5d_yi": rzrq_chg_5d,
            "bond10y_pct": bond_latest["yield_pct"] if bond_latest else None,
            "bond10y_date": bond_latest["date"] if bond_latest else "",
        },
        "liquidity_alerts": liquidity_alerts,
    }


def analyze_sector_breadth_and_fundamentals(code, raw, params):
    """汇总单行业：1) 剔除ST后的当日内部宽度快照 + Top5领涨股；2) 基本面估值分位与暴雷排雷护盾"""
    stocks = raw["constituents"].get(code, [])
    quotes = raw["quotes"]
    val_hist = raw["sw_valuations"].get(code, [])
    forecast_by_code = raw["forecast"].get("by_code", {})
    pledge_by_code = raw["pledge"].get("by_code", {})
    th = params.get("fundamental_thresholds", {})

    # 1. 估值与近5年历史分位
    latest_val = val_hist[-1] if val_hist else {}
    pe_now = latest_val.get("pe")
    pb_now = latest_val.get("pb")
    dp_now = latest_val.get("dp")
    turnover_now = latest_val.get("turnover")
    amt_share_now = latest_val.get("amount_share_pct")
    amt_share_ma20 = (
        round(float(np.mean([x["amount_share_pct"] for x in val_hist[-20:] if x.get("amount_share_pct") is not None])), 2)
        if val_hist
        else None
    )
    pe_pctile = _pctile_rank([x.get("pe") for x in val_hist], pe_now)
    pb_pctile = _pctile_rank([x.get("pb") for x in val_hist], pb_now)

    # 2. 成分股当日宽度快照（剔除ST） + 基本面暴雷聚合
    total_const = len(stocks)
    st_cnt = 0
    valid_cnt = 0
    up_cnt = down_cnt = big_up = big_down = limit_up = loss_cnt = pe_valid_cnt = 0
    fc_total = fc_pos = fc_neg = 0
    high_pledge_cnt = 0
    stock_rows = []
    sector_amt_yi = 0.0

    for s in stocks:
        sc = s["code"]
        sym = ("sh" if sc.startswith(("6", "9")) else ("bj" if sc.startswith(("4", "8", "92")) else "sz")) + sc
        q = quotes.get(sym)
        sname = (q["name"] if q and q.get("name") else s.get("name", ""))
        is_st = _is_st_name(sname)
        if is_st:
            st_cnt += 1

        # 业绩预告统计（全成分股口径，反映行业暴雷密度）
        fc = forecast_by_code.get(sc)
        if fc:
            fc_total += 1
            pt = fc.get("predict_type", "")
            if any(k in pt for k in POS_PREDICT_KEYWORDS):
                fc_pos += 1
            elif any(k in pt for k in NEG_PREDICT_KEYWORDS):
                fc_neg += 1

        # 高股权质押统计
        if sc in pledge_by_code:
            high_pledge_cnt += 1

        if not q or q["price"] <= 0:
            continue
        amt_yi = (q["amount_wan"] or 0.0) / 10000.0
        sector_amt_yi += amt_yi

        # 亏损股统计（PE<0）
        if q.get("pe") is not None and q["pe"] != 0:
            pe_valid_cnt += 1
            if q["pe"] < 0:
                loss_cnt += 1

        # 内部宽度计算严格剔除 ST/*ST
        if is_st:
            continue
        valid_cnt += 1
        pct = q["pct_chg"] or 0.0
        if pct > 0.01:
            up_cnt += 1
        elif pct < -0.01:
            down_cnt += 1
        if pct >= 5.0:
            big_up += 1
        if pct <= -5.0:
            big_down += 1
        lim = 19.5 if sc.startswith(("30", "68")) else (29.5 if sc.startswith(("4", "8", "92")) else 9.5)
        if pct >= lim:
            limit_up += 1
        stock_rows.append({
            "code": sc,
            "name": sname,
            "price": _r(q["price"], 2),
            "pct_chg": _r(pct, 2),
            "amount_yi": _r(amt_yi, 2),
            "turnover": _r(q.get("turnover"), 2),
        })

    up_ratio = round(up_cnt / valid_cnt * 100.0, 1) if valid_cnt > 0 else None
    st_ratio = round(st_cnt / total_const * 100.0, 1) if total_const > 0 else 0.0
    loss_ratio = round(loss_cnt / pe_valid_cnt * 100.0, 1) if pe_valid_cnt > 0 else None
    fc_neg_ratio = round(fc_neg / fc_total * 100.0, 1) if fc_total >= 3 else None
    pledge_ratio = round(high_pledge_cnt / total_const * 100.0, 1) if total_const > 0 else 0.0

    # 当日领涨代表股 Top 5（过滤极低成交额 < 0.3 亿的冷门股以提升代表性）
    liquid_rows = [r for r in stock_rows if (r["amount_yi"] or 0) >= 0.3]
    top_gainers = sorted(liquid_rows or stock_rows, key=lambda x: (x["pct_chg"] or -99, x["amount_yi"] or 0), reverse=True)[:5]

    # 基本面排雷标签与评级
    flags = []
    risk_hits = 0
    safety_hits = 0

    if pe_pctile is not None:
        if pe_pctile >= th.get("pe_high_pct", 85.0):
            flags.append({"type": "warn", "text": f"高估值防杀估值(PE 5年分位 {pe_pctile:.0f}%)"})
            risk_hits += 1
        elif pe_pctile <= th.get("pe_low_pct", 25.0):
            flags.append({"type": "safe", "text": f"低估值安全垫(PE 5年分位 {pe_pctile:.0f}%)"})
            safety_hits += 1

    if pb_pctile is not None:
        if pb_pctile >= th.get("pb_high_pct", 85.0):
            flags.append({"type": "warn", "text": f"PB处于高位(5年分位 {pb_pctile:.0f}%)"})
            risk_hits += 1
        elif pb_pctile <= th.get("pb_low_pct", 25.0):
            flags.append({"type": "safe", "text": f"PB低位安全垫(5年分位 {pb_pctile:.0f}%)"})
            safety_hits += 1

    if dp_now is not None and dp_now >= 3.5:
        flags.append({"type": "safe", "text": f"高股息保护({dp_now:.2f}%)"})
        safety_hits += 1

    if st_ratio >= th.get("st_ratio_warn_pct", 5.0):
        flags.append({"type": "warn", "text": f"ST风险股偏多({st_cnt}家/{st_ratio:.1f}%)"})
        risk_hits += 1

    if loss_ratio is not None and loss_ratio >= th.get("loss_ratio_warn_pct", 30.0):
        flags.append({"type": "warn", "text": f"板块亏损股占比较高({loss_ratio:.1f}%)"})
        risk_hits += 1

    if fc_neg_ratio is not None and fc_neg_ratio >= th.get("forecast_neg_warn_pct", 45.0):
        flags.append({"type": "danger", "text": f"近期业绩预告雷区偏密(预亏/预减 {fc_neg}/{fc_total}家, {fc_neg_ratio:.0f}%)"})
        risk_hits += 2
    elif fc_total >= 5 and fc_neg_ratio is not None and fc_neg_ratio <= 25.0:
        flags.append({"type": "safe", "text": f"近期业绩预告偏暖(预喜 {fc_pos}/{fc_total}家)"})
        safety_hits += 1

    if pledge_ratio >= th.get("high_pledge_sector_warn_pct", 5.0):
        flags.append({"type": "warn", "text": f"高股权质押(≥30%)个股达 {high_pledge_cnt} 家({pledge_ratio:.1f}%)"})
        risk_hits += 1

    if risk_hits >= 3:
        fund_status = "fail"
        fund_label = "排雷警示"
    elif risk_hits >= 1:
        fund_status = "warn"
        fund_label = "局部需排雷"
    elif safety_hits >= 1:
        fund_status = "pass"
        fund_label = "安全垫较厚"
    else:
        fund_status = "pass"
        fund_label = "基本面中性"

    breadth = {
        "total_constituents": total_const,
        "valid_non_st": valid_cnt,
        "st_count": st_cnt,
        "st_ratio_pct": st_ratio,
        "up_count": up_cnt,
        "down_count": down_cnt,
        "up_ratio_pct": up_ratio,
        "big_up_count": big_up,
        "big_down_count": big_down,
        "limit_up_count": limit_up,
        "amount_yi": _r(sector_amt_yi, 1),
        "amount_share_pct": _r(amt_share_now, 2),
        "amount_share_ma20_pct": _r(amt_share_ma20, 2),
        "amount_share_chg": _r((amt_share_now - amt_share_ma20), 2) if (amt_share_now is not None and amt_share_ma20 is not None) else None,
        "turnover_pct": _r(turnover_now, 2),
        "top_gainers": top_gainers,
    }

    fundamentals = {
        "status": fund_status,
        "label": fund_label,
        "val_date": latest_val.get("date", ""),
        "pe": _r(pe_now, 2),
        "pe_pctile_5y": pe_pctile,
        "pb": _r(pb_now, 2),
        "pb_pctile_5y": pb_pctile,
        "dividend_yield_pct": _r(dp_now, 2),
        "loss_ratio_pct": loss_ratio,
        "st_count": st_cnt,
        "st_ratio_pct": st_ratio,
        "forecast_total": fc_total,
        "forecast_pos": fc_pos,
        "forecast_neg": fc_neg,
        "forecast_neg_ratio_pct": fc_neg_ratio,
        "forecast_dominant_period": raw["forecast"].get("dominant_report_date", ""),
        "high_pledge_count": high_pledge_cnt,
        "high_pledge_ratio_pct": pledge_ratio,
        "pledge_date": raw["pledge"].get("trade_date", ""),
        "flags": flags,
    }
    return breadth, fundamentals


def analyze_etfs_for_sector(code, sector_df_d, raw, params):
    """计算行业关联代表 ETF 的流动性评级、周/日趋势、ATR止损与相对行业20日偏离度"""
    cfg = raw["etf_mapping"].get(code, {"has_pure_etf": False, "note": "", "etfs": []})
    etf_klines = raw["etf_klines"]
    quotes = raw["quotes"]
    low_liq_wan = params.get("risk_defaults", {}).get("etf_low_liquidity_wan", 5000.0)
    atr_mult = params.get("risk_defaults", {}).get("atr_stop_multiplier", 1.5)

    sec_ret20 = (
        float((sector_df_d["close"].iloc[-1] / sector_df_d["close"].iloc[-21] - 1.0) * 100.0)
        if len(sector_df_d) >= 21
        else None
    )

    items = []
    any_low_liq = False
    for e in cfg.get("etfs", []):
        sym = f"{e['market']}{e['code']}"
        recs = etf_klines.get(sym, [])
        q = quotes.get(sym)
        df_d = compute_core_indicators(records_to_df(recs), params.get("indicator_params"))
        df_w = compute_core_indicators(resample_weekly(df_d), params.get("indicator_params")) if not df_d.empty else pd.DataFrame()

        if df_d.empty:
            items.append({
                "code": e["code"],
                "symbol": sym,
                "name": e["name"],
                "role": e.get("role", "主力"),
                "status": "行情暂缺",
            })
            continue

        last = df_d.iloc[-1]
        last_w = df_w.iloc[-1] if not df_w.empty else last
        price = q["price"] if (q and q["price"] > 0) else float(last["close"])
        pct = q["pct_chg"] if (q and q.get("pct_chg") is not None) else float(last["pct_chg"])
        today_amt_wan = q["amount_wan"] if (q and q.get("amount_wan") and q["amount_wan"] > 0) else float(last.get("amount", 0.0) or 0.0)

        # 用近20日估算成交额均值（并与当日真实成交额对齐校验量级）
        ma20_amt_wan = float(df_d["amount"].tail(20).mean()) if "amount" in df_d.columns else today_amt_wan
        if ma20_amt_wan <= 0:
            ma20_amt_wan = today_amt_wan

        if ma20_amt_wan >= 20000:
            liq_grade = "高"
        elif ma20_amt_wan >= low_liq_wan:
            liq_grade = "中"
        else:
            liq_grade = "低"
            if e.get("role") == "主力":
                any_low_liq = True

        etf_ret20 = float((last["close"] / df_d["close"].iloc[-21] - 1.0) * 100.0) if len(df_d) >= 21 else None
        tracking_diff = round(etf_ret20 - sec_ret20, 2) if (etf_ret20 is not None and sec_ret20 is not None) else None

        atr_val = float(last["atr"]) if pd.notna(last["atr"]) else price * 0.02
        atr_stop = round(price - atr_mult * atr_val, 3)
        stop_pct = round((1.0 - atr_stop / price) * 100.0, 2) if price > 0 else 4.0
        d_bull = bool(last["close"] > last["ema20"] and last["ema20"] >= last["ema60"] * 0.995)
        w_bull = bool(last_w["close"] > last_w["ema20"])

        items.append({
            "code": e["code"],
            "symbol": sym,
            "name": (q["name"] if q and q.get("name") else e["name"]),
            "alias": e["name"],
            "role": e.get("role", "主力"),
            "price": _r(price, 3),
            "pct_chg": _r(pct, 2),
            "ret_20d": _r(etf_ret20, 2),
            "tracking_diff_20d": tracking_diff,
            "today_amount_wan": _r(today_amt_wan, 1),
            "ma20_amount_wan": _r(ma20_amt_wan, 1),
            "liquidity_grade": liq_grade,
            "d_bull": d_bull,
            "w_bull": w_bull,
            "trend_label": "周日多头" if (w_bull and d_bull) else ("周多日调" if w_bull else ("周空日弹" if d_bull else "周日空头")),
            "ema20": _r(last["ema20"], 3),
            "atr_stop": atr_stop,
            "atr_stop_pct": stop_pct,
        })

    return {
        "has_pure_etf": bool(cfg.get("has_pure_etf", False)),
        "note": cfg.get("note", ""),
        "low_liquidity_warning": any_low_liq,
        "items": items,
    }


def analyze_sector(ind, df_d, df_w, bench_df_d, rps_map, market_env, raw, bt_res, market_bt, params):
    """对单个申万一级行业执行完整四维正交打分、行情定性、五步体检与风控护栏计算"""
    code = ind["code"]
    name = ind["name"]
    risk_cfg = params.get("risk_defaults", {})
    atr_mult = risk_cfg.get("atr_stop_multiplier", 1.5)
    min_rr = risk_cfg.get("min_reward_risk_ratio", 2.0)
    exc_rr = risk_cfg.get("excellent_reward_risk_ratio", 3.0)

    breadth, fundamentals = analyze_sector_breadth_and_fundamentals(code, raw, params)
    etf_info = analyze_etfs_for_sector(code, df_d, raw, params)
    rrg = compute_rrg_series(df_d, bench_df_d, params.get("indicator_params", {}).get("rrg_tail_weeks", 6))

    last_d = df_d.iloc[-1]
    prev_d = df_d.iloc[-2] if len(df_d) >= 2 else last_d
    last_w = df_w.iloc[-1] if not df_w.empty else last_d
    c = float(last_d["close"])

    # 周线状态与顶部压制检测
    w_bull = bool(last_w["close"] > last_w["ema20"])
    w_ema_align = bool(last_w["ema20"] > last_w["ema60"]) if pd.notna(last_w.get("ema60")) else w_bull
    w_macd_pos = bool(last_w["dif"] > 0) if pd.notna(last_w.get("dif")) else False
    w_high52 = float(df_w["high"].iloc[-53:-1].max()) if len(df_w) >= 53 else float(df_w["high"].max())
    w_top_pressure = bool(c >= w_high52 * 0.96 and c <= w_high52 * 1.015)

    # 日线核心状态
    d_ema_bull = bool(last_d["ema20"] > last_d["ema60"] and c > last_d["ema20"])
    d_ema_mid = bool(c > last_d["ema20"] and last_d["ema20"] <= last_d["ema60"])
    d_ema_pullback = bool(last_d["ema20"] > last_d["ema60"] and c <= last_d["ema20"] and c >= last_d["ema60"])
    adx = float(last_d["adx"]) if pd.notna(last_d["adx"]) else 18.0
    plus_di = float(last_d["plus_di"]) if pd.notna(last_d["plus_di"]) else 20.0
    minus_di = float(last_d["minus_di"]) if pd.notna(last_d["minus_di"]) else 20.0
    st_dir = int(last_d["supertrend_dir"])
    dif = float(last_d["dif"])
    dea = float(last_d["dea"])
    macd_hist = float(last_d["macd_hist"])
    prev_hist = float(prev_d["macd_hist"])
    vol_ratio = float(last_d["vol_ratio"]) if pd.notna(last_d["vol_ratio"]) else 1.0
    obv_above_ma = bool(last_d["obv"] > last_d["obv_ma20"])
    obv_high20 = bool(last_d["obv_high20"])
    rsi = float(last_d["rsi"])
    k_val, d_val, j_val = float(last_d["k"]), float(last_d["d"]), float(last_d["j"])
    bbw_pctile = float(last_d["bbw_pctile"]) if pd.notna(last_d["bbw_pctile"]) else 50.0
    boll_pct_b = float(last_d["boll_pct_b"]) if pd.notna(last_d["boll_pct_b"]) else 0.5
    atr = float(last_d["atr"]) if pd.notna(last_d["atr"]) else c * 0.02
    atr_pct = float(last_d["atr_pct"]) if pd.notna(last_d["atr_pct"]) else 2.0
    bias20 = float(last_d["bias20"]) if pd.notna(last_d["bias20"]) else 0.0
    div = detect_divergence_at(df_d, len(df_d) - 1, lookback=35)

    # 1. 自动行情状态判定（Market Regime）+ 启用/屏蔽指标说明
    if bbw_pctile <= 22.0 and c >= last_d["ema20"] * 0.985:
        regime = "缩量变盘前夕"
        active_inds = ["布林带带宽(BBW压缩)", "关键前高/上轨枢纽", "成交量比(待放量确认)", "OBV资金流"]
        masked_inds = ["均线滞后金叉(盘整易缠绕)", "短线KDJ高频波动"]
        weights = {"trend": 0.25, "momentum": 0.25, "volume": 0.30, "osc": 0.20}
    elif w_bull and last_d["ema20"] > last_d["ema60"] and (adx >= 20.0 or dif > 0):
        regime = "单边上升"
        active_inds = ["周/日EMA20&60多头排列", "MACD零轴上动能", "RS/RPS相对强度", "回踩缩量/突破放量"]
        masked_inds = ["RSI>70与KDJ>80超买卖出信号(防强趋势钝化卖飞)"]
        weights = {"trend": 0.40, "momentum": 0.30, "volume": 0.20, "osc": 0.10}
    elif div["bull_div"] and c < last_d["ema60"] * 1.03:
        regime = "底部筑底预警"
        active_inds = ["MACD/RSI底背离", "OBV率先抬升", "底部温和放量", "突破EMA20右侧确认"]
        masked_inds = ["滞后中长均线空头排列", "单次背离即重仓(需等右侧站稳)"]
        weights = {"trend": 0.15, "momentum": 0.30, "volume": 0.30, "osc": 0.25}
    elif adx < 20.0 and abs(bias20) < 4.5:
        regime = "区间震荡"
        active_inds = ["布林带上下轨(%B)", "RSI/KDJ低位拐头", "箱体支撑位缩量企稳", "内部上涨广度"]
        masked_inds = ["均线金叉追高(震荡市易反复打脸)", "追突破型信号"]
        weights = {"trend": 0.15, "momentum": 0.25, "volume": 0.25, "osc": 0.35}
    else:
        regime = "弱势下跌"
        active_inds = ["周/日EMA空头压制监控", "极端负乖离(BIAS20)", "跌势中地量/缩量观察"]
        masked_inds = ["KDJ/RSI普通超卖金叉(防下跌钝化接飞刀)", "短周期反弹信号"]
        weights = {"trend": 0.35, "momentum": 0.25, "volume": 0.20, "osc": 0.20}

    # 2. 四维正交独立打分（各维度 0~100）
    # (a) 趋势维
    t_score = 45.0
    t_score += 20.0 if w_bull else -20.0
    t_score += 12.0 if d_ema_bull else (4.0 if d_ema_pullback else (-5.0 if d_ema_mid else -15.0))
    t_score += 10.0 if st_dir == 1 else -10.0
    if adx >= 22.0:
        t_score += 10.0 if plus_di > minus_di else -10.0
    t_score += 5.0 if last_d["ema20_slope"] > 0 else -5.0
    trend_score = max(0, min(100, int(round(t_score))))

    # (b) 动量与相对强弱维
    rps20 = rps_map.get(code, {}).get("rps20", 50.0)
    rps60 = rps_map.get(code, {}).get("rps60", 50.0)
    m_score = 40.0
    m_score += 14.0 if dif > 0 else -10.0
    m_score += 10.0 if dif > dea else -6.0
    m_score += 6.0 if macd_hist > prev_hist else -4.0
    m_score += (rps20 - 50.0) * 0.35 + (rps60 - 50.0) * 0.25
    if rrg["quadrant"] == "领先":
        m_score += 8.0
    elif rrg["quadrant"] == "改善":
        m_score += 5.0
    elif rrg["quadrant"] == "滞后":
        m_score -= 8.0
    if div["bull_div"]:
        m_score += 8.0
    if div["bear_div"]:
        m_score -= 10.0
    momentum_score = max(0, min(100, int(round(m_score))))

    # (c) 量能与内部宽度维
    v_score = 48.0
    if vol_ratio >= 1.3 and last_d["pct_chg"] > 0:
        v_score += 14.0
    elif vol_ratio >= 1.3 and last_d["pct_chg"] < -0.5:
        v_score -= 14.0
    elif vol_ratio <= 0.85 and last_d["pct_chg"] <= 0 and w_bull:
        v_score += 6.0  # 趋势中缩量回踩加分
    v_score += 10.0 if obv_above_ma else -8.0
    if obv_high20:
        v_score += 8.0
    if breadth["up_ratio_pct"] is not None:
        v_score += (breadth["up_ratio_pct"] - 50.0) * 0.45
    if breadth["amount_share_chg"] is not None and breadth["amount_share_chg"] > 0.2:
        v_score += 6.0
    volume_score = max(0, min(100, int(round(v_score))))

    # (d) 摆动与波动率维（严格按行情状态切换逻辑，防止误用！）
    o_score = 50.0
    if regime == "单边上升":
        # 趋势市：屏蔽超买减分！RSI在45~75健康，回踩40~55加分；仅极端乖离>9%提示勿追
        if 42 <= rsi <= 68:
            o_score += 22.0
        elif rsi > 68:
            o_score += 10.0  # 钝化代表强，不给低分
        else:
            o_score -= 5.0
        if bias20 > 9.0:
            o_score -= 12.0
    elif regime == "缩量变盘前夕":
        o_score += 25.0 if bbw_pctile <= 20.0 else 12.0
        if 45 <= rsi <= 65:
            o_score += 10.0
    elif regime == "区间震荡":
        if boll_pct_b <= 0.25 and (rsi >= prev_d["rsi"] or k_val > d_val):
            o_score += 25.0
        elif boll_pct_b >= 0.85:
            o_score -= 20.0
        if rsi < 38 and rsi > prev_d["rsi"]:
            o_score += 15.0
    else:
        # 筑底/弱势：仅极端超卖拐头或底背离适度加分
        if div["bull_div"]:
            o_score += 18.0
        if bias20 <= -6.0 and rsi > prev_d["rsi"]:
            o_score += 10.0
        elif rsi < 30 and rsi <= prev_d["rsi"]:
            o_score -= 15.0  # 下跌钝化不加分
    osc_score = max(0, min(100, int(round(o_score))))

    total_score = int(
        round(
            trend_score * weights["trend"]
            + momentum_score * weights["momentum"]
            + volume_score * weights["volume"]
            + osc_score * weights["osc"]
        )
    )

    # 3. 检测当前触发信号（包含当日与前1日刚触发的信号，便于盘后捕捉）
    today_sigs = evaluate_signals_at_day(df_d, len(df_d) - 1, w_bull)
    yest_sigs = evaluate_signals_at_day(df_d, len(df_d) - 2, w_bull) if len(df_d) >= 70 else []
    active_signals = list(dict.fromkeys(today_sigs))
    # 补充“缩量蓄势观察”与“高位钝化/背离警示”
    if regime == "缩量变盘前夕" and "缩量变盘突破" not in active_signals:
        active_signals.append("缩量变盘蓄势")
    high_overbought_warn = bool(div["bear_div"] or (bias20 >= 8.5 and rsi >= 75.0))
    if high_overbought_warn:
        active_signals.append("高位钝化/背离警示")
    recent_only_sigs = [s for s in yest_sigs if s not in active_signals]

    # 4. 结构支撑位、ATR止损与上方阻力空间（计算名义盈亏比）
    atr_stop = round(c - atr_mult * atr, 2)
    cand_supports = [x for x in [float(last_d["ema20"]), float(last_d["low20_prev"]), float(last_d["boll_low"])] if pd.notna(x) and x < c * 0.992]
    struct_stop = round(max(cand_supports), 2) if cand_supports else round(c * 0.95, 2)
    # 综合参考止损：取两者更贴近但至少留出 1.5% 缓冲的值
    ref_stop = min(atr_stop, struct_stop) if abs(c - max(atr_stop, struct_stop)) / c < 0.015 else max(atr_stop, struct_stop)
    ref_stop = min(ref_stop, round(c * 0.985, 2))
    stop_loss_pct = round((1.0 - ref_stop / c) * 100.0, 2)

    # 上方最近强阻力
    cand_res = [
        float(x)
        for x in [last_d["high20_prev"], last_d["high60_prev"], last_d["high120_prev"], last_d["boll_up"]]
        if pd.notna(x) and float(x) > c * 1.015
    ]
    if cand_res:
        # 优先选 60/120 日波段强阻力，避免拿很近的 1.6% 小压力误判
        strong_res = [x for x in [last_d["high60_prev"], last_d["high120_prev"]] if pd.notna(x) and float(x) > c * 1.02]
        resistance = round(min(strong_res) if strong_res else max(cand_res), 2)
        res_note = "近60/120日阶段前高阻力"
    else:
        resistance = round(c + 3.0 * atr, 2)
        res_note = "突破半年新高（按3×ATR测算延伸目标）"

    upside_pct = round((resistance / c - 1.0) * 100.0, 2)
    rr_ratio = round(upside_pct / stop_loss_pct, 2) if stop_loss_pct > 0 else 0.0
    rr_grade = "优质(≥3:1)" if rr_ratio >= exc_rr else ("达标(≥2:1)" if rr_ratio >= min_rr else "不足(<2:1)")

    # 5. 六类防误用与风险警示徽章
    warnings = []
    if not w_bull and (d_ema_mid or any(s in active_signals for s in ("主升回踩买点", "放量突破买点", "缩量变盘突破"))):
        warnings.append({"code": "tf_conflict", "level": "danger", "label": "周日冲突", "detail": "日线转强或出信号，但周线仍处于EMA20下方空头压制，须防弱反弹。"})
    if pd.notna(last_d["high20_prev"]) and c > float(last_d["high20_prev"]) and vol_ratio < 1.2:
        warnings.append({"code": "low_vol_break", "level": "warn", "label": "无量突破", "detail": f"价格站上20日高点但量比仅 {vol_ratio:.2f}（<1.2），警惕假突破。"})
    if high_overbought_warn:
        warnings.append({"code": "overbought", "level": "warn", "label": "高位钝化/顶背离", "detail": f"RSI={rsi:.1f} / BIAS20={bias20:+.1f}%，持股可移动止损防卖飞，但空仓忌盲目追高。"})
    if div["bull_div"] and c < float(last_d["ema10"]):
        warnings.append({"code": "div_unconfirmed", "level": "warn", "label": "背离未确认", "detail": "已现底背离减速迹象但尚未站上EMA10，防范连续背离接飞刀。"})
    if etf_info["low_liquidity_warning"] or not etf_info["has_pure_etf"]:
        lbl = "无纯正行业ETF" if not etf_info["has_pure_etf"] else "ETF流动性偏低"
        dtl = etf_info["note"] if not etf_info["has_pure_etf"] else "主力对应ETF近20日均成交额低于5000万元，注意滑点与盘口深度。"
        warnings.append({"code": "etf_liq", "level": "info", "label": lbl, "detail": dtl})
    if market_env["regime"] == "逆风预警区":
        warnings.append({"code": "mkt_headwind", "level": "danger", "label": "大盘逆风", "detail": "大盘整体处于空头预警环境，建议单行业仓位折半并严守止损。"})
    if fundamentals["status"] == "fail":
        warnings.append({"code": "fund_risk", "level": "danger", "label": "基本面排雷警示", "detail": "；".join(f["text"] for f in fundamentals["flags"] if f["type"] in ("warn", "danger"))})

    # 6. 生成「五步全维体检清单」
    # Step 1: 环境过滤
    if market_env["regime"] == "顺风区" and w_bull and not w_top_pressure:
        s1 = {"step": 1, "name": "环境与大周期", "status": "pass", "summary": f"大盘{market_env['regime']} · 周线多头无明显压制", "detail": "大盘与行业周线均处于可操作多头环境。"}
    elif market_env["regime"] == "逆风预警区" or not w_bull:
        s1 = {"step": 1, "name": "环境与大周期", "status": "fail", "summary": f"大盘{market_env['regime']} · 周线{'多头' if w_bull else '空头压制'}", "detail": "大盘逆风或行业周线未站稳EMA20，大级别不配合，需降仓或等待周线转强。"}
    else:
        s1 = {"step": 1, "name": "环境与大周期", "status": "warn", "summary": f"大盘{market_env['regime']} · {'临近52周前高' if w_top_pressure else '周线偏多'}", "detail": "大盘震荡或周线逼近年度强压力带，注意仓位控制、忌追高。"}

    # Step 2: 基本面与估值排雷
    s2 = {
        "step": 2,
        "name": "基本面与排雷",
        "status": fundamentals["status"],
        "summary": f"{fundamentals['label']} · PE分位{fundamentals['pe_pctile_5y'] if fundamentals['pe_pctile_5y'] is not None else '-'}%",
        "detail": "；".join(f["text"] for f in fundamentals["flags"]) if fundamentals["flags"] else "估值中性，未见显著ST/亏损/业绩预告/质押集中风险。",
    }

    # Step 3: 行情匹配与指标选择
    s3_status = "pass" if regime in ("单边上升", "缩量变盘前夕") else ("warn" if regime in ("区间震荡", "底部筑底预警") else "fail")
    s3 = {
        "step": 3,
        "name": "行情与指标匹配",
        "status": s3_status,
        "summary": f"当前判定：{regime}（四维分 {total_score}）",
        "detail": f"启用：{'、'.join(active_inds[:3])} ｜ 屏蔽：{'、'.join(masked_inds)}",
    }

    # Step 4: 量价结构与概率赔率
    vol_ok = obv_above_ma and ((breadth["up_ratio_pct"] or 50) >= 50)
    if rr_ratio >= min_rr and vol_ok and not any(w["code"] == "low_vol_break" for w in warnings):
        s4_status = "pass"
    elif rr_ratio < min_rr:
        s4_status = "fail"
    else:
        s4_status = "warn"
    s4 = {
        "step": 4,
        "name": "量价与盈亏比",
        "status": s4_status,
        "summary": f"名义盈亏比 {rr_ratio:.2f}:1（{rr_grade}） · 上涨占比 {breadth['up_ratio_pct'] if breadth['up_ratio_pct'] is not None else '-'}%",
        "detail": f"量比 {vol_ratio:.2f}，OBV{'站上' if obv_above_ma else '低于'}20日均线；上方空间约 {upside_pct:+.1f}%（{res_note}）。",
    }

    # Step 5: 止损与资金闭环
    s5_status = "pass" if stop_loss_pct <= 7.0 else "warn"
    s5 = {
        "step": 5,
        "name": "止损与仓位闭环",
        "status": s5_status,
        "summary": f"参考止损 {ref_stop:.2f}（幅度 -{stop_loss_pct:.1f}%）",
        "detail": f"结构支撑 {struct_stop:.2f} ｜ 1.5×ATR止损 {atr_stop:.2f}；下方仓位计算器将自动按总资金×1.5%风险、单行业20%及大盘系数({market_env['position_factor']})取最小值。",
    }

    checklist = [s1, s2, s3, s4, s5]
    pass_cnt = sum(1 for x in checklist if x["status"] == "pass")

    # 原始指标客观红绿灯矩阵（双模式视图 B 使用）
    matrix = {
        "w_trend": {"text": "周多" if w_bull else "周空", "tone": "bull" if w_bull else "bear"},
        "ema_align": {
            "text": "多头排列" if d_ema_bull else ("回踩均线" if d_ema_pullback else ("站上20日" if d_ema_mid else "空头排列")),
            "tone": "bull" if d_ema_bull else ("neutral" if (d_ema_pullback or d_ema_mid) else "bear"),
        },
        "adx": {"val": _r(adx, 1), "text": f"{adx:.0f}({'强多' if plus_di>minus_di else '强空'})" if adx >= 22 else f"{adx:.0f}(弱)", "tone": "bull" if (adx >= 22 and plus_di > minus_di) else ("bear" if (adx >= 22 and minus_di >= plus_di) else "neutral")},
        "macd": {
            "text": ("零上金叉" if dif > dea else "零上回调") if dif > 0 else ("零下反弹" if dif > dea else "零下走弱"),
            "tone": "bull" if (dif > 0 and dif > dea) else ("neutral" if (dif > 0 or dif > dea) else "bear"),
        },
        "rps20": {"val": _r(rps20, 0), "tone": "bull" if rps20 >= 75 else ("bear" if rps20 <= 25 else "neutral")},
        "vol_ratio": {"val": _r(vol_ratio, 2), "tone": "bull" if (vol_ratio >= 1.3 and last_d["pct_chg"] > 0) else ("bear" if (vol_ratio >= 1.3 and last_d["pct_chg"] < 0) else "neutral")},
        "obv": {"text": "20日新高" if obv_high20 else ("均线上" if obv_above_ma else "均线下"), "tone": "bull" if (obv_high20 or obv_above_ma) else "bear"},
        "rsi": {"val": _r(rsi, 1), "tone": "warn" if rsi >= 72 else ("bull" if 45 <= rsi < 72 else ("safe" if rsi <= 32 else "neutral"))},
        "kdj": {"val": f"{k_val:.0f}/{d_val:.0f}", "tone": "bull" if (k_val > d_val and d_val < 75) else ("warn" if d_val >= 80 else "bear")},
        "bbw_pctile": {"val": _r(bbw_pctile, 0), "text": f"{bbw_pctile:.0f}%({'压缩' if bbw_pctile<=22 else '常态'})", "tone": "bull" if bbw_pctile <= 22 else "neutral"},
        "atr_stop_pct": {"val": stop_loss_pct, "tone": "neutral" if stop_loss_pct <= 6.0 else "warn"},
    }

    primary_etf = etf_info["items"][0] if etf_info["items"] else None

    # 概要记录（写入 overview.json）
    summary = {
        "code": code,
        "name": name,
        "group": ind.get("group", ""),
        "date": last_d["date"].strftime("%Y-%m-%d"),
        "close": _r(c, 2),
        "pct_chg": _r(last_d["pct_chg"], 2),
        "pct_5d": _r((c / df_d["close"].iloc[-6] - 1.0) * 100.0, 2) if len(df_d) >= 6 else None,
        "pct_20d": _r((c / df_d["close"].iloc[-21] - 1.0) * 100.0, 2) if len(df_d) >= 21 else None,
        "regime": regime,
        "total_score": total_score,
        "dim_scores": {
            "trend": trend_score,
            "momentum": momentum_score,
            "volume": volume_score,
            "osc": osc_score,
        },
        "w_bull": w_bull,
        "d_bull": d_ema_bull,
        "resonance": "周日共振多" if (w_bull and d_ema_bull) else ("周多日调" if w_bull else ("周空日弹" if d_ema_mid else "周日偏空")),
        "signals": active_signals,
        "recent_signals": recent_only_sigs,
        "warnings": warnings,
        "checklist_pass": pass_cnt,
        "rr_ratio": rr_ratio,
        "rr_grade": rr_grade,
        "stop_loss_pct": stop_loss_pct,
        "ref_stop": ref_stop,
        "resistance": resistance,
        "upside_pct": upside_pct,
        "up_ratio_pct": breadth["up_ratio_pct"],
        "big_up_count": breadth["big_up_count"],
        "limit_up_count": breadth["limit_up_count"],
        "amount_share_pct": breadth["amount_share_pct"],
        "pe": fundamentals["pe"],
        "pe_pctile_5y": fundamentals["pe_pctile_5y"],
        "pb": fundamentals["pb"],
        "pb_pctile_5y": fundamentals["pb_pctile_5y"],
        "fund_status": fundamentals["status"],
        "fund_label": fundamentals["label"],
        "rrg": rrg,
        "rps20": _r(rps20, 1),
        "rps60": _r(rps60, 1),
        "primary_etf": {
            "code": primary_etf["code"],
            "name": primary_etf.get("alias", primary_etf["name"]),
            "pct_chg": primary_etf.get("pct_chg"),
            "liquidity_grade": primary_etf.get("liquidity_grade"),
            "has_pure_etf": etf_info["has_pure_etf"],
        } if primary_etf else {"code": "", "name": "无纯正ETF", "pct_chg": None, "liquidity_grade": "-", "has_pure_etf": False},
        "matrix": matrix,
    }

    # 详情记录（写入 web/data/sectors/{code}.json）
    def _pack_kline(frame, max_rows):
        sub = frame.tail(max_rows)
        return [
            {
                "d": row["date"].strftime("%Y-%m-%d"),
                "o": _r(row["open"], 2),
                "h": _r(row["high"], 2),
                "l": _r(row["low"], 2),
                "c": _r(row["close"], 2),
                "v": _r(row["amount"] if pd.notna(row.get("amount")) and row.get("amount", 0) > 0 else row["volume"], 2),
                "p": _r(row["pct_chg"], 2),
                "e20": _r(row["ema20"], 2),
                "e60": _r(row["ema60"], 2),
                "bu": _r(row["boll_up"], 2),
                "bl": _r(row["boll_low"], 2),
                "dif": _r(row["dif"], 2),
                "dea": _r(row["dea"], 2),
                "hist": _r(row["macd_hist"], 2),
                "rsi": _r(row["rsi"], 1),
                "k": _r(row["k"], 1),
                "dv": _r(row["d"], 1),
                "j": _r(row["j"], 1),
                "obv": _r(row["obv"], 1),
            }
            for _, row in sub.iterrows()
        ]

    detail = {
        "summary": summary,
        "checklist": checklist,
        "regime_explain": {
            "regime": regime,
            "weights": weights,
            "active_indicators": active_inds,
            "masked_indicators": masked_inds,
        },
        "risk_panel": {
            "close": _r(c, 2),
            "atr": _r(atr, 2),
            "atr_pct": _r(atr_pct, 2),
            "atr_stop": atr_stop,
            "struct_stop": struct_stop,
            "ref_stop": ref_stop,
            "stop_loss_pct": stop_loss_pct,
            "resistance": resistance,
            "resistance_note": res_note,
            "upside_pct": upside_pct,
            "rr_ratio": rr_ratio,
            "rr_grade": rr_grade,
            "warnings": warnings,
        },
        "breadth": breadth,
        "fundamentals": fundamentals,
        "etfs": etf_info,
        "backtest": {
            "sector": bt_res.get("by_signal", {}),
            "market_benchmark": market_bt,
            "markers": bt_res.get("markers", []),
            "lookback_days": params.get("backtest_params", {}).get("lookback_days", 500),
            "cooldown_days": params.get("backtest_params", {}).get("cooldown_days", 10),
        },
        "daily_kline": _pack_kline(df_d, 260),
        "weekly_kline": _pack_kline(df_w, 120),
    }

    return summary, detail
