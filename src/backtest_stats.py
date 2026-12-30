# -*- coding: utf-8 -*-
"""
近2年历史信号轻量胜率速查引擎（严格无未来函数，NumPy 向量化加速版）：
- 支持全样本、仅大盘顺风（中证全指 > EMA20）、仅大盘逆风（中证全指 <= EMA20）三档条件胜率拆解；
- 除胜率、平均收益、中位收益与最大回撤中位数外，补充盈亏比（平均盈利 / 平均亏损）。
"""
import numpy as np
import pandas as pd

SIGNAL_TYPES = [
    "主升回踩买点",
    "放量突破买点",
    "缩量变盘突破",
    "底部背离预警",
    "超跌均值回归",
]


def _bull_div_arr(lows, difs, rsis, idx, lookback=35):
    if idx < lookback:
        return False
    split = idx - 10
    s0 = idx - lookback
    early_low = float(np.nanmin(lows[s0:split]))
    recent_low = float(np.nanmin(lows[split : idx + 1]))
    if recent_low > early_low * 1.01:
        return False
    early_dif_min = float(np.nanmin(difs[s0:split]))
    recent_dif_min = float(np.nanmin(difs[split : idx + 1]))
    early_rsi_min = float(np.nanmin(rsis[s0:split]))
    recent_rsi_min = float(np.nanmin(rsis[split : idx + 1]))
    dif_higher = (recent_dif_min > early_dif_min * 0.85) and (recent_dif_min > early_dif_min)
    rsi_higher = recent_rsi_min > early_rsi_min + 3.0
    in_down = (difs[idx] < 0.0) or (recent_rsi_min < 42.0)
    return bool((dif_higher or rsi_higher) and in_down)


def evaluate_signals_at_day(df_d, i, weekly_bull_at_date=True):
    if i < 65 or i >= len(df_d):
        return []
    cols = _extract_arrays(df_d)
    return _eval_at_arrays(cols, i, weekly_bull_at_date)


def _extract_arrays(df_d):
    return {
        "c": df_d["close"].to_numpy(dtype=float),
        "o": df_d["open"].to_numpy(dtype=float),
        "l": df_d["low"].to_numpy(dtype=float),
        "ema20": df_d["ema20"].to_numpy(dtype=float),
        "ema60": df_d["ema60"].to_numpy(dtype=float),
        "ema20_slope": df_d["ema20_slope"].to_numpy(dtype=float),
        "dif": df_d["dif"].to_numpy(dtype=float),
        "macd_hist": df_d["macd_hist"].to_numpy(dtype=float),
        "vol_ratio": df_d["vol_ratio"].fillna(1.0).to_numpy(dtype=float),
        "atr": df_d["atr"].fillna(0.0).to_numpy(dtype=float),
        "rsi": df_d["rsi"].to_numpy(dtype=float),
        "k": df_d["k"].to_numpy(dtype=float),
        "d": df_d["d"].to_numpy(dtype=float),
        "bbw_pctile": df_d["bbw_pctile"].fillna(50.0).to_numpy(dtype=float),
        "boll_up": df_d["boll_up"].to_numpy(dtype=float),
        "bias20": df_d["bias20"].fillna(0.0).to_numpy(dtype=float),
        "high20_prev": df_d["high20_prev"].to_numpy(dtype=float),
        "pct_chg": df_d["pct_chg"].to_numpy(dtype=float),
    }


def _eval_at_arrays(a, i, weekly_bull):
    c = a["c"][i]
    o = a["o"][i]
    prev_c = a["c"][i - 1]
    ema20 = a["ema20"][i]
    ema60 = a["ema60"][i]
    dif = a["dif"][i]
    vol_ratio = a["vol_ratio"][i]
    atr = a["atr"][i]
    rsi = a["rsi"][i]
    k_val, d_val = a["k"][i], a["d"][i]
    prev_k, prev_d = a["k"][i - 1], a["d"][i - 1]
    high20_prev = a["high20_prev"][i]
    pct = a["pct_chg"][i]

    sigs = []
    # 1. 主升回踩买点
    recent_low3 = float(np.nanmin(a["l"][i - 2 : i + 1]))
    if (
        weekly_bull
        and ema20 > ema60
        and a["ema20_slope"][i] > 0
        and dif > 0
        and recent_low3 <= ema20 * 1.015
        and c >= ema20 * 0.995
        and c > o
        and pct > 0.2
        and (40.0 <= rsi <= 68.0)
    ):
        sigs.append("主升回踩买点")

    # 2. 放量突破买点
    if (
        not np.isnan(high20_prev)
        and c > high20_prev
        and prev_c <= high20_prev * 1.005
        and vol_ratio >= 1.45
        and (atr <= 0 or (c - prev_c) >= 0.8 * atr)
        and c > ema20
    ):
        sigs.append("放量突破买点")

    # 3. 缩量变盘突破
    prev_bbw_min5 = float(np.nanmin(a["bbw_pctile"][max(0, i - 5) : i]))
    if prev_bbw_min5 <= 25.0 and c > a["boll_up"][i] and vol_ratio >= 1.3 and c > o:
        sigs.append("缩量变盘突破")

    # 4. 底部背离预警
    if (
        a["macd_hist"][i] > a["macd_hist"][i - 1]
        and c < ema60 * 1.03
        and _bull_div_arr(a["l"], a["dif"], a["rsi"], i, 35)
    ):
        sigs.append("底部背离预警")

    # 5. 超跌均值回归
    kdj_low_gc = (prev_k <= prev_d) and (k_val > d_val) and (d_val < 30.0)
    rsi_rebound = (a["rsi"][i - 1] < 32.0) and (rsi >= 32.0)
    if (a["bias20"][i] <= -6.0) and (kdj_low_gc or rsi_rebound) and (pct > 0.0):
        sigs.append("超跌均值回归")

    return sigs


def compute_backtest_for_sector(df_d, df_w, market_df_d=None, lookback_days=500, cooldown_days=10, horizons=(5, 10, 20)):
    if df_d.empty or len(df_d) < 100:
        return {}, []

    if not df_w.empty and "ema20" in df_w.columns:
        w_series = (df_w["close"] > df_w["ema20"]).astype(bool)
        w_aligned = pd.Series(w_series.values, index=df_w["date"]).reindex(df_d["date"], method="ffill").fillna(True)
        w_bull_arr = w_aligned.to_numpy(dtype=bool)
    else:
        w_bull_arr = np.ones(len(df_d), dtype=bool)

    # 对齐大盘（中证全指）当日是否顺风（收盘 > EMA20）
    if market_df_d is not None and not market_df_d.empty and "ema20" in market_df_d.columns:
        m_series = (market_df_d["close"] > market_df_d["ema20"]).astype(bool)
        m_aligned = pd.Series(m_series.values, index=market_df_d["date"]).reindex(df_d["date"], method="ffill").fillna(True)
        mkt_bull_arr = m_aligned.to_numpy(dtype=bool)
    else:
        mkt_bull_arr = np.ones(len(df_d), dtype=bool)

    arrs = _extract_arrays(df_d)
    closes = arrs["c"]
    lows = arrs["l"]
    dates = df_d["date"].dt.strftime("%Y-%m-%d").to_numpy()

    start_i = max(65, len(df_d) - lookback_days)
    max_h = max(horizons)
    last_trigger = {sig: -999 for sig in SIGNAL_TYPES}
    raw_events = []
    recent_markers = []

    for i in range(start_i, len(df_d)):
        sigs = _eval_at_arrays(arrs, i, bool(w_bull_arr[i]))
        for sig in sigs:
            if i - last_trigger[sig] < cooldown_days:
                continue
            last_trigger[sig] = i
            if i >= len(df_d) - 260:
                recent_markers.append({"date": str(dates[i]), "signal": sig, "price": round(float(closes[i]), 2)})
            if i + max_h < len(df_d):
                entry = closes[i]
                ev = {
                    "signal": sig,
                    "date": str(dates[i]),
                    "mkt_bull": bool(mkt_bull_arr[i]),
                }
                for h in horizons:
                    ret = (closes[i + h] / entry - 1.0) * 100.0
                    min_low = float(np.nanmin(lows[i + 1 : i + h + 1]))
                    mdd = (min_low / entry - 1.0) * 100.0
                    ev[f"ret_{h}"] = float(ret)
                    ev[f"mdd_{h}"] = float(mdd)
                raw_events.append(ev)

    return {
        "by_signal": _summarize_events(raw_events, horizons),
        "by_regime": {
            "all": _summarize_events(raw_events, horizons),
            "tailwind": _summarize_events([e for e in raw_events if e["mkt_bull"]], horizons),
            "headwind": _summarize_events([e for e in raw_events if not e["mkt_bull"]], horizons),
        },
        "markers": recent_markers,
    }, raw_events


def _summarize_events(events, horizons=(5, 10, 20)):
    out = {}
    for sig in SIGNAL_TYPES:
        sub = [e for e in events if e["signal"] == sig]
        cnt = len(sub)
        item = {"count": cnt, "horizons": {}}
        for h in horizons:
            if cnt == 0:
                item["horizons"][str(h)] = {
                    "win_rate": None,
                    "avg_ret": None,
                    "median_ret": None,
                    "median_mdd": None,
                    "pl_ratio": None,
                }
            else:
                rets = np.array([e[f"ret_{h}"] for e in sub], dtype=float)
                mdds = np.array([e[f"mdd_{h}"] for e in sub], dtype=float)
                wins = rets[rets > 0]
                losses = rets[rets < 0]
                pl_ratio = None
                if len(wins) > 0 and len(losses) > 0:
                    avg_w = float(np.mean(wins))
                    avg_l = abs(float(np.mean(losses)))
                    if avg_l > 1e-6:
                        pl_ratio = round(avg_w / avg_l, 2)
                item["horizons"][str(h)] = {
                    "win_rate": round(float(np.mean(rets > 0) * 100.0), 1),
                    "avg_ret": round(float(np.mean(rets)), 2),
                    "median_ret": round(float(np.median(rets)), 2),
                    "median_mdd": round(float(np.median(mdds)), 2),
                    "pl_ratio": pl_ratio,
                }
        out[sig] = item
    return out


def summarize_market_backtest(all_events, horizons=(5, 10, 20)):
    """汇总全部 31 行业近 2 年同信号在 全部 / 顺风 / 逆风 下的大样本统计基准"""
    return {
        "all": _summarize_events(all_events, horizons),
        "tailwind": _summarize_events([e for e in all_events if e.get("mkt_bull")], horizons),
        "headwind": _summarize_events([e for e in all_events if not e.get("mkt_bull")], horizons),
    }
