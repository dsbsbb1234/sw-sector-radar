# -*- coding: utf-8 -*-
"""
A股申万一级行业 — 买方级五步全维风控闭环 & 四维正交信号引擎（v2.0）
核心升级：
- 连续平滑大盘温度分（5~95分，杜绝0分截断）
- 分行业专属主估值锚（周期/金融主看PB+股息利差，消费/科技主看PE）
- 交易拥挤度（近5年成交额占比分位，>90%过热警示/<15%冷门出清）
- ETF与行业指数按交易日严格对齐计算20日偏离度 + 60日相关系数 + 主力ETF日K打包
- 双基准RRG（沪深300 & 中证全指）+ 5日评分边际变化(score_delta_5d)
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


def _pctile_rank(series_vals, current_val, require_positive=True):
    if require_positive:
        arr = np.array([x for x in series_vals if x is not None and x > 0], dtype=float)
        if len(arr) < 20 or current_val is None or current_val <= 0:
            return None
    else:
        arr = np.array([x for x in series_vals if x is not None], dtype=float)
        if len(arr) < 20 or current_val is None:
            return None
    return round(float(np.mean(arr <= current_val) * 100.0), 1)


def _is_st_name(name):
    if not name:
        return False
    u = str(name).upper()
    return ("ST" in u) or ("退" in u)


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def _summarize_index_state(df_d, df_w, name, code, quote=None):
    if df_d.empty:
        return {"code": code, "name": name, "status": "数据缺失"}
    last_d = df_d.iloc[-1]
    last_w = df_w.iloc[-1] if not df_w.empty else last_d
    d_bull = bool(last_d["close"] > last_d["ema20"] and last_d["ema20"] >= last_d["ema60"] * 0.995)
    w_bull = bool(last_w["close"] > last_w["ema20"])
    d_bias20 = float((last_d["close"] / last_d["ema20"] - 1.0) * 100.0) if last_d["ema20"] else 0.0
    w_bias20 = float((last_w["close"] / last_w["ema20"] - 1.0) * 100.0) if last_w["ema20"] else 0.0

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
        "d_bias20": _r(d_bias20, 2),
        "w_bias20": _r(w_bias20, 2),
        "adx": _r(last_d["adx"], 1),
        "rsi": _r(last_d["rsi"], 1),
        "d_bull": d_bull,
        "w_bull": w_bull,
        "w_top_pressure": w_top_pressure,
        "trend_label": trend_label,
    }


def analyze_national_team_and_margin(raw, bench_dfs):
    """
    v4.2 国家队核心宽基ETF量能 + 上交所场内份额真量 + 7大工具共振数量律 + 脉冲重心律 + 两融活跃度引擎
    """
    specs = raw.get("broad_etf_specs", [])
    etf_klines = raw.get("etf_klines", {})
    quotes = raw.get("quotes", {})
    rzrq_list = raw.get("macro", {}).get("rzrq", [])
    sse_shares = raw.get("sse_shares", {})
    tail15_map = raw.get("broad_tail15", {})
    hs_d = bench_dfs.get("sh000300", {}).get("d")
    sse_dates = sorted(sse_shares.keys())

    # 1. 逐只构建 10 只宽基 ETF 日成交额(亿元)时间序列，严格用前20日均额(shift 1)作基线
    tier_series = {"big": None, "mid": None, "gem": None}
    etf_items = []
    seven_tool_codes = {"510050", "510300", "510500", "512100", "512050", "588000", "159915"}
    resonance_names = []
    for sp in specs:
        sym = sp["symbol"]
        recs = etf_klines.get(sym, [])
        q = quotes.get(sym)
        df = records_to_df(recs)
        if df.empty:
            continue
        # 估算每日成交额(亿元)：优先 amount_wan/1e4，否则按 volume(手)*100*close/1e8
        amt_wan = df["amount"].fillna(0.0) if "amount" in df.columns else pd.Series(0.0, index=df.index)
        est_yi = (df["volume"].fillna(0.0) * 100.0 * df["close"].fillna(0.0)) / 1e8
        amt_yi_s = pd.Series(np.where(amt_wan > 100.0, amt_wan / 10000.0, est_yi), index=df["date"], dtype=float)
        # 融合当日最新实时成交额(亿元)
        if q and q.get("amount_wan") and q["amount_wan"] > 0:
            amt_yi_s.iloc[-1] = float(q["amount_wan"]) / 10000.0

        latest_yi = float(amt_yi_s.iloc[-1])
        prev_s = amt_yi_s.iloc[:-1] if len(amt_yi_s) >= 2 else amt_yi_s
        ma5_yi = float(prev_s.tail(5).mean()) if len(prev_s) > 0 else latest_yi
        ma20_yi = float(prev_s.tail(20).mean()) if len(prev_s) > 0 else latest_yi
        mu60_yi = float(prev_s.tail(60).mean()) if len(prev_s) >= 15 else ma20_yi
        sd60_yi = float(prev_s.tail(60).std(ddof=1)) if len(prev_s) >= 15 else 0.0
        vr = round(latest_yi / ma20_yi, 2) if ma20_yi > 0.01 else 1.0
        z60 = round((latest_yi - mu60_yi) / sd60_yi, 2) if sd60_yi > 0.05 else 0.0
        price = float(q["price"]) if (q and q.get("price") and q["price"] > 0) else float(df["close"].iloc[-1])
        pct = float(q["pct_chg"]) if (q and q.get("pct_chg") is not None) else float(df["pct_chg"].iloc[-1])
        pct_5d = round(float((price / float(df["close"].iloc[-6]) - 1.0) * 100.0), 2) if len(df) >= 6 else None
        pct_20d = round(float((price / float(df["close"].iloc[-21]) - 1.0) * 100.0), 2) if len(df) >= 21 else None

        sc_code = sp["code"]
        sh_vals = [(d, sse_shares[d][sc_code]) for d in sse_dates if sc_code in sse_shares.get(d, {})]
        share_now = sh_vals[-1][1] if sh_vals else None
        share_chg_5d = round(sh_vals[-1][1] - sh_vals[-6][1], 2) if len(sh_vals) >= 6 else None
        share_chg_20d = round(sh_vals[-1][1] - sh_vals[-21][1], 2) if len(sh_vals) >= 21 else None
        share_chg_60d_pct = round((sh_vals[-1][1] / sh_vals[-60][1] - 1.0) * 100.0, 1) if (len(sh_vals) >= 60 and sh_vals[-60][1] > 0) else None
        tail15_pct = tail15_map.get(sym)

        if sc_code in seven_tool_codes and vr >= 1.35 and pct > -1.0:
            resonance_names.append(sp["name"])

        etf_items.append({
            "symbol": sym,
            "code": sp["code"],
            "name": sp["name"],
            "tier": sp["tier"],
            "tier_name": sp["tier_name"],
            "exclude_tier_sum": bool(sp.get("exclude_tier_sum", False)),
            "price": _r(price, 3),
            "pct_chg": _r(pct, 2),
            "pct_5d": pct_5d,
            "pct_20d": pct_20d,
            "amount_yi": _r(latest_yi, 2),
            "ma5_amount_yi": _r(ma5_yi, 2),
            "ma20_amount_yi": _r(ma20_yi, 2),
            "vol_ratio": vr,
            "zscore_60d": z60,
            "share_yi": share_now,
            "share_chg_5d": share_chg_5d,
            "share_chg_20d": share_chg_20d,
            "share_chg_60d_pct": share_chg_60d_pct,
            "tail15_pct": tail15_pct,
        })

        if not sp.get("exclude_tier_sum"):
            t = sp["tier"]
            tier_series[t] = amt_yi_s if tier_series[t] is None else tier_series[t].add(amt_yi_s, fill_value=0.0)

    # 汇总三梯队与总宽基量比 + 60日异常 Z-Score + 近5日共振托底检测
    tiers_out = {}
    tot_s = None
    for t_key, t_label in (("big", "300/50蓝筹"), ("mid", "500/1000中小"), ("gem", "双创弹性")):
        s = tier_series.get(t_key)
        if s is None or s.empty:
            tiers_out[t_key] = {"name": t_label, "amount_yi": 0.0, "ma20_yi": 0.0, "vr": 1.0, "zscore": 0.0}
            continue
        s = s.sort_index()
        tot_s = s if tot_s is None else tot_s.add(s, fill_value=0.0)
        cur = float(s.iloc[-1])
        prev = s.iloc[:-1] if len(s) >= 2 else s
        ma5 = float(prev.tail(5).mean()) if len(prev) > 0 else cur
        ma20 = float(prev.tail(20).mean()) if len(prev) > 0 else cur
        mu60 = float(prev.tail(60).mean()) if len(prev) >= 15 else ma20
        sd60 = float(prev.tail(60).std(ddof=1)) if len(prev) >= 15 else 0.0
        tiers_out[t_key] = {
            "name": t_label,
            "amount_yi": _r(cur, 1),
            "ma5_yi": _r(ma5, 1),
            "ma20_yi": _r(ma20, 1),
            "vr": round(cur / ma20, 2) if ma20 > 0.05 else 1.0,
            "zscore": round((cur - mu60) / sd60, 2) if sd60 > 0.05 else 0.0,
        }

    tot_vr = 1.0
    tot_amt = 0.0
    tot_ma20 = 0.0
    tot_z = 0.0
    rescue_active = False
    if tot_s is not None and not tot_s.empty:
        tot_s = tot_s.sort_index()
        tot_amt = float(tot_s.iloc[-1])
        prev_t = tot_s.iloc[:-1] if len(tot_s) >= 2 else tot_s
        tot_ma20 = float(prev_t.tail(20).mean()) if len(prev_t) > 0 else tot_amt
        mu60 = float(prev_t.tail(60).mean()) if len(prev_t) >= 15 else tot_ma20
        sd60 = float(prev_t.tail(60).std(ddof=1)) if len(prev_t) >= 15 else 0.0
        tot_vr = round(tot_amt / tot_ma20, 2) if tot_ma20 > 0.1 else 1.0
        tot_z = round((tot_amt - mu60) / sd60, 2) if sd60 > 0.1 else 0.0

        # 检查近5个交易日是否触发“国家队全宽基共振托底”：HS300<=EMA20 且 (tot_vr>=1.6 OR (big_vr>=2.0 & mid_vr>=1.3))
        if hs_d is not None and not hs_d.empty and len(tot_s) >= 25:
            hs_bias = ((hs_d["close"] / hs_d["ema20"] - 1.0) * 100.0).set_axis(hs_d["date"]).reindex(tot_s.index, method="ffill").fillna(0.0)
            tvr_s = tot_s / tot_s.rolling(20, min_periods=10).mean().shift(1)
            b_s = tier_series["big"].reindex(tot_s.index).fillna(0.0) if tier_series["big"] is not None else tot_s * 0
            m_s = tier_series["mid"].reindex(tot_s.index).fillna(0.0) if tier_series["mid"] is not None else tot_s * 0
            bvr_s = b_s / b_s.rolling(20, min_periods=10).mean().shift(1)
            mvr_s = m_s / m_s.rolling(20, min_periods=10).mean().shift(1)
            raw_res = (hs_bias <= 0.0) & ((tvr_s >= 1.6) | ((bvr_s >= 2.0) & (mvr_s >= 1.3)))
            rescue_active = bool(raw_res.tail(5).any())

    hs_bias_now = float((hs_d["close"].iloc[-1] / hs_d["ema20"].iloc[-1] - 1.0) * 100.0) if (hs_d is not None and not hs_d.empty and hs_d["ema20"].iloc[-1]) else 0.0
    vr_big = tiers_out["big"]["vr"]
    vr_mid = tiers_out["mid"]["vr"]
    blue_only = bool(vr_big >= 1.6 and vr_mid < 1.3)
    high_shrink = bool(hs_bias_now > 0.0 and tot_vr <= 0.70)
    low_shrink = bool(hs_bias_now <= 0.0 and tot_vr <= 0.65)

    # 实证通过核心指标：① 共振数量律 (X/7) ② 510300 脉冲重心律 ③ 510300 份额真量回补度与客观阶段
    resonance_cnt = len(resonance_names)
    if resonance_cnt >= 3:
        resonance_label, resonance_tone = f"{resonance_cnt}/7 多工具共振(进攻)", "pass"
    elif resonance_cnt >= 1:
        resonance_label, resonance_tone = f"{resonance_cnt}/7 局部托底(磨底)", "warn"
    else:
        resonance_label, resonance_tone = "0/7 无异动脉冲", "neutral"

    pulse_centroid = {"status": "none", "label": "近期无连续脉冲", "tone": "neutral", "detail": "近25日未形成两次间隔≥3日的300ETF放量脉冲"}
    df300 = records_to_df(etf_klines.get("sh510300", []))
    if not df300.empty and hs_d is not None and not hs_d.empty and len(df300) >= 30:
        a3 = pd.Series(np.where(df300["amount"].fillna(0) > 100, df300["amount"] / 1e4, df300["volume"] * 100 * df300["close"] / 1e8), index=df300["date"])
        vr3 = a3 / a3.rolling(20, min_periods=10).mean().shift(1)
        hs_map = hs_d.set_index("date")["close"]
        pulses = [(dt, float(hs_map.get(dt, np.nan)), float(vr3.loc[dt])) for dt in vr3.tail(35).index if pd.notna(vr3.loc[dt]) and vr3.loc[dt] >= 1.45 and pd.notna(hs_map.get(dt, np.nan))]
        if len(pulses) >= 2:
            p_last = pulses[-1]
            p_prev = None
            for cand in reversed(pulses[:-1]):
                if 3 <= (p_last[0] - cand[0]).days <= 38:
                    p_prev = cand
                    break
            if p_prev:
                diff_pct = (p_last[1] / p_prev[1] - 1.0) * 100.0
                if diff_pct >= 0.8:
                    pulse_centroid = {"status": "higher", "label": f"重心抬升 (+{diff_pct:.1f}%)", "tone": "pass", "detail": f"{p_prev[0].strftime('%m-%d')}({p_prev[1]:.0f}) → {p_last[0].strftime('%m-%d')}({p_last[1]:.0f})，实证20日胜率72.7%"}
                else:
                    pulse_centroid = {"status": "flat", "label": f"原地/下探托底 ({diff_pct:+.1f}%)", "tone": "warn", "detail": f"{p_prev[0].strftime('%m-%d')}({p_prev[1]:.0f}) → {p_last[0].strftime('%m-%d')}({p_last[1]:.0f})，属只托不举磨底特征"}

    sh300_series = [(d, sse_shares[d]["510300"]) for d in sse_dates if "510300" in sse_shares.get(d, {})]
    sh300_now = sh300_series[-1][1] if sh300_series else None
    sh300_date = sh300_series[-1][0] if sh300_series else ""
    sh300_chg20 = round(sh300_series[-1][1] - sh300_series[-21][1], 2) if len(sh300_series) >= 21 else None
    sh300_chg60 = round(sh300_series[-1][1] - sh300_series[-60][1], 2) if len(sh300_series) >= 60 else None
    sh300_chg60_pct = round((sh300_series[-1][1] / sh300_series[-60][1] - 1.0) * 100.0, 1) if (len(sh300_series) >= 60 and sh300_series[-60][1] > 0) else None
    sh300_peak = max((v for _, v in sh300_series), default=sh300_now) if sh300_series else None
    sh300_trough = min((v for _, v in sh300_series), default=sh300_now) if sh300_series else None
    ref_high_anchor = max(888.3, sh300_peak or 888.3)
    sh300_recover_pct = round(sh300_now / ref_high_anchor * 100.0, 1) if sh300_now else None

    if resonance_cnt >= 3 or pulse_centroid["status"] == "higher":
        build_stage, build_stage_tone = "多工具共振转强(右侧确认)", "pass"
        build_stage_note = f"触发「{resonance_label}」/「{pulse_centroid['label']}」，经556日回测属有效右侧进攻信号（胜率61%~73%）。"
    elif sh300_chg20 is not None and sh300_chg20 >= 25.0 and hs_bias_now <= 0.5:
        build_stage, build_stage_tone = "份额大回补·只托不举磨底期", "info"
        build_stage_note = f"510300近20日份额净增 +{sh300_chg20:.1f}亿份（60日{sh300_chg60_pct:+.1f}%），属低位吃货阶段；实证单日巨额申购后5日仍易磨底，忌追短线暴涨、宜按20–40日中线视角分批布局。"
    elif (sh300_chg20 is not None and sh300_chg20 <= -25.0) or high_shrink:
        build_stage, build_stage_tone = "份额流出 / 高位缩量警示", "warn"
        build_stage_note = "宽基份额净赎回或高位量能萎缩，建议盈利仓位收紧移动止盈、防阶段回撤。"
    else:
        build_stage, build_stage_tone = "常规存量博弈期", "neutral"
        build_stage_note = "宽基份额与共振数量均处常态区间，按31个行业各自技术买点与五步体检执行。"

    # 2. 两融活跃度分析（严格使用已披露的最新日，即盘中为 T-1）
    rz_latest = rzrq_list[-1] if rzrq_list else None
    rz_chg_5d = round(rzrq_list[-1]["rzrqye_yi"] - rzrq_list[-6]["rzrqye_yi"], 1) if len(rzrq_list) >= 6 else None
    rz_chg_20d = round(rzrq_list[-1]["rzrqye_yi"] - rzrq_list[-21]["rzrqye_yi"], 1) if len(rzrq_list) >= 21 else None
    rz_buy_now = rz_latest.get("rzmre_yi") if rz_latest else None
    rz_net_now = rz_latest.get("rzjme_yi") if rz_latest else None
    rz_buy_hist = [x.get("rzmre_yi") for x in rzrq_list[:-1] if x.get("rzmre_yi") and x.get("rzmre_yi") > 0]
    rz_buy_ma20 = round(float(np.mean(rz_buy_hist[-20:])), 1) if len(rz_buy_hist) >= 5 else None
    rz_buy_vr20 = round(rz_buy_now / rz_buy_ma20, 2) if (rz_buy_now and rz_buy_ma20 and rz_buy_ma20 > 0) else None
    # 近5日是否出现融资买入冰点(<=0.65x) 或 近3日激增(>=1.40x)
    rz_freeze = False
    rz_surge = False
    if len(rzrq_list) >= 22:
        buys = np.array([float(x.get("rzmre_yi") or 0.0) for x in rzrq_list], dtype=float)
        for k in range(max(20, len(buys) - 5), len(buys)):
            m20 = float(np.mean(buys[k - 20 : k]))
            if m20 > 0:
                if buys[k] / m20 <= 0.65:
                    rz_freeze = True
                if k >= len(buys) - 3 and buys[k] / m20 >= 1.40:
                    rz_surge = True
    rz_outflow = bool(rz_chg_5d is not None and rz_chg_5d <= -300.0)

    if rz_freeze:
        rz_state, rz_tone = "融资买入冰点(底部出清)", "pass"
    elif rz_outflow:
        rz_state, rz_tone = "杠杆资金5日大流出", "fail"
    elif rz_surge:
        rz_state, rz_tone = "融资买入激增(短期进攻)", "info"
    else:
        rz_state, rz_tone = "两融常态平稳", "neutral"

    # 3. 综合国家队宽基与两融状态判定
    if rescue_active:
        sig_code, sig_label, sig_tone = "rescue_resonance", "全宽基共振托底", "pass"
        sig_note = "近5日国家队大盘+中小盘宽基同步放量承接（回测20日胜率72.7%），已激活「超跌出清观察」行业轻仓左侧试错权限（10–30交易日修复窗）。"
    elif blue_only:
        sig_code, sig_label, sig_tone = "blue_only", "蓝筹单边护盘(防抽血)", "warn"
        sig_note = f"300/50蓝筹宽基放量({vr_big:.2f}x)但500/1000缩量({vr_mid:.2f}x)，属护指数抽血中小创结构；短期(5–10日)宜偏红利/金融防御，忌盲抄小盘。"
    elif high_shrink:
        sig_code, sig_label, sig_tone = "high_shrink", "宽基高位缩量警示", "warn"
        sig_note = f"指数在EMA20上方但10大宽基总成交萎缩至 {tot_vr:.2f}x（回测20日胜率降至39%），建议已有盈利仓位收紧移动止盈、忌追高。"
    elif low_shrink:
        sig_code, sig_label, sig_tone = "low_shrink", "低位地量观察", "info"
        sig_note = f"低位宽基成交萎缩至 {tot_vr:.2f}x 抛压衰减，短期(5–10日)易出技术反抽，宜配合超跌信号快进快出。"
    else:
        sig_code, sig_label, sig_tone = "normal", "主力资金常态平稳", "neutral"
        sig_note = f"10大核心宽基合计成交 {tot_amt:.0f}亿（较20日均额 {tot_vr:.2f}x），两融状态：{rz_state}。"

    return {
        "signal_code": sig_code,
        "signal_label": sig_label,
        "signal_tone": sig_tone,
        "signal_note": sig_note,
        "rescue_active": rescue_active,
        "blue_only": blue_only,
        "high_shrink": high_shrink,
        "total_amount_yi": _r(tot_amt, 1),
        "total_ma20_yi": _r(tot_ma20, 1),
        "total_vr": tot_vr,
        "total_zscore": tot_z,
        "tiers": tiers_out,
        "etfs": etf_items,
        "resonance": {
            "count": resonance_cnt,
            "total_tools": 7,
            "names": resonance_names,
            "label": resonance_label,
            "tone": resonance_tone,
        },
        "pulse_centroid": pulse_centroid,
        "share_summary": {
            "date": sh300_date,
            "sh510300_yi": sh300_now,
            "chg_20d_yi": sh300_chg20,
            "chg_60d_yi": sh300_chg60,
            "chg_60d_pct": sh300_chg60_pct,
            "trough_yi": sh300_trough,
            "recover_pct": sh300_recover_pct,
            "build_stage": build_stage,
            "build_stage_tone": build_stage_tone,
            "build_stage_note": build_stage_note,
        },
        "margin": {
            "date": rz_latest["date"] if rz_latest else "",
            "rzrq_yi": rz_latest["rzrqye_yi"] if rz_latest else None,
            "chg_5d_yi": rz_chg_5d,
            "chg_20d_yi": rz_chg_20d,
            "rz_buy_yi": rz_buy_now,
            "rz_buy_ma20_yi": rz_buy_ma20,
            "rz_buy_vr20": rz_buy_vr20,
            "rz_net_yi": rz_net_now,
            "state": rz_state,
            "tone": rz_tone,
            "rz_freeze": rz_freeze,
            "rz_surge": rz_surge,
            "rz_outflow": rz_outflow,
        },
    }


def build_capital_flow_history(raw, bench_dfs, cap_flow, max_days=120):
    """为独立页面「资金风向 (capital.html)」打包近120个交易日宽基三梯队+两融多周期历史序列与异动事件时间轴"""
    specs = raw.get("broad_etf_specs", [])
    etf_klines = raw.get("etf_klines", {})
    quotes = raw.get("quotes", {})
    rzrq_list = raw.get("macro", {}).get("rzrq", [])
    hs_d = bench_dfs.get("sh000300", {}).get("d")
    zz_d = bench_dfs.get("sh000985", {}).get("d")

    tier_series = {"big": None, "mid": None, "gem": None}
    for sp in specs:
        if sp.get("exclude_tier_sum"):
            continue
        sym = sp["symbol"]
        df = records_to_df(etf_klines.get(sym, []))
        if df.empty:
            continue
        amt_wan = df["amount"].fillna(0.0) if "amount" in df.columns else pd.Series(0.0, index=df.index)
        est_yi = (df["volume"].fillna(0.0) * 100.0 * df["close"].fillna(0.0)) / 1e8
        s = pd.Series(np.where(amt_wan > 100.0, amt_wan / 10000.0, est_yi), index=df["date"], dtype=float)
        q = quotes.get(sym)
        if q and q.get("amount_wan") and q["amount_wan"] > 0:
            s.iloc[-1] = float(q["amount_wan"]) / 10000.0
        t = sp["tier"]
        tier_series[t] = s if tier_series[t] is None else tier_series[t].add(s, fill_value=0.0)

    broad_hist = []
    events = []
    if tier_series["big"] is not None:
        idx = tier_series["big"].sort_index().index
        df_b = pd.DataFrame(index=idx)
        for k in ("big", "mid", "gem"):
            df_b[k] = tier_series[k].reindex(idx).fillna(0.0) if tier_series[k] is not None else 0.0
        df_b["tot"] = df_b["big"] + df_b["mid"] + df_b["gem"]
        for k in ("big", "mid", "gem", "tot"):
            ma20 = df_b[k].rolling(20, min_periods=5).mean().shift(1)
            df_b[f"{k}_vr"] = (df_b[k] / ma20.replace(0, np.nan)).fillna(1.0)
        mu60 = df_b["tot"].rolling(60, min_periods=15).mean().shift(1)
        sd60 = df_b["tot"].rolling(60, min_periods=15).std(ddof=1).shift(1)
        df_b["tot_z"] = ((df_b["tot"] - mu60) / sd60.replace(0, np.nan)).fillna(0.0)
        if hs_d is not None and not hs_d.empty:
            hs_c = hs_d.set_index("date")["close"].reindex(idx, method="ffill")
            hs_e20 = hs_d.set_index("date")["ema20"].reindex(idx, method="ffill")
            df_b["hs300"] = hs_c
            df_b["hs_bias"] = (hs_c / hs_e20 - 1.0) * 100.0
            df_b["hs_f5"] = (hs_c.shift(-5) / hs_c - 1.0) * 100.0
        else:
            df_b["hs300"] = np.nan
            df_b["hs_bias"] = 0.0
            df_b["hs_f5"] = np.nan

        sub = df_b.tail(max_days)
        for dt, r in sub.iterrows():
            ds = dt.strftime("%Y-%m-%d")
            bvr, mvr, gvr, tvr = float(r["big_vr"]), float(r["mid_vr"]), float(r["gem_vr"]), float(r["tot_vr"])
            bias = float(r["hs_bias"]) if pd.notna(r["hs_bias"]) else 0.0
            ev_tag = ""
            if bias <= 0.0 and (tvr >= 1.6 or (bvr >= 2.0 and mvr >= 1.3)):
                ev_tag = "全宽基共振托底"
            elif bvr >= 1.6 and mvr < 1.3:
                ev_tag = "蓝筹单边护盘"
            elif bias > 0.0 and tvr <= 0.70:
                ev_tag = "高位缩量警示"
            broad_hist.append({
                "d": ds,
                "big": _r(r["big"], 1),
                "mid": _r(r["mid"], 1),
                "gem": _r(r["gem"], 1),
                "tot": _r(r["tot"], 1),
                "big_vr": _r(bvr, 2),
                "mid_vr": _r(mvr, 2),
                "gem_vr": _r(gvr, 2),
                "tot_vr": _r(tvr, 2),
                "spread": _r(bvr - mvr, 2),
                "z": _r(r["tot_z"], 2),
                "hs300": _r(r["hs300"], 2),
                "tag": ev_tag,
            })
            if ev_tag:
                tone = "pass" if ev_tag == "全宽基共振托底" else "warn"
                events.append({
                    "date": ds,
                    "type": "broad",
                    "label": ev_tag,
                    "tone": tone,
                    "detail": f"300/50({bvr:.2f}x) · 500/1000({mvr:.2f}x) · 合计 {r['tot']:.0f}亿({tvr:.2f}x)",
                    "after_5d_pct": _r(r["hs_f5"], 2),
                })

    margin_hist = []
    if rzrq_list:
        df_m = pd.DataFrame(rzrq_list)
        df_m["dt"] = pd.to_datetime(df_m["date"])
        df_m = df_m.drop_duplicates("date").sort_values("dt").set_index("dt")
        buy_ma20 = df_m["rzmre_yi"].rolling(20, min_periods=5).mean().shift(1)
        df_m["buy_vr"] = (df_m["rzmre_yi"] / buy_ma20.replace(0, np.nan)).fillna(1.0)
        df_m["chg_5d"] = df_m["rzrqye_yi"] - df_m["rzrqye_yi"].shift(5)
        if zz_d is not None and not zz_d.empty:
            zz_c = zz_d.set_index("date")["close"].reindex(df_m.index, method="ffill")
            df_m["zzqz"] = zz_c
            df_m["zz_f5"] = (zz_c.shift(-5) / zz_c - 1.0) * 100.0
        else:
            df_m["zzqz"] = np.nan
            df_m["zz_f5"] = np.nan

        for dt, r in df_m.tail(max_days).iterrows():
            ds = str(r["date"])
            bvr = float(r["buy_vr"]) if pd.notna(r["buy_vr"]) else 1.0
            c5 = float(r["chg_5d"]) if pd.notna(r["chg_5d"]) else 0.0
            margin_hist.append({
                "d": ds,
                "rzrq": _r(r["rzrqye_yi"], 1),
                "buy": _r(r["rzmre_yi"], 1),
                "net": _r(r["rzjme_yi"], 1),
                "buy_vr": _r(bvr, 2),
                "chg_5d": _r(c5, 1),
                "zzqz": _r(r["zzqz"], 2),
            })
            if bvr <= 0.65:
                events.append({"date": ds, "type": "margin", "label": "融资买入冰点", "tone": "pass", "detail": f"融资买入 {r['rzmre_yi']:.0f}亿({bvr:.2f}x≤0.65x)，杠杆情绪出清", "after_5d_pct": _r(r["zz_f5"], 2)})
            elif bvr >= 1.40:
                events.append({"date": ds, "type": "margin", "label": "融资买入激增", "tone": "info", "detail": f"融资买入 {r['rzmre_yi']:.0f}亿({bvr:.2f}x≥1.40x)，短线风险偏好激活", "after_5d_pct": _r(r["zz_f5"], 2)})
            elif c5 <= -300.0:
                events.append({"date": ds, "type": "margin", "label": "两融5日大流出", "tone": "fail", "detail": f"近5日两融余额净流出 {c5:.0f}亿，杠杆收缩", "after_5d_pct": _r(r["zz_f5"], 2)})

    # 上交所官方每日场内份额真量历史曲线（亿份，近 max_days 个交易日）
    sse_shares = raw.get("sse_shares", {})
    share_hist = []
    if sse_shares:
        s_dates = sorted(sse_shares.keys())[-max_days:]
        hs_by_dt = hs_d.set_index(hs_d["date"].dt.strftime("%Y-%m-%d"))["close"].to_dict() if (hs_d is not None and not hs_d.empty) else {}
        hs_f5_by_dt = {}
        if hs_d is not None and not hs_d.empty:
            hs_s = hs_d.set_index(hs_d["date"].dt.strftime("%Y-%m-%d"))["close"]
            hs_f5_by_dt = ((hs_s.shift(-5) / hs_s - 1.0) * 100.0).to_dict()
        prev_300 = None
        prev_5 = None
        for ds in s_dates:
            row_s = sse_shares[ds]
            v300, v50, v500, v1000, v588, va500 = row_s.get("510300"), row_s.get("510050"), row_s.get("510500"), row_s.get("512100"), row_s.get("588000"), row_s.get("512050")
            core5 = sum(x for x in (v300, v50, v500, v1000, v588) if x is not None)
            d300 = round(v300 - prev_300, 2) if (v300 is not None and prev_300 is not None) else 0.0
            d5 = round(core5 - prev_5, 2) if (prev_5 is not None) else 0.0
            prev_300 = v300 if v300 is not None else prev_300
            prev_5 = core5
            share_hist.append({
                "d": ds, "s300": v300, "s50": v50, "s500": v500, "s1000": v1000, "s588": v588, "sa500": va500,
                "core5": round(core5, 1), "d300": d300, "d_core5": d5, "hs300": _r(hs_by_dt.get(ds), 2),
            })
            if d300 >= 15.0:
                events.append({"date": ds, "type": "share", "label": "300ETF份额巨增", "tone": "pass", "detail": f"510300单日净申购 +{d300:.1f}亿份（总份额 {v300:.1f}亿份），真金白银建仓", "after_5d_pct": _r(hs_f5_by_dt.get(ds), 2)})
            elif d300 <= -15.0:
                events.append({"date": ds, "type": "share", "label": "300ETF份额净赎", "tone": "warn", "detail": f"510300单日净赎回 {d300:.1f}亿份（总份额 {v300:.1f}亿份），警惕大资金派发", "after_5d_pct": _r(hs_f5_by_dt.get(ds), 2)})

    # 按日期倒序保留近 60 天内去重后的核心异动时间轴（最多 20 条）
    events.sort(key=lambda x: x["date"], reverse=True)
    dedup_events = []
    seen_ev = set()
    for ev in events:
        k = (ev["date"], ev["label"])
        if k not in seen_ev:
            seen_ev.add(k)
            dedup_events.append(ev)
        if len(dedup_events) >= 24:
            break

    return {
        "summary": cap_flow,
        "broad_history": broad_hist,
        "share_history": share_hist,
        "margin_history": margin_hist,
        "events": dedup_events,
    }


def analyze_market_environment(raw, bench_dfs, sw_dfs, params):
    """Step 1: 连续平滑大盘温度分（5~95分）+ 宏观流动性 + 全市场真实广度"""
    quotes = raw["quotes"]
    constituents = raw["constituents"]
    macro = raw["macro"]
    risk_cfg = params.get("risk_defaults", {})

    sh_state = _summarize_index_state(
        bench_dfs["sh000001"]["d"], bench_dfs["sh000001"]["w"], "上证指数", "000001", quotes.get("sh000001")
    )
    sz_state = _summarize_index_state(
        bench_dfs["sz399001"]["d"], bench_dfs["sz399001"]["w"], "深证成指", "399001", quotes.get("sz399001")
    )
    cyb_state = _summarize_index_state(
        bench_dfs["sz399006"]["d"], bench_dfs["sz399006"]["w"], "创业板指", "399006", quotes.get("sz399006")
    )
    kc50_state = _summarize_index_state(
        bench_dfs["sh000688"]["d"], bench_dfs["sh000688"]["w"], "科创50", "000688", quotes.get("sh000688")
    )
    zzqz_state = _summarize_index_state(
        bench_dfs["sh000985"]["d"], bench_dfs["sh000985"]["w"], "中证全指", "000985", quotes.get("sh000985")
    )
    hs300_state = _summarize_index_state(
        bench_dfs["sh000300"]["d"], bench_dfs["sh000300"]["w"], "沪深300", "000300", quotes.get("sh000300")
    )

    # 全市场成分股广度（去重、剔除停牌和ST统计真实广度）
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
    rzrq_chg_5d = round(rzrq_list[-1]["rzrqye_yi"] - rzrq_list[-6]["rzrqye_yi"], 1) if len(rzrq_list) >= 6 else None
    bond_list = macro.get("bond10y", [])
    bond_latest = bond_list[-1] if bond_list else None

    # 连续平滑大盘温度分（5~95分，区分温和调整与恐慌踩踏）
    # 1) 趋势分(0~45): 基于沪深300 & 中证全指周/日相对EMA20的连续偏离 + 多空位置
    avg_w_bias = ((hs300_state.get("w_bias20") or 0.0) + (zzqz_state.get("w_bias20") or 0.0)) / 2.0
    avg_d_bias = ((hs300_state.get("d_bias20") or 0.0) + (zzqz_state.get("d_bias20") or 0.0)) / 2.0
    trend_part = 22.5 + _clamp(avg_w_bias * 2.2, -13.0, 13.0) + _clamp(avg_d_bias * 2.0, -9.5, 9.5)

    # 2) 情绪与广度分(0~25): 基于全市场剔除ST后的上涨占比 + 涨跌停差
    breadth_part = _clamp((up_ratio / 100.0) * 20.0 + _clamp((limit_up - limit_down) / 25.0, -5.0, 5.0), 0.0, 25.0)

    # 3) 流动性分(0~15): 成交额相对20日均额(0.6x~1.4x) + 两融5日变化
    liq_part = _clamp((amt_vs_ma20 - 0.55) / 0.85 * 13.0, 0.0, 13.0)
    if rzrq_chg_5d is not None:
        liq_part += _clamp(rzrq_chg_5d / 250.0, -2.0, 2.0)
    liq_part = _clamp(liq_part, 0.0, 15.0)

    # 4) 恐慌保护分(0~15): 大跌(≤-5%)占比越低分越高，防止把普通阴跌和股灾混为一谈
    panic_part = _clamp(15.0 - big_down_ratio * 2.2 - max(0, limit_down - 15) * 0.2, 0.0, 15.0)

    score = int(round(_clamp(trend_part + breadth_part + liq_part + panic_part, 5.0, 95.0)))

    liquidity_alerts = []
    if amt_vs_ma20 <= 0.80:
        liquidity_alerts.append(f"两市成交额较20日均额萎缩({amt_vs_ma20:.2f}x)，流动性偏紧")
    if limit_down >= 30 or big_down_ratio >= 5.0:
        liquidity_alerts.append(f"市场局部恐慌（大跌≥5%达{big_down}家、跌停约{limit_down}家），防范系统性情绪击穿技术支撑")
    if rzrq_chg_5d is not None and rzrq_chg_5d < -300:
        liquidity_alerts.append(f"近5日两融余额净流出 {abs(rzrq_chg_5d):.0f} 亿元，杠杆资金收缩")

    # v4.1 国家队10大核心宽基ETF量能 + 两融活跃度分析
    cap_flow = analyze_national_team_and_margin(raw, bench_dfs)
    if cap_flow["blue_only"]:
        liquidity_alerts.append(cap_flow["signal_note"])
    elif cap_flow["high_shrink"]:
        liquidity_alerts.append(cap_flow["signal_note"])

    # 结合趋势定性与平滑温度分确定操作环境
    both_w_bear = (not hs300_state.get("w_bull")) and (not zzqz_state.get("w_bull"))
    both_d_bear = (not hs300_state.get("d_bull")) and (not zzqz_state.get("d_bull"))
    if score >= 62 and not both_w_bear and not (limit_down >= 45):
        regime = "顺风区"
        pos_factor = risk_cfg.get("tailwind_position_factor", 1.0)
        advice = "大盘周日线整体偏多且流动性充沛，适合按行业轮动与右侧回踩/突破信号执行正常仓位。"
    elif score >= 44 and not (both_w_bear and both_d_bear):
        regime = "震荡中性区"
        pos_factor = risk_cfg.get("neutral_position_factor", 0.8)
        advice = "指数处于震荡或周日分歧阶段，宜聚焦相对中证全指 RRG 领先/改善象限强势行业，重回踩低吸、忌盲目追高。"
    else:
        regime = "逆风预警区"
        pos_factor = risk_cfg.get("headwind_position_factor", 0.5)
        advice = "大盘双周期偏空或流动性承压，右侧突破假信号概率显著上升，建议单行业仓位折半、严守止损，优先关注低估值/低拥挤防守或超跌机会。"

    # v4.1 回测验证大胜的两融仓位微调（严格采用 T-1 已披露两融：压回撤、提 Calmar）
    mg = cap_flow.get("margin", {})
    if regime == "逆风预警区" and mg.get("rz_freeze"):
        pos_factor = max(pos_factor, 0.75)
        advice += "（触发两融买入冰点出清，逆风仓位上限适度放宽至75%）"
    elif regime != "顺风区" and mg.get("rz_outflow"):
        pos_factor = min(pos_factor, 0.45)
        advice += "（两融5日净流出超300亿，非顺风仓位上限收紧至45%）"

    return {
        "regime": regime,
        "temperature_score": score,
        "score_breakdown": {
            "trend": round(trend_part, 1),
            "breadth": round(breadth_part, 1),
            "liquidity": round(liq_part, 1),
            "panic_safety": round(panic_part, 1),
        },
        "position_factor": pos_factor,
        "advice": advice,
        "indices": [sh_state, sz_state, cyb_state, kc50_state, zzqz_state, hs300_state],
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
        "capital_flow": cap_flow,
    }


def analyze_sector_breadth_and_fundamentals(ind, raw, bond10y_pct, params):
    """汇总单行业：1) 剔除ST后的内部宽度 + 交易拥挤度(5年分位)；2) 按行业专属估值锚的排雷护盾"""
    code = ind["code"]
    val_anchor = ind.get("val_anchor", "PE")
    dividend_focus = bool(ind.get("dividend_focus", False))

    stocks = raw["constituents"].get(code, [])
    quotes = raw["quotes"]
    val_hist = raw["sw_valuations"].get(code, [])
    forecast_by_code = raw["forecast"].get("by_code", {})
    pledge_by_code = raw["pledge"].get("by_code", {})
    th = params.get("fundamental_thresholds", {})

    # 1. 估值与近5年历史分位 + 交易拥挤度(成交额占全市场比例的5年分位)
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
    crowding_pctile = _pctile_rank([x.get("amount_share_pct") for x in val_hist], amt_share_now)
    div_bond_spread = round(dp_now - bond10y_pct, 2) if (dp_now is not None and bond10y_pct is not None) else None

    # 2. 成分股当日宽度快照（剔除ST） + 基本面暴雷聚合
    total_const = len(stocks)
    st_cnt = valid_cnt = up_cnt = down_cnt = big_up = big_down = limit_up = loss_cnt = pe_valid_cnt = 0
    fc_total = fc_pos = fc_neg = high_pledge_cnt = 0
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

        fc = forecast_by_code.get(sc)
        if fc:
            fc_total += 1
            pt = fc.get("predict_type", "")
            if any(k in pt for k in POS_PREDICT_KEYWORDS):
                fc_pos += 1
            elif any(k in pt for k in NEG_PREDICT_KEYWORDS):
                fc_neg += 1

        if sc in pledge_by_code:
            high_pledge_cnt += 1

        if not q or q["price"] <= 0:
            continue
        amt_yi = (q["amount_wan"] or 0.0) / 10000.0
        sector_amt_yi += amt_yi

        if q.get("pe") is not None and q["pe"] != 0:
            pe_valid_cnt += 1
            if q["pe"] < 0:
                loss_cnt += 1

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

    liquid_rows = [r for r in stock_rows if (r["amount_yi"] or 0) >= 0.3]
    top_gainers = sorted(liquid_rows or stock_rows, key=lambda x: (x["pct_chg"] or -99, x["amount_yi"] or 0), reverse=True)[:5]

    # 3. 按行业专属主估值锚排雷（彻底避免把周期底部高PE误判成高估值雷区！）
    flags = []
    risk_hits = 0
    safety_hits = 0

    primary_val_pctile = pb_pctile if val_anchor == "PB" else pe_pctile
    primary_val_now = pb_now if val_anchor == "PB" else pe_now
    anchor_high_th = th.get("pb_high_pct", 85.0) if val_anchor == "PB" else th.get("pe_high_pct", 85.0)
    anchor_low_th = th.get("pb_low_pct", 25.0) if val_anchor == "PB" else th.get("pe_low_pct", 25.0)

    if primary_val_pctile is not None:
        if primary_val_pctile >= anchor_high_th:
            flags.append({"type": "warn", "text": f"主锚{val_anchor}处于高位(5年分位 {primary_val_pctile:.0f}%)，防范杀估值"})
            risk_hits += 1
        elif primary_val_pctile <= anchor_low_th:
            flags.append({"type": "safe", "text": f"主锚{val_anchor}低估值安全垫(5年分位 {primary_val_pctile:.0f}%)"})
            safety_hits += 1
    if val_anchor == "PB" and pe_pctile is not None and pe_pctile >= 85.0 and (pb_pctile is None or pb_pctile < 60.0):
        flags.append({"type": "safe", "text": f"周期/金融口径说明：PE偏高({pe_pctile:.0f}%)但PB仅{pb_pctile:.0f}%分位，按PB评估未过热"})

    if dividend_focus and div_bond_spread is not None:
        if div_bond_spread >= 2.0:
            flags.append({"type": "safe", "text": f"红利高息保护(股息率 {dp_now:.2f}%，较10Y国债利差 +{div_bond_spread:.2f}%)"})
            safety_hits += 1
        elif div_bond_spread <= 0.5:
            flags.append({"type": "warn", "text": f"股息率较10Y国债利差收窄至 +{div_bond_spread:.2f}%，红利性价比下降"})
    elif dp_now is not None and dp_now >= 3.5:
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

    if crowding_pctile is None:
        crowding_label = "中性"
    elif crowding_pctile >= 90.0:
        crowding_label = "过热拥挤"
    elif crowding_pctile >= 75.0:
        crowding_label = "偏热"
    elif crowding_pctile <= 15.0:
        crowding_label = "冷门出清"
    else:
        crowding_label = "常态"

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
        "crowding_pctile_5y": crowding_pctile,
        "crowding_label": crowding_label,
        "turnover_pct": _r(turnover_now, 2),
        "top_gainers": top_gainers,
    }

    fundamentals = {
        "status": fund_status,
        "label": fund_label,
        "val_anchor": val_anchor,
        "dividend_focus": dividend_focus,
        "primary_val": _r(primary_val_now, 2),
        "primary_val_pctile": primary_val_pctile,
        "val_date": latest_val.get("date", ""),
        "pe": _r(pe_now, 2),
        "pe_pctile_5y": pe_pctile,
        "pb": _r(pb_now, 2),
        "pb_pctile_5y": pb_pctile,
        "dividend_yield_pct": _r(dp_now, 2),
        "div_bond_spread_pct": div_bond_spread,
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


def _pack_kline(frame, max_rows, price_digits=2):
    if frame is None or frame.empty:
        return []
    sub = frame.tail(max_rows)
    return [
        {
            "d": row["date"].strftime("%Y-%m-%d"),
            "o": _r(row["open"], price_digits),
            "h": _r(row["high"], price_digits),
            "l": _r(row["low"], price_digits),
            "c": _r(row["close"], price_digits),
            "v": _r(row["amount"] if pd.notna(row.get("amount")) and row.get("amount", 0) > 0 else row["volume"], 2),
            "p": _r(row["pct_chg"], 2),
            "m5": _r(row.get("ma5"), price_digits),
            "m10": _r(row.get("ma10"), price_digits),
            "m20": _r(row.get("ma20"), price_digits),
            "m60": _r(row.get("ma60"), price_digits),
            "e20": _r(row["ema20"], price_digits),
            "e60": _r(row["ema60"], price_digits),
            "bu": _r(row["boll_up"], price_digits),
            "bl": _r(row["boll_low"], price_digits),
            "dif": _r(row["dif"], price_digits + 1),
            "dea": _r(row["dea"], price_digits + 1),
            "hist": _r(row["macd_hist"], price_digits + 1),
            "rsi": _r(row["rsi"], 1),
            "k": _r(row["k"], 1),
            "dv": _r(row["d"], 1),
            "j": _r(row["j"], 1),
            "obv": _r(row["obv"], 1),
        }
        for _, row in sub.iterrows()
    ]


def pack_index_detail(sym, idx_state, df_d, df_w):
    """打包6大宽基指数的完整交互行情与技术指标详情（供分时/日K/周K/均线/成交量/MACD/KDJ/RSI查看）"""
    if df_d is None or df_d.empty:
        return {"symbol": sym, "summary": idx_state, "daily_kline": [], "weekly_kline": []}
    last = df_d.iloc[-1]
    c = float(last["close"])
    atr = float(last["atr"]) if pd.notna(last["atr"]) else c * 0.015
    support = _r(min(float(last["ema20"]), float(last["low20_prev"])) if pd.notna(last["low20_prev"]) else float(last["ema20"]), 2)
    resist = _r(float(last["high60_prev"]) if pd.notna(last["high60_prev"]) and float(last["high60_prev"]) > c else c + 2.5 * atr, 2)
    return {
        "symbol": sym,
        "code": idx_state.get("code", sym[2:]),
        "name": idx_state.get("name", sym),
        "summary": idx_state,
        "indicators": {
            "ma5": _r(last.get("ma5"), 2),
            "ma10": _r(last.get("ma10"), 2),
            "ma20": _r(last.get("ma20"), 2),
            "ma60": _r(last.get("ma60"), 2),
            "ema20": _r(last["ema20"], 2),
            "ema60": _r(last["ema60"], 2),
            "dif": _r(last["dif"], 2),
            "dea": _r(last["dea"], 2),
            "macd_hist": _r(last["macd_hist"], 2),
            "rsi": _r(last["rsi"], 1),
            "k": _r(last["k"], 1),
            "d": _r(last["d"], 1),
            "j": _r(last["j"], 1),
            "adx": _r(last["adx"], 1),
            "atr": _r(atr, 2),
            "atr_pct": _r(last.get("atr_pct"), 2),
            "vol_ratio": _r(last.get("vol_ratio"), 2),
            "support": support,
            "resistance": resist,
        },
        "daily_kline": _pack_kline(df_d, 650, price_digits=2),
        "weekly_kline": _pack_kline(df_w, 200, price_digits=2),
    }


def analyze_etfs_for_sector(code, sector_df_d, raw, params):
    """按日期严格对齐计算代表性ETF近20日跟踪偏离度、60日相关系数、流动性评级，并返回主力ETF日线"""
    cfg = raw["etf_mapping"].get(code, {"has_pure_etf": False, "note": "", "etfs": []})
    etf_klines = raw["etf_klines"]
    quotes = raw["quotes"]
    low_liq_wan = params.get("risk_defaults", {}).get("etf_low_liquidity_wan", 5000.0)
    atr_mult = params.get("risk_defaults", {}).get("atr_stop_multiplier", 1.5)

    sec_dates = sector_df_d[["date", "close"]].rename(columns={"close": "s_close"}) if not sector_df_d.empty else pd.DataFrame()

    items = []
    any_low_liq = False
    primary_etf_kline = []

    for idx, e in enumerate(cfg.get("etfs", [])):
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

        if idx == 0:
            primary_etf_kline = _pack_kline(df_d, 620, price_digits=3)

        last = df_d.iloc[-1]
        last_w = df_w.iloc[-1] if not df_w.empty else last
        price = q["price"] if (q and q["price"] > 0) else float(last["close"])
        pct = q["pct_chg"] if (q and q.get("pct_chg") is not None) else float(last["pct_chg"])
        today_amt_wan = q["amount_wan"] if (q and q.get("amount_wan") and q["amount_wan"] > 0) else float(last.get("amount", 0.0) or 0.0)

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

        # P0 核心修复：按相同交易日 inner merge 对齐计算 20 日跟踪偏离度 + 60 日收益率相关系数
        etf_ret20 = None
        tracking_diff = None
        corr_60d = None
        if not sec_dates.empty:
            m = pd.merge(
                sec_dates,
                df_d[["date", "close"]].rename(columns={"close": "e_close"}),
                on="date",
                how="inner",
            ).sort_values("date")
            if len(m) >= 21:
                s20 = float((m["s_close"].iloc[-1] / m["s_close"].iloc[-21] - 1.0) * 100.0)
                e20 = float((m["e_close"].iloc[-1] / m["e_close"].iloc[-21] - 1.0) * 100.0)
                etf_ret20 = round(e20, 2)
                tracking_diff = round(e20 - s20, 2)
            if len(m) >= 25:
                sub_m = m.tail(61)
                sr = sub_m["s_close"].pct_change().dropna()
                er = sub_m["e_close"].pct_change().dropna()
                if len(sr) >= 20 and sr.std() > 0 and er.std() > 0:
                    corr_60d = round(float(sr.corr(er)), 2)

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
            "ret_20d": etf_ret20,
            "tracking_diff_20d": tracking_diff,
            "corr_60d": corr_60d,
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
        "primary_kline": primary_etf_kline,
    }


def _quick_tech_score_at(df_d, df_w, idx, rps20_val=50.0):
    """用于在 5 个交易日前评估边际变化 (score_delta_5d) 的纯技术面快算分"""
    if idx < 60 or idx >= len(df_d):
        return 50
    row = df_d.iloc[idx]
    prev = df_d.iloc[idx - 1]
    c = float(row["close"])
    dt = row["date"]
    w_sub = df_w[df_w["date"] <= dt] if not df_w.empty else df_d.iloc[: idx + 1]
    w_bull = bool(w_sub.iloc[-1]["close"] > w_sub.iloc[-1]["ema20"]) if not w_sub.empty else True
    d_bull = bool(row["ema20"] > row["ema60"] and c > row["ema20"])
    t = 45 + (20 if w_bull else -20) + (12 if d_bull else -10) + (10 if row["supertrend_dir"] == 1 else -10)
    m = 40 + (14 if row["dif"] > 0 else -10) + (10 if row["dif"] > row["dea"] else -6) + (rps20_val - 50) * 0.45
    v = 50 + (12 if row["obv"] > row["obv_ma20"] else -10) + (8 if row["vol_ratio"] >= 1.2 and row["pct_chg"] > 0 else 0)
    return int(round(_clamp(t * 0.4 + m * 0.35 + v * 0.25, 0, 100)))


def analyze_sector(ind, df_d, df_w, hs300_df_d, zzqz_df_d, rps_map, market_env, raw, bt_res, market_bt, params, atr_rank_pct=50.0):
    """对单个申万一级行业执行完整买方级五步全维风控闭环分析"""
    code = ind["code"]
    name = ind["name"]
    risk_cfg = params.get("risk_defaults", {})
    atr_mult = risk_cfg.get("atr_stop_multiplier", 1.5)
    min_rr = risk_cfg.get("min_reward_risk_ratio", 2.0)
    exc_rr = risk_cfg.get("excellent_reward_risk_ratio", 3.0)
    tail_weeks = params.get("indicator_params", {}).get("rrg_tail_weeks", 6)

    bond10y = market_env.get("macro", {}).get("bond10y_pct")
    breadth, fundamentals = analyze_sector_breadth_and_fundamentals(ind, raw, bond10y, params)
    etf_info = analyze_etfs_for_sector(code, df_d, raw, params)
    primary_etf_kline = etf_info.pop("primary_kline", [])

    # 双基准 RRG：相对沪深300 & 相对中证全指（去除大小盘风格漂移干扰）
    rrg_hs300 = compute_rrg_series(df_d, hs300_df_d, tail_weeks=26, tail_days=60)
    rrg_zzqz = compute_rrg_series(df_d, zzqz_df_d, tail_weeks=26, tail_days=60)

    last_d = df_d.iloc[-1]
    prev_d = df_d.iloc[-2] if len(df_d) >= 2 else last_d
    last_w = df_w.iloc[-1] if not df_w.empty else last_d
    c = float(last_d["close"])

    w_bull = bool(last_w["close"] > last_w["ema20"])
    w_high52 = float(df_w["high"].iloc[-53:-1].max()) if len(df_w) >= 53 else float(df_w["high"].max())
    w_top_pressure = bool(c >= w_high52 * 0.96 and c <= w_high52 * 1.015)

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
    k_val, d_val = float(last_d["k"]), float(last_d["d"])
    bbw_pctile = float(last_d["bbw_pctile"]) if pd.notna(last_d["bbw_pctile"]) else 50.0
    boll_pct_b = float(last_d["boll_pct_b"]) if pd.notna(last_d["boll_pct_b"]) else 0.5
    atr = float(last_d["atr"]) if pd.notna(last_d["atr"]) else c * 0.02
    atr_pct = float(last_d["atr_pct"]) if pd.notna(last_d["atr_pct"]) else 2.0
    bias20 = float(last_d["bias20"]) if pd.notna(last_d["bias20"]) else 0.0
    div = detect_divergence_at(df_d, len(df_d) - 1, lookback=35)
    crowding_pctile = breadth.get("crowding_pctile_5y")

    # 1. 行情状态判定
    if bbw_pctile <= 22.0 and c >= last_d["ema20"] * 0.985:
        regime = "缩量变盘前夕"
        active_inds = ["布林带带宽(BBW压缩)", "关键前高/上轨枢纽", "成交量比(待放量确认)", "OBV与交易拥挤度"]
        masked_inds = ["均线滞后金叉(盘整易缠绕)", "短线KDJ高频噪音"]
        weights = {"trend": 0.25, "momentum": 0.25, "volume": 0.30, "osc": 0.20}
    elif w_bull and last_d["ema20"] > last_d["ema60"] and (adx >= 20.0 or dif > 0):
        regime = "单边上升"
        active_inds = ["周/日EMA20&60多头排列", "MACD零轴上动能", "RS/RPS相对强度", "回踩缩量/拥挤度过滤"]
        masked_inds = ["RSI>70与KDJ>80超买卖出信号(防强趋势钝化卖飞)"]
        weights = {"trend": 0.40, "momentum": 0.30, "volume": 0.20, "osc": 0.10}
    elif div["bull_div"] and c < last_d["ema60"] * 1.03:
        regime = "底部筑底预警"
        active_inds = ["MACD/RSI底背离", "OBV率先抬升", "冷门出清拥挤度", "突破EMA20右侧确认"]
        masked_inds = ["滞后中长均线空头排列", "单次背离即重仓(需等右侧站稳)"]
        weights = {"trend": 0.15, "momentum": 0.30, "volume": 0.30, "osc": 0.25}
    elif adx < 20.0 and abs(bias20) < 4.5:
        regime = "区间震荡"
        active_inds = ["布林带上下轨(%B)", "RSI/KDJ低位拐头", "箱体支撑位缩量企稳", "内部上涨广度"]
        masked_inds = ["均线金叉追高(震荡市易反复打脸)", "追突破型信号"]
        weights = {"trend": 0.15, "momentum": 0.25, "volume": 0.25, "osc": 0.35}
    else:
        regime = "弱势下跌"
        active_inds = ["周/日EMA空头压制监控", "极端负乖离(BIAS20)", "低拥挤度出清观察"]
        masked_inds = ["KDJ/RSI普通超卖金叉(防下跌钝化接飞刀)", "短周期反弹信号"]
        weights = {"trend": 0.35, "momentum": 0.25, "volume": 0.20, "osc": 0.20}

    # 2. v4.0 买方实证正交四维打分（经 IS/OOS 样本内外回测验证：剔除负IC的放巨量/OBV追高噪音，强化低拥挤/低波动/温和趋势/估值性价比）
    rps20 = rps_map.get(code, {}).get("rps20", 50.0)
    rps60 = rps_map.get(code, {}).get("rps60", 50.0)
    rps20_prev5 = rps_map.get(code, {}).get("rps20_prev5", rps20)

    # 维度1：趋势质量分（30%）— 周线多头 + 均线排列 + 温和ADX强趋势（惩罚过度正乖离）
    t_score = 48.0
    t_score += 18.0 if w_bull else -18.0
    t_score += 12.0 if d_ema_bull else (8.0 if d_ema_pullback else (-4.0 if d_ema_mid else -12.0))
    t_score += 8.0 if st_dir == 1 else -8.0
    if adx >= 20.0:
        t_score += 12.0 if plus_di > minus_di else -8.0
    if bias20 > 8.0:
        t_score -= 12.0
    trend_score = int(round(_clamp(t_score, 0, 100)))

    # 维度2：动量健康分（20%）— MACD零轴状态 + 适中RSI(42~68) + 相对中证全指RRG强弱
    m_score = 48.0
    m_score += 12.0 if dif > 0 else -8.0
    if 42.0 <= rsi <= 68.0:
        m_score += 10.0
    elif rsi > 75.0:
        m_score -= 8.0
    if rrg_zzqz["quadrant"] == "领先":
        m_score += 8.0
    elif rrg_zzqz["quadrant"] == "改善":
        m_score += 6.0
    elif rrg_zzqz["quadrant"] == "滞后":
        m_score -= 6.0
    if div["bull_div"]:
        m_score += 6.0
    if div["bear_div"]:
        m_score -= 12.0
    momentum_score = int(round(_clamp(m_score, 0, 100)))

    # 维度3：拥挤与低波安全分（30%）— 低拥挤(40日IC=-0.062) + 低波动(40日IC=-0.057) + 多头缩量回踩
    cp_val = float(crowding_pctile) if crowding_pctile is not None else 50.0
    v_score = 50.0 + (50.0 - cp_val) * 0.60 + (50.0 - float(atr_rank_pct)) * 0.50
    if vol_ratio <= 0.90 and c >= float(last_d["ema20"]) * 0.99 and w_bull:
        v_score += 8.0
    elif vol_ratio >= 1.60 and last_d["pct_chg"] > 2.0:
        v_score -= 8.0
    volume_score = int(round(_clamp(v_score, 0, 100)))

    # 维度4：估值与股息性价比分（20%）— 主估值锚近5年分位反向 + 股息率安全垫
    pv_val = float(fundamentals["primary_val_pctile"]) if fundamentals.get("primary_val_pctile") is not None else 50.0
    dp_val = float(fundamentals["dividend_yield_pct"]) if fundamentals.get("dividend_yield_pct") is not None else 1.5
    o_score = 50.0 + (50.0 - pv_val) * 0.65 + _clamp((dp_val - 2.0) * 6.0, -10.0, 18.0)
    osc_score = int(round(_clamp(o_score, 0, 100)))

    total_score = int(
        round(
            trend_score * 0.30
            + momentum_score * 0.20
            + volume_score * 0.30
            + osc_score * 0.20
        )
    )

    # 5日边际评分变化（Δ5日：比较当日技术快算分与5个交易日前，保持同口径可比）
    now_qscore = _quick_tech_score_at(df_d, df_w, len(df_d) - 1, rps20)
    prev5_qscore = _quick_tech_score_at(df_d, df_w, len(df_d) - 6, rps20_prev5) if len(df_d) >= 70 else now_qscore
    score_delta_5d = now_qscore - prev5_qscore

    # 3. 信号与拥挤度标签
    today_sigs = evaluate_signals_at_day(df_d, len(df_d) - 1, w_bull)
    yest_sigs = evaluate_signals_at_day(df_d, len(df_d) - 2, w_bull) if len(df_d) >= 70 else []
    active_signals = list(dict.fromkeys(today_sigs))
    if regime == "缩量变盘前夕" and "缩量变盘突破" not in active_signals:
        active_signals.append("缩量变盘蓄势")
    high_overbought_warn = bool(div["bear_div"] or (bias20 >= 8.5 and rsi >= 75.0))
    if high_overbought_warn:
        active_signals.append("高位钝化/背离警示")
    recent_only_sigs = [s for s in yest_sigs if s not in active_signals]

    # 4. 止损与阻力空间
    atr_stop = round(c - atr_mult * atr, 2)
    cand_supports = [x for x in [float(last_d["ema20"]), float(last_d["low20_prev"]), float(last_d["boll_low"])] if pd.notna(x) and x < c * 0.992]
    struct_stop = round(max(cand_supports), 2) if cand_supports else round(c * 0.95, 2)
    ref_stop = min(atr_stop, struct_stop) if abs(c - max(atr_stop, struct_stop)) / c < 0.015 else max(atr_stop, struct_stop)
    ref_stop = min(ref_stop, round(c * 0.985, 2))
    stop_loss_pct = round((1.0 - ref_stop / c) * 100.0, 2)

    cand_res = [
        float(x)
        for x in [last_d["high20_prev"], last_d["high60_prev"], last_d["high120_prev"], last_d["boll_up"]]
        if pd.notna(x) and float(x) > c * 1.015
    ]
    if cand_res:
        strong_res = [x for x in [last_d["high60_prev"], last_d["high120_prev"]] if pd.notna(x) and float(x) > c * 1.02]
        resistance = round(min(strong_res) if strong_res else max(cand_res), 2)
        res_note = "近60/120日阶段前高阻力"
    else:
        resistance = round(c + 3.0 * atr, 2)
        res_note = "突破半年新高（按3×ATR测算延伸目标）"

    upside_pct = round((resistance / c - 1.0) * 100.0, 2)
    rr_ratio = round(upside_pct / stop_loss_pct, 2) if stop_loss_pct > 0 else 0.0
    rr_grade = "优质(≥3:1)" if rr_ratio >= exc_rr else ("达标(≥2:1)" if rr_ratio >= min_rr else "不足(<2:1)")

    # 5. 防误用与交易拥挤度警示徽章
    warnings = []
    if not w_bull and (d_ema_mid or any(s in active_signals for s in ("主升回踩买点", "放量突破买点", "缩量变盘突破"))):
        warnings.append({"code": "tf_conflict", "level": "danger", "label": "周日冲突", "detail": "日线转强或出信号，但周线仍处于EMA20下方空头压制，须防弱反弹。"})
    if crowding_pctile is not None and crowding_pctile >= 90.0:
        warnings.append({"code": "crowding_hot", "level": "danger", "label": "拥挤度过热", "detail": f"行业成交额占比处于近5年 {crowding_pctile:.0f}% 极高分位，警惕交易过热踩踏，严禁追高。"})
    if pd.notna(last_d["high20_prev"]) and c > float(last_d["high20_prev"]) and vol_ratio < 1.2:
        warnings.append({"code": "low_vol_break", "level": "warn", "label": "无量突破", "detail": f"价格站上20日高点但量比仅 {vol_ratio:.2f}（<1.2），警惕假突破。"})
    if high_overbought_warn:
        warnings.append({"code": "overbought", "level": "warn", "label": "高位钝化/顶背离", "detail": f"RSI={rsi:.1f} / BIAS20={bias20:+.1f}%，持股可移动止损防卖飞，空仓忌追高。"})
    if div["bull_div"] and c < float(last_d["ema10"]):
        warnings.append({"code": "div_unconfirmed", "level": "warn", "label": "背离未确认", "detail": "已现底背离减速迹象但尚未站上EMA10，防范连续背离接飞刀。"})
    primary_etf_item = etf_info["items"][0] if etf_info["items"] else None
    etf_corr_low = bool(primary_etf_item and primary_etf_item.get("corr_60d") is not None and primary_etf_item["corr_60d"] < 0.85)
    if etf_info["low_liquidity_warning"] or not etf_info["has_pure_etf"] or etf_corr_low:
        if not etf_info["has_pure_etf"]:
            lbl, dtl = "无纯正行业ETF", etf_info["note"]
        elif etf_corr_low:
            lbl = f"ETF跟踪偏离(r={primary_etf_item['corr_60d']:.2f})"
            dtl = f"主力对应ETF近60日与行业指数相关系数仅 {primary_etf_item['corr_60d']:.2f}（<0.85），实盘落差较大，建议以ETF自身K线为准并降仓。"
        else:
            lbl, dtl = "ETF流动性偏低", "主力对应ETF近20日均成交额低于5000万元，注意盘口滑点。"
        warnings.append({"code": "etf_liq", "level": "info", "label": lbl, "detail": dtl})
    if market_env["regime"] == "逆风预警区":
        warnings.append({"code": "mkt_headwind", "level": "danger", "label": "大盘逆风", "detail": "大盘整体处于空头预警环境，建议单行业仓位折半并严守止损。"})
    if fundamentals["status"] == "fail":
        warnings.append({"code": "fund_risk", "level": "danger", "label": "基本面排雷警示", "detail": "；".join(f["text"] for f in fundamentals["flags"] if f["type"] in ("warn", "danger"))})

    # 6. 五步全维体检清单
    if market_env["regime"] == "顺风区" and w_bull and not w_top_pressure:
        s1 = {"step": 1, "name": "环境与大周期", "status": "pass", "summary": f"大盘{market_env['regime']} · 周线多头无明显压制", "detail": "大盘与行业周线均处于可操作多头环境。"}
    elif market_env["regime"] == "逆风预警区" or not w_bull:
        s1 = {"step": 1, "name": "环境与大周期", "status": "fail", "summary": f"大盘{market_env['regime']} · 周线{'多头' if w_bull else '空头压制'}", "detail": "大盘逆风或行业周线未站稳EMA20，大级别不配合，需降仓或等待周线转强。"}
    else:
        s1 = {"step": 1, "name": "环境与大周期", "status": "warn", "summary": f"大盘{market_env['regime']} · {'临近52周前高' if w_top_pressure else '周线偏多'}", "detail": "大盘震荡或周线逼近年度强压力带，注意仓位控制、忌追高。"}

    anchor = fundamentals["val_anchor"]
    pv_pct = fundamentals["primary_val_pctile"]
    s2 = {
        "step": 2,
        "name": "基本面与排雷",
        "status": fundamentals["status"],
        "summary": f"{fundamentals['label']} · 主锚{anchor}分位 {pv_pct if pv_pct is not None else '-'}%",
        "detail": "；".join(f["text"] for f in fundamentals["flags"]) if fundamentals["flags"] else f"主锚{anchor}估值中性，未见显著ST/亏损/业绩预告/质押集中风险。",
    }

    s3_status = "pass" if regime in ("单边上升", "缩量变盘前夕") else ("warn" if regime in ("区间震荡", "底部筑底预警") else "fail")
    s3 = {
        "step": 3,
        "name": "行情与指标匹配",
        "status": s3_status,
        "summary": f"{regime}（四维分 {total_score} · 5日Δ {score_delta_5d:+d}）",
        "detail": f"启用：{'、'.join(active_inds[:3])} ｜ 屏蔽：{'、'.join(masked_inds)}",
    }

    vol_ok = obv_above_ma and ((breadth["up_ratio_pct"] or 50) >= 50) and (crowding_pctile is None or crowding_pctile < 90.0)
    if rr_ratio >= min_rr and vol_ok and not any(w["code"] in ("low_vol_break", "crowding_hot") for w in warnings):
        s4_status = "pass"
    elif rr_ratio < min_rr or (crowding_pctile is not None and crowding_pctile >= 90.0):
        s4_status = "fail"
    else:
        s4_status = "warn"
    s4 = {
        "step": 4,
        "name": "量价·拥挤·盈亏比",
        "status": s4_status,
        "summary": f"盈亏比 {rr_ratio:.2f}:1（{rr_grade}） · 拥挤度 {crowding_pctile if crowding_pctile is not None else '-'}%",
        "detail": f"量比 {vol_ratio:.2f}，OBV{'站上' if obv_above_ma else '低于'}20日均线，交易拥挤度属“{breadth['crowding_label']}”；上方空间 {upside_pct:+.1f}%（{res_note}）。",
    }

    s5_status = "pass" if stop_loss_pct <= 7.0 else "warn"
    s5 = {
        "step": 5,
        "name": "止损与仓位闭环",
        "status": s5_status,
        "summary": f"参考止损 {ref_stop:.2f}（幅度 -{stop_loss_pct:.1f}%）",
        "detail": f"结构支撑 {struct_stop:.2f} ｜ 1.5×ATR止损 {atr_stop:.2f}；仓位计算器将自动取单笔亏损、单行业上限与大盘系数({market_env['position_factor']})三者最小值。",
    }

    checklist = [s1, s2, s3, s4, s5]
    pass_cnt = sum(1 for x in checklist if x["status"] == "pass")

    # 7. 五档互斥综合操作建议决策引擎（统一输出清晰、无自相矛盾的行动指令）
    primary_etf = etf_info["items"][0] if etf_info["items"] else None
    etf_label = f"{primary_etf.get('alias', primary_etf['name'])}({primary_etf['code']})" if primary_etf else "行业龙头（无纯正ETF）"
    has_right_buy = any(sig in active_signals for sig in ("主升回踩买点", "放量突破买点", "缩量变盘突破"))
    has_squeeze = "缩量变盘蓄势" in active_signals
    has_bottom_div = "底部背离预警" in active_signals
    has_oversold = "超跌均值回归" in active_signals

    hard_risks = []
    if crowding_pctile is not None and crowding_pctile >= 90.0:
        hard_risks.append(f"交易拥挤过热({crowding_pctile:.0f}%分位)")
    if high_overbought_warn:
        hard_risks.append("高位钝化/顶背离")
    if fundamentals["status"] == "fail":
        hard_risks.append("基本面排雷警示")

    soft_constraints = []
    if market_env["regime"] == "逆风预警区":
        soft_constraints.append(f"大盘逆风(仓位系数×{market_env['position_factor']})")
    if rr_ratio < min_rr:
        soft_constraints.append(f"盈亏比不足({rr_ratio:.2f}:1<2:1)")
    if not w_bull:
        soft_constraints.append("周线未站稳多头")
    if fundamentals["status"] == "warn":
        soft_constraints.append(f"主锚{anchor}或局部需排雷")
    if etf_info["low_liquidity_warning"] or not etf_info["has_pure_etf"] or etf_corr_low:
        soft_constraints.append(f"ETF跟踪偏离(r={primary_etf_item['corr_60d']:.2f})" if etf_corr_low else "对应ETF流动性偏低/缺失")

    ema20_val = round(float(last_d["ema20"]), 2)
    boll_up_val = round(float(last_d["boll_up"]), 2) if pd.notna(last_d["boll_up"]) else resistance

    if hard_risks:
        risk_str = "、".join(hard_risks)
        if fundamentals["status"] == "fail":
            act_code, act_label, act_tone = "avoid_risk", "排雷回避", "fail"
            one_liner = f"触发「{risk_str}」，存在明显基本面/估值风险，建议空仓回避；如已持有须核查持仓并收紧止损。"
            trigger_cond = "待估值回落至合理分位或业绩/质押风险出清后再评估"
            horizon_info = {"tag": "中期风控 · 1–6个月", "window": "财报季/解禁周期内回避", "basis": "基于ST/亏损/业绩预告与高质押基本面事件周期判定"}
        else:
            act_code, act_label, act_tone = "avoid_risk", "防追高·止盈", "fail"
            sig_note = f"（虽有{'/'.join(active_signals[:1])}形态，但风控红线优先）" if has_right_buy else ""
            tight_pct = round(max(2.0, stop_loss_pct * 0.7), 1)
            tight_px = round(c * (1.0 - tight_pct / 100.0), 2)
            one_liner = f"触发「{risk_str}」{sig_note}，空仓严禁追高；已有持仓无需恐慌一键清仓，改为收紧移动止盈至 {tight_px:.2f} (-{tight_pct:.1f}%) 锁定主升利润。"
            trigger_cond = "等待成交拥挤度回落至 75% 以下且缩量回踩 EMA20 企稳"
            horizon_info = {"tag": "短期防撤1–20日 / 中期2–3月", "window": "20日内防深回撤，40–60日易出清跑输", "basis": "实证拥挤过热20日最大回撤中位-4.21%、60日超额转负-0.49%，收紧移动止盈较直接清仓样本外提升+3.3%"}
        radar_bucket = "avoid_risk"
        pos_scale = 0.0
    elif has_right_buy and not soft_constraints:
        act_code, act_label, act_tone = "strong_buy", "优先关注·可配", "pass"
        one_liner = f"触发「{'/'.join([s for s in active_signals if '买点' in s or '突破' in s])}」，五步体检过 {pass_cnt}/5 且盈亏比 {rr_ratio:.2f}:1 达标；可按仓位计算器上限关注 {etf_label}，跌破 {ref_stop:.2f} (-{stop_loss_pct:.1f}%) 严格止损。"
        trigger_cond = f"右侧买点已触发，当前即可按风控上限分批执行"
        horizon_info = {"tag": "中短期波段 · 10–25交易日", "window": "建议持有2–5周，盈利后移动止盈", "basis": "周线定方向+日线买点闭环，配合大盘仓控与1.5×ATR止损全区间Calmar达0.69"}
        radar_bucket = "action_buy"
        pos_scale = 1.0
    elif has_right_buy:
        act_code, act_label, act_tone = "cautious_buy", "谨慎轻仓试错", "warn"
        cons_str = "、".join(soft_constraints[:3])
        one_liner = f"触发「{'/'.join([s for s in active_signals if '买点' in s or '突破' in s])}」，但受限于【{cons_str}】；建议仅轻仓试错（建议折算上限的 50%）或等待回踩提升盈亏比，跌破 {ref_stop:.2f} (-{stop_loss_pct:.1f}%) 坚决止损。"
        trigger_cond = f"优先等回踩至 EMA20({ema20_val}) 附近或大盘转强后再加仓"
        horizon_info = {"tag": "短期波段 · 3–10交易日", "window": "1–2周快进快出，超20日超额衰减", "basis": "多周期衰减实证：该档3–10日超额达峰(+0.17%)，20日后趋近于0"}
        radar_bucket = "action_buy"
        pos_scale = 0.5
    elif has_oversold:
        act_code, act_label, act_tone = "cautious_buy", "左侧超跌试错", "warn"
        one_liner = f"短期急跌出现「超跌均值回归」拐头信号（逆风市历史均值回归胜率较高），属左侧博弈；仅建议轻仓快进快出，反弹至上方阻力 {resistance:.2f} 附近分批兑现，破前低立即止损。"
        trigger_cond = "属左侧抢反弹，仓位不超过常规上限 50%，破前低无条件离场"
        horizon_info = {"tag": "中短期反转 · 10–40交易日", "window": "前5日易磨底，2–6周兑现修复", "basis": "实证20日平均+3.20%(超额+1.54%、胜率72.5%)，需给足2周以上修复窗"}
        radar_bucket = "left_watch"
        pos_scale = 0.5
    elif has_squeeze:
        act_code, act_label, act_tone = "watch_trigger", "蓄势待突破", "info"
        one_liner = f"布林带带宽压缩至近半年低位（{bbw_pctile:.0f}%分位），多空蓄势临近变盘；暂不提前重仓，放入自选盯盘，待放量（量比≥1.3）向上突破 {boll_up_val:.2f} 时顺势跟进。"
        trigger_cond = f"放量阳线站上布林上轨 {boll_up_val:.2f}（且量比 ≥ 1.3）"
        horizon_info = {"tag": "中期潜伏观察 · 20–60交易日", "window": "1个月内多盘整，2–3个月变盘释放", "basis": "实证1–20日超额微负，第40–60日变盘释放超额达+0.88%"}
        radar_bucket = "watch_squeeze"
        pos_scale = 0.0
    elif has_bottom_div:
        act_code, act_label, act_tone = "watch_trigger", "底背离待确认", "info"
        one_liner = f"已出现「底部背离预警」（下跌动能减速），但尚未完成右侧结构反转；切忌盲目接飞刀，放入自选跟踪，待放量阳线站稳 EMA20（{ema20_val:.2f}）后再出手。"
        trigger_cond = f"收盘放量站上 EMA20（{ema20_val:.2f}）完成右侧确认"
        horizon_info = {"tag": "中短期禁盲买 · 10–60交易日", "window": "未站稳EMA20前严防下跌中继", "basis": "实证未确认直接买入20–60日持续显著跑输(-0.54%~-1.13%, p=0.01)"}
        radar_bucket = "left_watch"
        pos_scale = 0.0
    elif regime == "单边上升" and total_score >= 60:
        act_code, act_label, act_tone = "watch_trigger", "趋势等回踩", "info"
        one_liner = f"当前处于上升趋势（四维分 {total_score}），但今日未出理想买点（盈亏比 {rr_ratio:.2f}:1）；忌半路追涨，耐心等待缩量回踩 EMA20（{ema20_val:.2f}）附近企稳后再择机配 {etf_label}。"
        trigger_cond = f"缩量回踩 EMA20（{ema20_val:.2f}）附近不破并收阳"
        horizon_info = {"tag": "短中期主线 · 5–40交易日", "window": "1周–2个月强趋势惯性延续", "basis": "全场唯一1–40日超额单调扩大档位(20日+0.44%, p=0.0003; 40日+0.50%)"}
        radar_bucket = "watch_squeeze"
        pos_scale = 0.0
    elif regime == "弱势下跌" and bias20 <= -5.5:
        # v4.1 双核实证融合：近5日触发国家队全宽基共振托底时，将跌透超跌行业直接激活为轻仓左侧试错（9·24起累计+48.83%, 夏普1.16）
        if market_env.get("capital_flow", {}).get("rescue_active"):
            act_code, act_label, act_tone = "cautious_buy", "政策底·超跌试错", "warn"
            one_liner = f"国家队全宽基共振托底叠加行业深跌出清（BIAS20={bias20:+.1f}%），已激活左侧轻仓试错权限（折算上限50%）；给足2–6周修复窗，破前低或 {ref_stop:.2f} 无条件止损。"
            trigger_cond = "国家队宽基放量托底已触发，可分批轻仓博弈政策底修复"
            horizon_info = {"tag": "中短期政策底反转 · 10–30交易日", "window": "2–6周均值回归修复窗，严守止损", "basis": "v4.1回测(2024.09.24起)：国家队共振托底激活超跌试错，全区间收益+48.83%、夏普+1.16、样本外OOS转正"}
            radar_bucket = "left_watch"
            pos_scale = 0.5
            soft_constraints.append("🏛国家队宽基共振激活")
        else:
            act_code, act_label, act_tone = "watch_trigger", "超跌出清观察", "info"
            one_liner = f"虽处周线空头，但短期负乖离已达 {bias20:+.1f}% 进入深跌出清区（不再盲目死空）；放入左侧观察池，等待低位 KDJ 金叉/RSI 拐头或国家队宽基共振放量后再轻仓试错。"
            trigger_cond = "出现低位 KDJ 金叉/RSI 拐头，或10大宽基共振放量≥1.6x"
            horizon_info = {"tag": "中短期左侧观察 · 10–30交易日", "window": "深跌出清后2–6周易迎均值回归", "basis": "v4切分实证：周空且BIAS20≤-5.5%未来20日显著跑赢(+0.77%, p=0.0019)"}
            radar_bucket = "left_watch"
            pos_scale = 0.0
    elif regime == "弱势下跌" and total_score <= 45:
        act_code, act_label, act_tone = "avoid_risk", "空头破位回避", "fail"
        one_liner = f"处于周/日均线空头破位主跌段（乖离 {bias20:+.1f}%、四维分 {total_score}），尚未跌透出清，建议坚决空仓回避，等待深跌出清或重新站上 EMA20。"
        trigger_cond = "至少跌透出清出现底背离，或重新站稳 EMA20 后再观察"
        horizon_info = {"tag": "短期～中短期回避 · 5–20交易日", "window": "破位主跌段1–4周坚决空仓", "basis": "v4切分实证：剔除超跌后破位回避池样本外20日显著跑输(-0.60%, p=0.0003)"}
        radar_bucket = "avoid_risk"
        pos_scale = 0.0
    else:
        act_code, act_label, act_tone = "neutral_wait", "中性观望", "neutral"
        one_liner = f"当前处于「{regime}」（四维分 {total_score}），缺乏明确买点与赔率优势，建议保持观望，避免在无方向震荡中频繁交易。"
        trigger_cond = f"等待突破前高阻力 {resistance:.2f} 或回落至低估/超卖支撑区"
        horizon_info = {"tag": "全周期无效 · 1–60交易日", "window": "无方向震荡区，建议空仓等待", "basis": "实证1–60日全周期持续负超额(-0.02%~-0.35%, p=0.0001)"}
        radar_bucket = "none"
        pos_scale = 0.0

    action_advice = {
        "code": act_code,
        "label": act_label,
        "tone": act_tone,
        "radar_bucket": radar_bucket,
        "position_scale": pos_scale,
        "horizon": horizon_info,
        "one_liner": one_liner,
        "trigger_condition": trigger_cond,
        "constraints": hard_risks + soft_constraints,
    }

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
        "crowding": {
            "val": crowding_pctile,
            "text": f"{crowding_pctile:.0f}%({breadth['crowding_label'][:2]})" if crowding_pctile is not None else "--",
            "tone": "warn" if (crowding_pctile is not None and crowding_pctile >= 85) else ("safe" if (crowding_pctile is not None and crowding_pctile <= 15) else "neutral"),
        },
        "obv": {"text": "20日新高" if obv_high20 else ("均线上" if obv_above_ma else "均线下"), "tone": "bull" if (obv_high20 or obv_above_ma) else "bear"},
        "rsi": {"val": _r(rsi, 1), "tone": "warn" if rsi >= 72 else ("bull" if 45 <= rsi < 72 else ("safe" if rsi <= 32 else "neutral"))},
        "kdj": {"val": f"{k_val:.0f}/{d_val:.0f}", "tone": "bull" if (k_val > d_val and d_val < 75) else ("warn" if d_val >= 80 else "bear")},
        "bbw_pctile": {"val": _r(bbw_pctile, 0), "text": f"{bbw_pctile:.0f}%({'压缩' if bbw_pctile<=22 else '常态'})", "tone": "bull" if bbw_pctile <= 22 else "neutral"},
        "atr_stop_pct": {"val": stop_loss_pct, "tone": "neutral" if stop_loss_pct <= 6.0 else "warn"},
    }

    # primary_etf 已在上方操作建议引擎中解析
    summary = {
        "code": code,
        "name": name,
        "group": ind.get("group", ""),
        "val_anchor": anchor,
        "date": last_d["date"].strftime("%Y-%m-%d"),
        "close": _r(c, 2),
        "pct_chg": _r(last_d["pct_chg"], 2),
        "pct_5d": _r((c / df_d["close"].iloc[-6] - 1.0) * 100.0, 2) if len(df_d) >= 6 else None,
        "pct_20d": _r((c / df_d["close"].iloc[-21] - 1.0) * 100.0, 2) if len(df_d) >= 21 else None,
        "regime": regime,
        "action": action_advice,
        "total_score": total_score,
        "score_delta_5d": score_delta_5d,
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
        "crowding_pctile_5y": crowding_pctile,
        "crowding_label": breadth["crowding_label"],
        "pe": fundamentals["pe"],
        "pe_pctile_5y": fundamentals["pe_pctile_5y"],
        "pb": fundamentals["pb"],
        "pb_pctile_5y": fundamentals["pb_pctile_5y"],
        "primary_val": fundamentals["primary_val"],
        "primary_val_pctile": fundamentals["primary_val_pctile"],
        "dividend_yield_pct": fundamentals["dividend_yield_pct"],
        "div_bond_spread_pct": fundamentals["div_bond_spread_pct"],
        "loss_ratio_pct": fundamentals["loss_ratio_pct"],
        "st_count": fundamentals["st_count"],
        "st_ratio_pct": fundamentals["st_ratio_pct"],
        "forecast_total": fundamentals["forecast_total"],
        "forecast_pos": fundamentals["forecast_pos"],
        "forecast_neg": fundamentals["forecast_neg"],
        "forecast_neg_ratio_pct": fundamentals["forecast_neg_ratio_pct"],
        "forecast_dominant_period": fundamentals["forecast_dominant_period"],
        "high_pledge_count": fundamentals["high_pledge_count"],
        "high_pledge_ratio_pct": fundamentals["high_pledge_ratio_pct"],
        "pledge_date": fundamentals["pledge_date"],
        "val_date": fundamentals["val_date"],
        "fund_flags": fundamentals["flags"],
        "fund_status": fundamentals["status"],
        "fund_label": fundamentals["label"],
        "rrg": rrg_hs300,
        "rrg_zzqz": rrg_zzqz,
        "rps20": _r(rps20, 1),
        "rps60": _r(rps60, 1),
        "primary_etf": {
            "code": primary_etf["code"],
            "name": primary_etf.get("alias", primary_etf["name"]),
            "pct_chg": primary_etf.get("pct_chg"),
            "liquidity_grade": primary_etf.get("liquidity_grade"),
            "corr_60d": primary_etf.get("corr_60d"),
            "has_pure_etf": etf_info["has_pure_etf"],
        } if primary_etf else {"code": "", "name": "无纯正ETF", "pct_chg": None, "liquidity_grade": "-", "corr_60d": None, "has_pure_etf": False},
        "matrix": matrix,
    }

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
            "sector": bt_res.get("by_regime", {}),
            "market_benchmark": market_bt,
            "markers": bt_res.get("markers", []),
            "lookback_days": params.get("backtest_params", {}).get("lookback_days", 500),
            "cooldown_days": params.get("backtest_params", {}).get("cooldown_days", 10),
        },
        "daily_kline": _pack_kline(df_d, 650, price_digits=2),
        "weekly_kline": _pack_kline(df_w, 200, price_digits=2),
        "primary_etf_kline": primary_etf_kline,
    }

    return summary, detail
