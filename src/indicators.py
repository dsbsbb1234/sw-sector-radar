# -*- coding: utf-8 -*-
"""
技术指标计算引擎（严格无未来函数）：
涵盖趋势（EMA、ADX/DMI、Supertrend）、动量（MACD、RS/RPS、RRG）、
量能（量比、OBV）、摆动与波动率（RSI、KDJ、BOLL/BBW、ATR、BIAS）及周线重采样。
"""
import numpy as np
import pandas as pd


def _ema(s, span):
    return s.ewm(span=span, adjust=False).mean()


def _rma(s, period):
    """Wilder 平滑移动平均"""
    return s.ewm(alpha=1.0 / period, adjust=False).mean()


def records_to_df(records):
    if not records:
        return pd.DataFrame()
    df = pd.DataFrame(records).copy()
    df["date"] = pd.to_datetime(df["date"])
    df = df.sort_values("date").drop_duplicates("date", keep="last").reset_index(drop=True)
    for col in ["open", "high", "low", "close", "volume", "amount", "pct_chg"]:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors="coerce")
    if "amount" not in df.columns:
        df["amount"] = df.get("amount_wan", 0.0)
    if "pct_chg" not in df.columns or df["pct_chg"].isna().all():
        df["pct_chg"] = df["close"].pct_change() * 100.0
    df["pct_chg"] = df["pct_chg"].fillna(0.0)
    return df


def resample_weekly(df_daily):
    """将日线无未来函数重采样为周线（以自然周最后一个交易日收盘记）"""
    if df_daily.empty:
        return pd.DataFrame()
    d = df_daily.set_index("date")
    agg = {
        "open": "first",
        "high": "max",
        "low": "min",
        "close": "last",
        "volume": "sum",
        "amount": "sum",
    }
    w = d.resample("W-FRI").agg(agg).dropna(subset=["close"]).reset_index()
    # 使用每周内实际最后交易日作为日期展示更直观
    last_dates = d.index.to_series().resample("W-FRI").last().dropna().reset_index(drop=True)
    if len(last_dates) == len(w):
        w["date"] = last_dates
    w["pct_chg"] = w["close"].pct_change().fillna(0.0) * 100.0
    return w


def compute_core_indicators(df, params=None):
    """为日线或周线 DataFrame 计算完整四维技术指标"""
    if df.empty or len(df) < 15:
        return df.copy()

    p = params or {}
    ema_fast = p.get("ema_fast", 5)
    ema_mid = p.get("ema_mid", 10)
    ema_short = p.get("ema_short", 20)
    ema_long = p.get("ema_long", 60)
    macd_fast = p.get("macd_fast", 12)
    macd_slow = p.get("macd_slow", 26)
    macd_sig = p.get("macd_signal", 9)
    rsi_n = p.get("rsi_period", 14)
    kdj_n = p.get("kdj_n", 9)
    adx_n = p.get("adx_period", 14)
    boll_n = p.get("boll_period", 20)
    boll_std = p.get("boll_std", 2.0)
    atr_n = p.get("atr_period", 14)
    st_n = p.get("supertrend_period", 10)
    st_mult = p.get("supertrend_mult", 3.0)
    bbw_lb = p.get("bbw_lookback", 120)
    vol_ma_n = p.get("vol_ma_period", 20)

    out = df.copy()
    c = out["close"]
    h = out["high"]
    l = out["low"]
    v = out["amount"].where(out["amount"] > 0, out["volume"]).fillna(0.0)

    # 1. 趋势类：EMA / ADX / Supertrend
    out["ma5"] = c.rolling(5, min_periods=1).mean()
    out["ma10"] = c.rolling(10, min_periods=1).mean()
    out["ma20"] = c.rolling(20, min_periods=1).mean()
    out["ma60"] = c.rolling(60, min_periods=5).mean()
    out["ema5"] = _ema(c, ema_fast)
    out["ema10"] = _ema(c, ema_mid)
    out["ema20"] = _ema(c, ema_short)
    out["ema60"] = _ema(c, ema_long)
    out["ema20_slope"] = (out["ema20"] / out["ema20"].shift(5) - 1.0) * 100.0
    out["ema60_slope"] = (out["ema60"] / out["ema60"].shift(5) - 1.0) * 100.0

    # True Range & ATR
    prev_c = c.shift(1)
    tr = pd.concat([(h - l), (h - prev_c).abs(), (l - prev_c).abs()], axis=1).max(axis=1)
    out["atr"] = _rma(tr, atr_n)
    out["atr_pct"] = (out["atr"] / c) * 100.0

    # DMI / ADX
    up_move = h.diff()
    down_move = -l.diff()
    plus_dm = np.where((up_move > down_move) & (up_move > 0), up_move, 0.0)
    minus_dm = np.where((down_move > up_move) & (down_move > 0), down_move, 0.0)
    tr_s = _rma(tr, adx_n)
    out["plus_di"] = 100.0 * _rma(pd.Series(plus_dm, index=out.index), adx_n) / tr_s.replace(0, np.nan)
    out["minus_di"] = 100.0 * _rma(pd.Series(minus_dm, index=out.index), adx_n) / tr_s.replace(0, np.nan)
    dx = 100.0 * (out["plus_di"] - out["minus_di"]).abs() / (out["plus_di"] + out["minus_di"]).replace(0, np.nan)
    out["adx"] = _rma(dx.fillna(0.0), adx_n)

    # Supertrend
    atr_st = _rma(tr, st_n)
    hl2 = (h + l) / 2.0
    upper_basic = (hl2 + st_mult * atr_st).values
    lower_basic = (hl2 - st_mult * atr_st).values
    close_arr = c.values
    n = len(out)
    final_upper = np.copy(upper_basic)
    final_lower = np.copy(lower_basic)
    st_dir = np.ones(n, dtype=int)  # 1=多头, -1=空头
    st_val = np.zeros(n, dtype=float)
    for i in range(1, n):
        if upper_basic[i] < final_upper[i - 1] or close_arr[i - 1] > final_upper[i - 1]:
            final_upper[i] = upper_basic[i]
        else:
            final_upper[i] = final_upper[i - 1]
        if lower_basic[i] > final_lower[i - 1] or close_arr[i - 1] < final_lower[i - 1]:
            final_lower[i] = lower_basic[i]
        else:
            final_lower[i] = final_lower[i - 1]
        if st_dir[i - 1] == 1:
            if close_arr[i] < final_lower[i]:
                st_dir[i] = -1
                st_val[i] = final_upper[i]
            else:
                st_dir[i] = 1
                st_val[i] = final_lower[i]
        else:
            if close_arr[i] > final_upper[i]:
                st_dir[i] = 1
                st_val[i] = final_lower[i]
            else:
                st_dir[i] = -1
                st_val[i] = final_upper[i]
    st_val[0] = final_lower[0]
    out["supertrend_dir"] = st_dir
    out["supertrend"] = st_val

    # 2. 动量类：MACD / ROC
    out["dif"] = _ema(c, macd_fast) - _ema(c, macd_slow)
    out["dea"] = _ema(out["dif"], macd_sig)
    out["macd_hist"] = 2.0 * (out["dif"] - out["dea"])
    out["roc20"] = (c / c.shift(20) - 1.0) * 100.0
    out["roc60"] = (c / c.shift(60) - 1.0) * 100.0

    # 3. 成交量类：量比 / OBV
    vol_ma = v.rolling(vol_ma_n, min_periods=5).mean()
    out["vol_ratio"] = v / vol_ma.replace(0, np.nan)
    sign = np.sign(c.diff().fillna(0.0))
    out["obv"] = (sign * v).cumsum()
    out["obv_ma20"] = out["obv"].rolling(20, min_periods=5).mean()
    out["obv_high20"] = out["obv"] >= out["obv"].rolling(20, min_periods=5).max()

    # 4. 摆动与波动率类：RSI / KDJ / BOLL / BBW分位 / BIAS20
    delta = c.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)
    avg_gain = _rma(gain.fillna(0.0), rsi_n)
    avg_loss = _rma(loss.fillna(0.0), rsi_n)
    rs_val = avg_gain / avg_loss.replace(0, np.nan)
    out["rsi"] = (100.0 - 100.0 / (1.0 + rs_val)).fillna(50.0)

    low_n = l.rolling(kdj_n, min_periods=3).min()
    high_n = h.rolling(kdj_n, min_periods=3).max()
    rsv = ((c - low_n) / (high_n - low_n).replace(0, np.nan) * 100.0).fillna(50.0)
    out["k"] = rsv.ewm(com=2, adjust=False).mean()
    out["d"] = out["k"].ewm(com=2, adjust=False).mean()
    out["j"] = 3.0 * out["k"] - 2.0 * out["d"]

    ma20 = c.rolling(boll_n, min_periods=5).mean()
    std20 = c.rolling(boll_n, min_periods=5).std(ddof=0)
    out["boll_mid"] = ma20
    out["boll_up"] = ma20 + boll_std * std20
    out["boll_low"] = ma20 - boll_std * std20
    out["boll_pct_b"] = (c - out["boll_low"]) / (out["boll_up"] - out["boll_low"]).replace(0, np.nan)
    out["bbw"] = (out["boll_up"] - out["boll_low"]) / ma20.replace(0, np.nan) * 100.0
    out["bbw_pctile"] = (
        out["bbw"]
        .rolling(bbw_lb, min_periods=30)
        .apply(lambda arr: float(np.mean(arr <= arr[-1]) * 100.0), raw=True)
    )
    out["bias20"] = (c / out["ema20"] - 1.0) * 100.0

    # 结构高低点（防未来函数，用 shift(1) 滚动前高/前低）
    out["high20_prev"] = h.shift(1).rolling(20, min_periods=10).max()
    out["high60_prev"] = h.shift(1).rolling(60, min_periods=20).max()
    out["high120_prev"] = h.shift(1).rolling(120, min_periods=40).max()
    out["low20_prev"] = l.shift(1).rolling(20, min_periods=10).min()
    out["low60_prev"] = l.shift(1).rolling(60, min_periods=20).min()

    return out


def detect_divergence_at(df, idx, lookback=35):
    """
    在索引 idx 处检测底背离与顶背离（仅使用 <= idx 数据，严格无未来函数）。
    原理：将 [idx - lookback, idx] 拆分为前期窗口与近期窗口，比较最低价/最高价与 DIF/RSI 极值。
    """
    if idx < lookback or idx >= len(df):
        return {"bull_div": False, "bear_div": False}
    sub = df.iloc[idx - lookback : idx + 1]
    split = lookback - 10  # 前25天 vs 近10天
    early = sub.iloc[:split]
    recent = sub.iloc[split:]

    early_low = early["low"].min()
    recent_low = recent["low"].min()
    early_dif_min = early["dif"].min()
    recent_dif_min = recent["dif"].min()
    early_rsi_min = early["rsi"].min()
    recent_rsi_min = recent["rsi"].min()

    # 底背离：近期低点接近或低于前期低点（<=1.015倍），但 DIF 与 RSI 至少有一项显著抬高且 DIF 处于零轴下方
    price_new_low = recent_low <= early_low * 1.01
    dif_higher = recent_dif_min > early_dif_min * 0.85 and (recent_dif_min - early_dif_min) > 0
    rsi_higher = recent_rsi_min > early_rsi_min + 3.0
    in_downtrend_zone = sub.iloc[-1]["dif"] < 0 or recent_rsi_min < 42
    # 近期已经出现拐头迹象（收盘不低于近期最低太多，或MACD绿柱缩短）
    bull_div = bool(price_new_low and (dif_higher or rsi_higher) and in_downtrend_zone)

    # 顶背离：近期高点创新高，但 DIF 和 RSI 走弱
    early_high = early["high"].max()
    recent_high = recent["high"].max()
    early_dif_max = early["dif"].max()
    recent_dif_max = recent["dif"].max()
    early_rsi_max = early["rsi"].max()
    recent_rsi_max = recent["rsi"].max()
    price_new_high = recent_high >= early_high * 0.995
    bear_div = bool(
        price_new_high
        and (recent_dif_max < early_dif_max * 0.92)
        and (recent_rsi_max < early_rsi_max - 4.0)
        and (sub.iloc[-1]["dif"] > 0)
    )
    return {"bull_div": bull_div, "bear_div": bear_div}


def compute_rrg_series(sector_df, bench_df, tail_weeks=26, tail_days=60):
    """
    计算单个行业相对基准的 RRG 相对旋转坐标：
    - RS-Ratio（横轴，>100 跑赢基准）
    - RS-Momentum（纵轴，>100 相对强度在加速改善）
    同时输出：
    - tail：周频（近 tail_weeks 周，按每周最后交易日采样）
    - daily_tail：日频（近 tail_days 个交易日逐日采样）
    """
    if sector_df.empty or bench_df.empty:
        return {"rs_ratio": 100.0, "rs_momentum": 100.0, "quadrant": "滞后", "tail": [], "daily_tail": []}

    s = sector_df[["date", "close"]].rename(columns={"close": "s_close"})
    b = bench_df[["date", "close"]].rename(columns={"close": "b_close"})
    m = pd.merge(s, b, on="date", how="inner").sort_values("date").reset_index(drop=True)
    if len(m) < 60:
        return {"rs_ratio": 100.0, "rs_momentum": 100.0, "quadrant": "滞后", "tail": [], "daily_tail": []}

    rel = 100.0 * (m["s_close"] / m["b_close"])
    rs_fast = _ema(rel, 10)
    rs_slow = _ema(rel, 40)
    raw_ratio = (rs_fast / rs_slow) * 100.0
    roll_mean = raw_ratio.rolling(60, min_periods=20).mean()
    roll_std = raw_ratio.rolling(60, min_periods=20).std(ddof=0).replace(0, np.nan)
    rs_ratio = (100.0 + (raw_ratio - roll_mean) / roll_std * 2.5).clip(88.0, 112.0).fillna(100.0)

    roc_ratio = (rs_ratio / rs_ratio.shift(10) - 1.0) * 100.0
    roc_smooth = _ema(roc_ratio.fillna(0.0), 5)
    mom_mean = roc_smooth.rolling(60, min_periods=20).mean()
    mom_std = roc_smooth.rolling(60, min_periods=20).std(ddof=0).replace(0, np.nan)
    rs_mom = (100.0 + (roc_smooth - mom_mean) / mom_std * 2.5).clip(88.0, 112.0).fillna(100.0)

    m["rs_ratio"] = rs_ratio
    m["rs_mom"] = rs_mom

    # 1. 周频采样（近 tail_weeks 周，按每周实际最后交易日标注日期）
    w = m.set_index("date")[["rs_ratio", "rs_mom"]].resample("W-FRI").last().dropna()
    w_dates = m.set_index("date").index.to_series().resample("W-FRI").last().dropna()
    tail_df = w.tail(tail_weeks)
    tail_dates = w_dates.reindex(tail_df.index)
    tail = [
        {
            "date": (tail_dates.loc[idx] if pd.notna(tail_dates.loc[idx]) else idx).strftime("%Y-%m-%d"),
            "rs_ratio": round(float(row["rs_ratio"]), 2),
            "rs_momentum": round(float(row["rs_mom"]), 2),
        }
        for idx, row in tail_df.iterrows()
    ]

    # 2. 日频采样（近 tail_days 个交易日）
    d_tail_df = m.tail(tail_days)
    daily_tail = [
        {
            "date": row["date"].strftime("%Y-%m-%d"),
            "rs_ratio": round(float(row["rs_ratio"]), 2),
            "rs_momentum": round(float(row["rs_mom"]), 2),
        }
        for _, row in d_tail_df.iterrows()
    ]

    latest_r = daily_tail[-1]["rs_ratio"] if daily_tail else (tail[-1]["rs_ratio"] if tail else 100.0)
    latest_m = daily_tail[-1]["rs_momentum"] if daily_tail else (tail[-1]["rs_momentum"] if tail else 100.0)

    def _to_quad(r_val, m_val):
        if r_val >= 100.0 and m_val >= 100.0:
            return "领先"
        if r_val >= 100.0 and m_val < 100.0:
            return "走弱"
        if r_val < 100.0 and m_val >= 100.0:
            return "改善"
        return "滞后"

    quad = _to_quad(latest_r, latest_m)
    prev_quad = _to_quad(tail[-2]["rs_ratio"], tail[-2]["rs_momentum"]) if len(tail) >= 2 else quad
    quad_shift = f"{prev_quad}→{quad}" if prev_quad != quad else ""

    return {
        "rs_ratio": latest_r,
        "rs_momentum": latest_m,
        "quadrant": quad,
        "prev_quadrant": prev_quad,
        "quad_shift": quad_shift,
        "tail": tail,
        "daily_tail": daily_tail,
    }
