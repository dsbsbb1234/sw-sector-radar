/* A股申万一级行业技术分析与ETF择时看板 · 三页分治前端交互引擎 (v2.3)
 * 支持三个独立页面共享同一套视觉、缓存、星标、风控设置与下钻抽屉：
 * - index.html        (data-page="live")         : 盘中实时盯盘（0.4秒直连腾讯刷新）
 * - review.html       (data-page="review")       : 每日盘后深度复盘（策略简报/大盘温度/雷达/RRG/双视图决策表）
 * - fundamentals.html (data-page="fundamentals") : 基本面排雷与估值（KPI/估值×拥挤度象限图/31行业排雷表）
 */
(function () {
  "use strict";

  const PAGE = document.body.dataset.page || "live";
  const STORAGE_KEY = "sw_sector_radar_risk_cfg_v1";
  const STAR_KEY = "sw_sector_radar_stars_v1";
  const GH_TOKEN_KEY = "sw_sector_radar_gh_token_v1";
  const CACHED_OV_KEY = "sw_sector_radar_cached_overview_v1";
  const REMOTE_DATA_MIRRORS = [
    "https://gcore.jsdelivr.net/gh/dsbsbb1234/sw-sector-radar@main/web/data",
    "https://fastly.jsdelivr.net/gh/dsbsbb1234/sw-sector-radar@main/web/data",
  ];

  const state = {
    page: PAGE,
    overview: null,
    activeDataBase: "./data",
    liveUniverse: null,
    sectorCache: {},
    viewMode: "decision", // review 页: decision | matrix
    styleFilter: "all",
    sortKey: PAGE === "live" ? "pct_chg" : PAGE === "fundamentals" ? "primary_val_pctile" : "total_score",
    sortDir: PAGE === "fundamentals" ? "asc" : "desc",
    filteredCodes: [],
    rrgFreq: "weekly", // weekly(6周) | daily(10交易日)
    rrgBench: "zzqz", // zzqz | hs300
    rrgFilter: "all",
    rrgShowAllTails: false,
    rrgFocusedCode: null,
    rrgChart: null,
    fundScatterChart: null,
    klineChart: null,
    currentDetail: null,
    klinePeriod: "daily", // daily | weekly | etf
    subChartType: "vol", // vol | macd | rsi | kdj
    btRegime: "all", // all | tailwind | headwind
    stars: new Set(),
    riskCfg: {
      total_capital: 500000,
      max_risk_per_trade_pct: 1.5,
      max_single_sector_pct: 20.0,
    },
  };

  // ---------------- 公共工具 ----------------
  const $ = (id) => document.getElementById(id);
  const on = (id, ev, fn) => {
    const el = $(id);
    if (el) el.addEventListener(ev, fn);
  };
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function fmtNum(v, digits = 2, suffix = "") {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    return Number(v).toFixed(digits) + suffix;
  }

  function fmtPct(v, digits = 2, signed = true) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    const n = Number(v);
    const sign = signed && n > 0 ? "+" : "";
    return `${sign}${n.toFixed(digits)}%`;
  }

  function pctClass(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "";
    const n = Number(v);
    if (n > 0.001) return "text-up";
    if (n < -0.001) return "text-down";
    return "";
  }

  function fmtMoney(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    return "¥" + Math.round(Number(v)).toLocaleString("zh-CN");
  }

  function fmtWan(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    const n = Number(v);
    if (n >= 10000) return (n / 10000).toFixed(2) + "亿";
    return Math.round(n) + "万";
  }

  function showToast(msg, ms = 3200) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add("hidden"), ms);
  }

  function loadRiskCfg(defaults) {
    const base = {
      total_capital: defaults?.total_capital ?? 500000,
      max_risk_per_trade_pct: defaults?.max_risk_per_trade_pct ?? 1.5,
      max_single_sector_pct: defaults?.max_single_sector_pct ?? 20.0,
    };
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && typeof saved === "object") return { ...base, ...saved };
    } catch (_) {}
    return base;
  }

  function saveRiskCfg(cfg) {
    state.riskCfg = cfg;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch (_) {}
  }

  function loadStars() {
    try {
      const arr = JSON.parse(localStorage.getItem(STAR_KEY) || "[]");
      if (Array.isArray(arr)) return new Set(arr);
    } catch (_) {}
    return new Set();
  }

  function toggleStar(code) {
    if (state.stars.has(code)) state.stars.delete(code);
    else state.stars.add(code);
    try {
      localStorage.setItem(STAR_KEY, JSON.stringify([...state.stars]));
    } catch (_) {}
    renderStyleStrip();
    renderPageTable();
    if (state.currentDetail && state.currentDetail.summary.code === code) {
      updateDrawerStar(code);
    }
  }

  function updateDrawerStar(code) {
    const btn = $("d-star-btn");
    if (!btn) return;
    const isStar = state.stars.has(code);
    btn.textContent = isStar ? "★" : "☆";
    btn.classList.toggle("starred", isStar);
  }

  function signalBadgeClass(sig) {
    if (sig.includes("买点") || sig.includes("突破")) return "sig-buy";
    if (sig.includes("蓄势")) return "sig-squeeze";
    if (sig.includes("背离预警") || sig.includes("超跌")) return "sig-bottom";
    return "sig-warn";
  }

  function regimeTagClass(regime) {
    if (regime === "单边上升") return "tag-bull";
    if (regime === "缩量变盘前夕") return "tag-pass";
    if (regime === "区间震荡") return "tag-warn";
    if (regime === "底部筑底预警") return "tag-neutral";
    return "tag-bear";
  }

  function actionTagClass(action) {
    const t = action?.tone || "neutral";
    if (t === "pass") return "tag-pass";
    if (t === "warn") return "tag-warn";
    if (t === "fail") return "tag-fail";
    if (t === "info") return "tag-info";
    return "tag-neutral";
  }

  function actionPriorityRank(action) {
    const c = action?.code || "neutral_wait";
    if (c === "strong_buy") return 5;
    if (c === "cautious_buy") return 4;
    if (c === "watch_trigger") return 3;
    if (c === "neutral_wait") return 2;
    return 1;
  }

  function scoreBarColor(score) {
    if (score >= 70) return "#1d4ed8";
    if (score >= 52) return "#2563eb";
    if (score >= 38) return "#d97706";
    return "#64748b";
  }

  function quadColor(q) {
    if (q === "领先") return "#d93025";
    if (q === "改善") return "#2563eb";
    if (q === "走弱") return "#d97706";
    return "#0e9f6e";
  }

  function getSectorRrg(s) {
    if (state.rrgBench === "zzqz" && s.rrg_zzqz) return s.rrg_zzqz;
    return s.rrg;
  }

  function getRrgTail(r) {
    if (!r) return [];
    if (state.rrgFreq === "daily" && Array.isArray(r.daily_tail) && r.daily_tail.length) {
      return r.daily_tail;
    }
    return r.tail || [];
  }

  // ---------------- 数据初始化 ----------------
  async function init() {
    state.stars = loadStars();
    bindCommonEvents();
    bindPageEvents();
    try {
      const resp = await fetch("./data/overview.json?t=" + Date.now());
      if (!resp.ok) throw new Error("无法加载 overview.json，请先运行盘后数据更新脚本");
      let data = await resp.json();
      try {
        const cached = JSON.parse(localStorage.getItem(CACHED_OV_KEY) || "null");
        if (cached?.meta?.generated_at && cached.meta.generated_at > (data?.meta?.generated_at || "")) {
          data = cached;
        }
      } catch (_) {}
      state.overview = data;
      state.riskCfg = loadRiskCfg(data.risk_defaults);
      renderAll();
      syncNewerDailySnapshotInBackground();

      if (window.location.hash === "#setup-token") {
        $("btn-open-settings")?.click();
        try {
          history.replaceState(null, "", window.location.pathname + window.location.search);
        } catch (_) {}
        setTimeout(() => {
          const inp = $("set-gh-token");
          if (inp) {
            inp.focus();
            inp.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }, 120);
      }
    } catch (err) {
      showToast("数据加载失败：" + err.message, 6000);
      if ($("mkt-advice")) $("mkt-advice").textContent = "加载失败：" + err.message;
    }
  }

  async function syncNewerDailySnapshotInBackground() {
    const host = window.location.hostname || "";
    if (host === "127.0.0.1" || host === "localhost" || host === "") return;
    const curGen = state.overview?.meta?.generated_at || "";
    for (const base of REMOTE_DATA_MIRRORS) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4500);
        const r = await fetch(`${base}/overview.json?t=${Date.now()}`, { signal: ctrl.signal, cache: "no-store" });
        clearTimeout(timer);
        if (!r.ok) continue;
        const fresh = await r.json();
        if (fresh?.meta?.generated_at && fresh.meta.generated_at > curGen && !state.overview?.meta?.is_live_mode) {
          state.activeDataBase = base;
          state.sectorCache = {};
          state.overview = fresh;
          try {
            localStorage.setItem(CACHED_OV_KEY, JSON.stringify(fresh));
          } catch (_) {}
          renderAll();
          showToast(`已自动同步最新盘后基底：${fresh.meta.trade_date}`, 3000);
        }
        return;
      } catch (_) {}
    }
  }

  function renderAll() {
    renderHeader();
    if (state.page === "live") {
      renderLiveHero();
      renderStyleStrip();
      renderLiveTable();
    } else if (state.page === "review") {
      renderDailyBrief();
      renderReviewMarketEnv();
      renderRadar();
      renderRRG();
      renderStyleStrip();
      renderReviewTable();
    } else if (state.page === "fundamentals") {
      renderFundKPIs();
      renderFundScatter();
      renderStyleStrip();
      renderFundTable();
    }
  }

  function renderPageTable() {
    if (state.page === "live") renderLiveTable();
    else if (state.page === "review") renderReviewTable();
    else if (state.page === "fundamentals") renderFundTable();
  }

  // ---------------- 公共顶栏与页脚 ----------------
  function renderHeader() {
    const m = state.overview.meta;
    if ($("meta-trade-date")) {
      $("meta-trade-date").textContent =
        state.page === "fundamentals"
          ? `估值基准日：${state.overview.sectors?.[0]?.val_date || m.trade_date || "--"}`
          : `交易日：${m.trade_date || "--"}`;
    }
    if ($("meta-updated-at")) {
      $("meta-updated-at").textContent =
        state.page === "review" ? `盘后快照：${(m.generated_at || "").slice(5, 16)}` : `更新：${(m.generated_at || "").slice(5, 16)}`;
    }
    if ($("meta-pledge-date")) {
      const pd = state.overview.sectors?.find((s) => s.pledge_date)?.pledge_date || "--";
      $("meta-pledge-date").textContent = `质押周报：${pd}`;
    }
    const h = $("meta-health");
    if (h && !m.is_live_mode) {
      if (m.degraded_count > 0) {
        h.textContent = `缓存兜底(${m.degraded_count})`;
        h.className = "meta-pill status-warn";
        h.title = (m.degraded_items || []).join("\n");
      } else {
        h.textContent = `31行业全绿 · ${m.elapsed_sec}s`;
        h.className = "meta-pill status-ok";
        h.title = "点击查看采集状态详情";
      }
    }
    if ($("footer-build-info")) {
      $("footer-build-info").textContent = `快照生成：${m.generated_at}（版本 v${m.version}）`;
    }
  }

  // ---------------- 公共组件：7大风格主线卡片条 ----------------
  function renderStyleStrip() {
    const container = $("style-strip");
    if (!container || !state.overview) return;
    const groups = state.overview.style_groups || [];
    const allCard = `
      <div class="style-card ${state.styleFilter === "all" ? "active" : ""}" data-style="all">
        <div class="sc-top"><span>全部 31 行业</span><span class="muted-text">全景</span></div>
        <div class="sc-mid"><span class="sc-score">31</span><span class="muted-text">点击重置风格</span></div>
        <div class="sc-bot"><span>★ 已星标 ${state.stars.size} 个</span><span>多风格对比</span></div>
      </div>`;
    const cards = groups
      .map((g) => {
        const sub = (state.overview.sectors || []).filter((s) => s.group === g.group);
        let midHtml = `<span class="sc-score">${g.avg_score}<small class="muted-text"> 分</small></span>
          <span class="delta-pill ${g.avg_delta_5d > 0.5 ? "delta-up" : g.avg_delta_5d < -0.5 ? "delta-down" : "delta-flat"}">5日Δ ${g.avg_delta_5d >= 0 ? "+" : ""}${g.avg_delta_5d}</span>`;
        let botHtml = `<span>拥挤 ${g.avg_crowding_pctile ?? "--"}%</span><span>领军：${esc(g.leader_name)}</span>`;

        if (state.page === "live") {
          const upCnt = sub.filter((x) => (x.pct_chg || 0) > 0).length;
          midHtml = `<span class="sc-score ${pctClass(g.avg_pct)}">${fmtPct(g.avg_pct, 2)}</span>
            <span class="muted-text">涨 ${upCnt}/${sub.length}</span>`;
          botHtml = `<span>成交占比 ${g.amount_share_pct ?? "--"}%</span><span>领军：${esc(g.leader_name)}</span>`;
        } else if (state.page === "fundamentals") {
          const valArr = sub.map((x) => x.primary_val_pctile).filter((v) => v !== null && v !== undefined);
          const avgVal = valArr.length ? Math.round(valArr.reduce((a, b) => a + b, 0) / valArr.length) : null;
          const warnCnt = sub.filter((x) => x.fund_status === "fail" || x.fund_status === "warn").length;
          midHtml = `<span class="sc-score">${avgVal !== null ? avgVal + "%" : "--"}<small class="muted-text"> 均分位</small></span>
            <span class="muted-text">拥挤 ${g.avg_crowding_pctile ?? "--"}%</span>`;
          botHtml = `<span>排雷关注 ${warnCnt}/${sub.length}</span><span>领军：${esc(g.leader_name)}</span>`;
        }

        return `
          <div class="style-card ${state.styleFilter === g.group ? "active" : ""}" data-style="${esc(g.group)}">
            <div class="sc-top">
              <span>${esc(g.group)} <small class="muted-text">(${g.count})</small></span>
              <span class="${pctClass(g.avg_pct)}">${fmtPct(g.avg_pct, 2)}</span>
            </div>
            <div class="sc-mid">${midHtml}</div>
            <div class="sc-bot">${botHtml}</div>
          </div>`;
      })
      .join("");

    container.innerHTML = allCard + cards;
    container.querySelectorAll("[data-style]").forEach((el) => {
      el.addEventListener("click", () => {
        state.styleFilter = el.dataset.style;
        renderStyleStrip();
        renderPageTable();
        if (state.page === "fundamentals") renderFundScatter();
      });
    });
  }

  // =========================================================================
  // 页面 1：⚡ 盘中实时盯盘 (data-page="live")
  // =========================================================================
  function renderLiveHero() {
    const env = state.overview.market_env;
    const b = env.breadth;

    if ($("mkt-up-bar")) $("mkt-up-bar").style.width = `${Math.max(2, Math.min(98, b.up_ratio_pct || 50))}%`;
    if ($("mkt-up-cnt")) $("mkt-up-cnt").textContent = b.up_count;
    if ($("mkt-up-ratio")) $("mkt-up-ratio").textContent = fmtNum(b.up_ratio_pct, 1);
    if ($("mkt-down-cnt")) $("mkt-down-cnt").textContent = b.down_count;
    if ($("mkt-big-up")) $("mkt-big-up").textContent = `${b.big_up_count}`;
    if ($("mkt-big-down")) $("mkt-big-down").textContent = `${b.big_down_count}`;
    if ($("mkt-amount")) $("mkt-amount").textContent = `${Math.round(b.total_amount_yi || 0).toLocaleString()} 亿元`;
    if ($("live-mkt-regime")) $("live-mkt-regime").textContent = `${env.regime}（${env.temperature_score}分）`;
    if ($("live-pos-factor")) $("live-pos-factor").textContent = `${Math.round(env.position_factor * 100)}%（×${env.position_factor}）`;

    if ($("bench-cards")) {
      $("bench-cards").innerHTML = (env.indices || [])
        .map((idx) => {
          const cls = idx.w_bull && idx.d_bull ? "tag-bull" : !idx.w_bull && !idx.d_bull ? "tag-bear" : "tag-warn";
          const shortTrend =
            idx.w_bull && idx.d_bull ? "周日多头" : !idx.w_bull && !idx.d_bull ? "周日空头" : idx.w_bull ? "周多日调" : "周空日弹";
          return `
            <div class="bench-card" title="${esc(idx.name)}(${idx.code}) · ${esc(idx.trend_label)}">
              <div class="bench-head">
                <span>${esc(idx.name)}</span>
                <span class="tag-mini ${cls}">${esc(shortTrend)}</span>
              </div>
              <div class="bench-price ${pctClass(idx.pct_chg)}">
                ${fmtNum(idx.close, 2)}<span class="bench-pct">${fmtPct(idx.pct_chg)}</span>
              </div>
              <div class="bench-sub">
                <span>5日 ${fmtPct(idx.pct_5d, 1)}</span>
                <span>20日 ${fmtPct(idx.pct_20d, 1)}</span>
                <span>RSI ${fmtNum(idx.rsi, 0)}</span>
              </div>
            </div>`;
        })
        .join("");
    }
  }

  function renderLiveTable() {
    const thead = $("live-thead");
    const tbody = $("live-tbody");
    if (!thead || !tbody) return;

    const specialF = $("live-filter-special")?.value || "all";
    const kw = ($("live-search")?.value || "").trim().toLowerCase();

    let rows = [...(state.overview.sectors || [])];
    if (state.styleFilter !== "all") rows = rows.filter((r) => r.group === state.styleFilter);
    if (specialF === "starred") rows = rows.filter((r) => state.stars.has(r.code));
    else if (specialF === "up_only") rows = rows.filter((r) => (r.pct_chg || 0) > 0);
    else if (specialF === "rr_ok") rows = rows.filter((r) => (r.rr_ratio || 0) >= 2.0);
    else if (specialF === "pure_etf") rows = rows.filter((r) => r.primary_etf?.has_pure_etf);

    if (kw) {
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(kw) ||
          r.code.includes(kw) ||
          (r.primary_etf?.name || "").toLowerCase().includes(kw) ||
          (r.primary_etf?.code || "").includes(kw)
      );
    }

    const dir = state.sortDir === "asc" ? 1 : -1;
    const getVal = (r, k) => {
      if (k === "name") return r.name;
      if (k === "etf_pct") return r.primary_etf?.pct_chg ?? -999;
      if (k === "action_rank") return actionPriorityRank(r.action);
      return r[k] ?? -999999;
    };
    rows.sort((a, b) => {
      const va = getVal(a, state.sortKey);
      const vb = getVal(b, state.sortKey);
      return typeof va === "string" ? va.localeCompare(vb, "zh-CN") * dir : (va - vb) * dir;
    });
    state.filteredCodes = rows.map((r) => r.code);

    const arrow = (k) => (state.sortKey === k ? (state.sortDir === "asc" ? " ▲" : " ▼") : "");
    thead.innerHTML = `
      <tr>
        <th data-sort="name">申万一级行业${arrow("name")}</th>
        <th data-sort="action_rank">综合建议${arrow("action_rank")}</th>
        <th data-sort="close">最新点位${arrow("close")}</th>
        <th data-sort="pct_chg">实时涨跌幅${arrow("pct_chg")}</th>
        <th data-sort="up_ratio_pct">实时上涨占比${arrow("up_ratio_pct")}</th>
        <th data-sort="big_up_count">大涨≥5% / 涨停${arrow("big_up_count")}</th>
        <th data-sort="stop_loss_pct">距参考止损${arrow("stop_loss_pct")}</th>
        <th data-sort="upside_pct">距上方阻力${arrow("upside_pct")}</th>
        <th data-sort="rr_ratio">实时盈亏比${arrow("rr_ratio")}</th>
        <th data-sort="etf_pct">主力代表ETF实时表现${arrow("etf_pct")}</th>
      </tr>`;

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="table-empty-cell">当前筛选条件下暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置全部筛选</button></td></tr>`;
    } else {
      tbody.innerHTML = rows
        .map((r) => {
          const isStar = state.stars.has(r.code);
          const etf = r.primary_etf || {};
          const rrCls = r.rr_ratio >= 2 ? "text-info" : "muted-text";
          const act = r.action || { label: "中性观望", tone: "neutral", one_liner: "" };
          return `
            <tr data-code="${r.code}">
              <td>
                <div class="sector-cell">
                  <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}" title="关注/持仓星标">${isStar ? "★" : "☆"}</button>
                  <div>
                    <div class="sector-name">${esc(r.name)} <span class="sector-code">${esc(r.group)}</span></div>
                    <div class="sector-code">${r.code}</div>
                  </div>
                </div>
              </td>
              <td><span class="tag-mini ${actionTagClass(act)}" title="${esc(act.one_liner)}">${esc(act.label)}</span></td>
              <td style="font-weight:700">${fmtNum(r.close, 2)}</td>
              <td class="${pctClass(r.pct_chg)}" style="font-weight:800;font-size:14px">${fmtPct(r.pct_chg)}</td>
              <td>${r.up_ratio_pct !== null ? `<strong>${r.up_ratio_pct}%</strong>` : "--"}</td>
              <td><span class="text-up">${r.big_up_count ?? 0}</span> <span class="muted-text">/ 涨停 ${r.limit_up_count ?? 0}</span></td>
              <td><span class="text-down">-${fmtNum(r.stop_loss_pct, 1)}%</span> <span class="muted-text">(${fmtNum(r.ref_stop, 1)})</span></td>
              <td><span class="text-up">+${fmtNum(r.upside_pct, 1)}%</span> <span class="muted-text">(${fmtNum(r.resistance, 1)})</span></td>
              <td><strong class="${rrCls}">${fmtNum(r.rr_ratio, 2)}:1</strong> <span class="muted-text">${esc(r.rr_grade || "")}</span></td>
              <td>
                <div style="font-weight:600">${esc(etf.name || "无纯正ETF")} ${etf.pct_chg !== null && etf.pct_chg !== undefined ? `<span class="${pctClass(etf.pct_chg)}">${fmtPct(etf.pct_chg)}</span>` : ""}</div>
                <div class="muted-text">${etf.code ? `${etf.code} · 流动:${etf.liquidity_grade}${etf.corr_60d != null ? ` · ρ=${etf.corr_60d}` : ""}` : "建议关注板块龙头"}</div>
              </td>
            </tr>`;
        })
        .join("");
    }

    bindTableCommonInteractions(thead, tbody, () => {
      state.styleFilter = "all";
      if ($("live-filter-special")) $("live-filter-special").value = "all";
      if ($("live-search")) $("live-search").value = "";
      renderStyleStrip();
      renderLiveTable();
    });
  }

  // =========================================================================
  // 页面 2：🌙 盘后深度复盘 (data-page="review")
  // =========================================================================
  function renderDailyBrief() {
    const brief = state.overview.daily_brief;
    const sec = $("daily-brief-section");
    if (!sec) return;
    if (!brief || !brief.lines) {
      sec.classList.add("hidden");
      return;
    }
    sec.classList.remove("hidden");
    $("brief-date").textContent = `交易日 ${brief.trade_date} · 每日盘后全量重算自动生成`;
    $("brief-lines").innerHTML = brief.lines.map((l) => `<li>${esc(l)}</li>`).join("");
  }

  function renderReviewMarketEnv() {
    const env = state.overview.market_env;
    const box = $("market-regime-box");
    if (!box) return;
    box.className =
      "market-regime-box " +
      (env.regime === "顺风区" ? "tone-tailwind" : env.regime === "震荡中性区" ? "tone-neutral" : "tone-headwind");

    $("mkt-regime-label").textContent = env.regime;
    $("mkt-temp-score").textContent = env.temperature_score;
    $("mkt-pos-factor").textContent = `${Math.round(env.position_factor * 100)}%（×${env.position_factor}）`;
    const bd = env.score_breakdown;
    $("mkt-temp-breakdown").textContent = bd
      ? `趋势${bd.trend} / 广度${bd.breadth} / 流动${bd.liquidity} / 恐慌安全${bd.panic_safety}`
      : "";
    $("mkt-advice").textContent = env.advice;

    const alertBar = $("liquidity-alerts-bar");
    if (env.liquidity_alerts && env.liquidity_alerts.length > 0) {
      alertBar.innerHTML = "<strong>系统性/流动性预警：</strong>" + env.liquidity_alerts.map(esc).join(" ｜ ");
      alertBar.classList.remove("hidden");
    } else {
      alertBar.classList.add("hidden");
    }

    const b = env.breadth;
    $("mkt-st-excluded").textContent = b.st_excluded;
    $("mkt-up-bar").style.width = `${Math.max(2, Math.min(98, b.up_ratio_pct || 50))}%`;
    $("mkt-up-cnt").textContent = b.up_count;
    $("mkt-up-ratio").textContent = fmtNum(b.up_ratio_pct, 1);
    $("mkt-down-cnt").textContent = b.down_count;
    $("mkt-big-up").textContent = `${b.big_up_count}(涨停~${b.limit_up_est})`;
    $("mkt-big-down").textContent = `${b.big_down_count}(跌停~${b.limit_down_est})`;

    $("mkt-amount").textContent = `${Math.round(b.total_amount_yi || 0).toLocaleString()}亿 (${fmtNum(b.amount_vs_ma20, 2)}x)`;
    const mc = env.macro || {};
    $("mkt-rzrq").textContent = mc.rzrq_yi
      ? `${Math.round(mc.rzrq_yi).toLocaleString()}亿 (${mc.rzrq_chg_5d_yi >= 0 ? "+" : ""}${fmtNum(mc.rzrq_chg_5d_yi, 0)}亿)`
      : "--";
    $("mkt-bond10y").textContent = mc.bond10y_pct ? `${fmtNum(mc.bond10y_pct, 2)}%` : "--";
  }

  function renderRadar() {
    const r = state.overview.radar || {};
    const groups = [
      { key: "action_buy", listId: "radar-list-buy", cntId: "radar-cnt-buy", empty: "今日无达标右侧可配或试错行业，建议耐心管住手" },
      { key: "watch_squeeze", listId: "radar-list-squeeze", cntId: "radar-cnt-squeeze", empty: "暂无缩量待突破或趋势等回踩的蓄势行业" },
      { key: "left_watch", listId: "radar-list-bottom", cntId: "radar-cnt-bottom", empty: "暂无新触发底部背离或极端超跌的左侧行业" },
      { key: "avoid_risk", listId: "radar-list-risk", cntId: "radar-cnt-risk", empty: "当前无显著过热、雷区或强空头回避行业" },
    ];
    groups.forEach((g) => {
      const box = $(g.listId);
      if (!box) return;
      const arr = r[g.key] || [];
      $(g.cntId).textContent = arr.length;
      if (!arr.length) {
        box.innerHTML = `<div class="radar-empty">${g.empty}</div>`;
        return;
      }
      box.innerHTML = arr
        .map((item) => {
          const act = item.action || { label: "关注", tone: "neutral", trigger_condition: "", one_liner: "" };
          const delta = item.score_delta_5d || 0;
          const etfTxt = item.primary_etf?.code ? `${item.primary_etf.name}` : "无纯正ETF";
          return `
            <div class="radar-item" data-code="${item.code}" title="${esc(act.one_liner)}">
              <div class="radar-item-top">
                <span>${esc(item.name)} <span class="tag-mini ${actionTagClass(act)}">${esc(act.label)}</span></span>
                <span class="${pctClass(item.pct_chg)}">${fmtPct(item.pct_chg)}</span>
              </div>
              <div class="muted-text" style="margin:4px 0;line-height:1.4;white-space:normal">${esc(act.trigger_condition || act.one_liner.slice(0, 42))}</div>
              <div class="radar-item-bot">
                <span>分 ${item.total_score}(${delta >= 0 ? "+" : ""}${delta}) · 体检 ${item.checklist_pass}/5</span>
                <span>盈亏 ${fmtNum(item.rr_ratio, 1)}:1 · ${esc(etfTxt)}</span>
              </div>
            </div>`;
        })
        .join("");
      box.querySelectorAll(".radar-item").forEach((el) => {
        el.addEventListener("click", () => openDetail(el.dataset.code));
      });
    });
  }

  function renderRRG() {
    if (!$("rrg-chart")) return;
    const sectors = state.overview.sectors || [];
    const quads = { 领先: [], 改善: [], 走弱: [], 滞后: [] };
    sectors.forEach((s) => {
      const q = getSectorRrg(s)?.quadrant || "滞后";
      if (quads[q]) quads[q].push(s);
    });

    // 与左侧 RRG 四象限空间位置 100% 对应：左上=改善、右上=领先、左下=滞后、右下=走弱
    const quadMeta = [
      { key: "改善", desc: "左上 · 弱势转强", color: "#2563eb" },
      { key: "领先", desc: "右上 · 强且加速", color: "#d93025" },
      { key: "滞后", desc: "左下 · 弱势观望", color: "#0e9f6e" },
      { key: "走弱", desc: "右下 · 高位减速", color: "#d97706" },
    ];
    $("rrg-quad-summary").innerHTML = quadMeta
      .map((qm) => {
        const list = quads[qm.key];
        const links = list
          .map((x) => `<span class="q-link ${state.rrgFocusedCode === x.code ? "active" : ""}" data-rrg-pick="${x.code}">${esc(x.name)}</span>`)
          .join("");
        return `
          <div class="quad-card" style="border-top:3px solid ${qm.color}">
            <div class="q-title"><span style="color:${qm.color}">${qm.key}（${list.length}）</span><span class="muted-text">${qm.desc}</span></div>
            <div class="q-names">${links || '<span class="muted-text">暂无</span>'}</div>
          </div>`;
      })
      .join("");

    $("rrg-quad-summary").querySelectorAll("[data-rrg-pick]").forEach((el) => {
      el.addEventListener("click", () => {
        state.rrgFocusedCode = el.dataset.rrgPick;
        renderRRG();
        renderRRGFocus(el.dataset.rrgPick);
      });
    });

    let visible = sectors;
    if (state.rrgFilter === "strong") visible = sectors.filter((s) => ["领先", "改善"].includes(getSectorRrg(s)?.quadrant));
    else if (state.rrgFilter === "top10") visible = sectors.slice(0, 10);

    if (!state.rrgChart) {
      state.rrgChart = echarts.init($("rrg-chart"));
      state.rrgChart.on("click", (params) => {
        const code = params?.data?.code;
        if (code) {
          state.rrgFocusedCode = code;
          renderRRG();
          renderRRGFocus(code);
        }
      });
      window.addEventListener("resize", () => state.rrgChart && state.rrgChart.resize());
    }

    const xs = visible.map((s) => getSectorRrg(s)?.rs_ratio ?? 100);
    const ys = visible.map((s) => getSectorRrg(s)?.rs_momentum ?? 100);
    const spanX = Math.max(4.5, ...xs.map((x) => Math.abs(x - 100))) + 1.2;
    const spanY = Math.max(4.5, ...ys.map((y) => Math.abs(y - 100))) + 1.2;
    const minX = Math.floor(100 - spanX), maxX = Math.ceil(100 + spanX);
    const minY = Math.floor(100 - spanY), maxY = Math.ceil(100 + spanY);

    const series = [];
    if ($("rrg-focus-label")) {
      $("rrg-focus-label").textContent =
        state.rrgFreq === "daily"
          ? "轨迹聚焦（点击左侧散点或上方行业名高亮近10个交易日路径）"
          : "轨迹聚焦（点击左侧散点或上方行业名高亮近6周路径）";
    }
    visible.forEach((s) => {
      const r = getSectorRrg(s);
      const showTail = state.rrgShowAllTails || state.rrgFocusedCode === s.code;
      const tail = getRrgTail(r);
      if (showTail && tail.length >= 2) {
        const isFocus = state.rrgFocusedCode === s.code;
        const step = tail.length > 6 ? 0.85 : 1.4;
        series.push({
          type: "line",
          name: s.name + "轨迹",
          data: tail.map((pt, idx) => ({ value: [pt.rs_ratio, pt.rs_momentum], symbolSize: isFocus ? 3.5 + idx * step : 2.8 + idx * 0.5 })),
          symbol: "circle",
          smooth: 0.25,
          lineStyle: { width: isFocus ? 2.6 : 1.15, color: quadColor(r.quadrant), opacity: isFocus ? 0.95 : 0.42 },
          itemStyle: { color: quadColor(r.quadrant), opacity: isFocus ? 0.9 : 0.48 },
          silent: true,
          z: isFocus ? 7 : 2,
        });
      }
    });

    const benchName = state.rrgBench === "zzqz" ? "中证全指" : "沪深300";
    series.push({
      type: "scatter",
      name: "申万一级行业",
      z: 10,
      data: visible.map((s) => {
        const r = getSectorRrg(s);
        const isFocus = state.rrgFocusedCode === s.code;
        return {
          value: [r.rs_ratio, r.rs_momentum],
          code: s.code,
          name: s.name,
          sector: s,
          rrg: r,
          symbolSize: isFocus ? 18 : Math.max(9, Math.min(15, 8 + (s.total_score || 50) / 15)),
          itemStyle: {
            color: quadColor(r.quadrant),
            borderColor: isFocus ? "#0f172a" : "#ffffff",
            borderWidth: isFocus ? 2.5 : 1.5,
            shadowBlur: isFocus ? 10 : 0,
            shadowColor: "rgba(15,23,42,0.28)",
          },
        };
      }),
      label: { show: true, formatter: (p) => p.data.name, position: "right", distance: 4, fontSize: 11, color: "#1e293b" },
      labelLayout: { hideOverlap: true },
      markArea: {
        silent: true,
        itemStyle: { opacity: 0.42 },
        data: [
          [{ xAxis: 100, yAxis: 100, itemStyle: { color: "#fff1f2" } }, { xAxis: maxX, yAxis: maxY }],
          [{ xAxis: minX, yAxis: 100, itemStyle: { color: "#eff6ff" } }, { xAxis: 100, yAxis: maxY }],
          [{ xAxis: 100, yAxis: minY, itemStyle: { color: "#fffbeb" } }, { xAxis: maxX, yAxis: 100 }],
          [{ xAxis: minX, yAxis: minY, itemStyle: { color: "#ecfdf5" } }, { xAxis: 100, yAxis: 100 }],
        ],
      },
      markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#94a3b8", width: 1.2 }, data: [{ xAxis: 100 }, { yAxis: 100 }] },
    });

    state.rrgChart.setOption(
      {
        grid: { left: 52, right: 34, top: 38, bottom: 44 },
        tooltip: {
          trigger: "item",
          formatter: (p) => {
            const s = p.data?.sector, r = p.data?.rrg;
            if (!s || !r) return "";
            const shift = r.quad_shift ? `（本周跃迁 ${esc(r.quad_shift)}）` : "";
            return `<div style="font-weight:700;margin-bottom:4px">${esc(s.name)}（${s.code}） · ${esc(r.quadrant)}象限${shift}</div>
              <div>相对${benchName}：强弱 <b>${r.rs_ratio}</b> ｜ 动量 <b>${r.rs_momentum}</b></div>
              <div>综合评分: <b>${s.total_score}</b> (5日Δ ${s.score_delta_5d >= 0 ? "+" : ""}${s.score_delta_5d}) ｜ 拥挤度 ${s.crowding_pctile_5y ?? "--"}%</div>`;
          },
        },
        xAxis: { name: `RS-Ratio 相对强弱（>100 跑赢${benchName}）`, nameLocation: "middle", nameGap: 25, min: minX, max: maxX, splitLine: { lineStyle: { color: "#e2e8f0", type: "dotted" } } },
        yAxis: { name: "RS-Momentum 动量", nameGap: 14, min: minY, max: maxY, splitLine: { lineStyle: { color: "#e2e8f0", type: "dotted" } } },
        series,
      },
      true
    );
  }

  function renderRRGFocus(code) {
    const s = (state.overview.sectors || []).find((x) => x.code === code);
    if (!s || !$("rrg-focus-content")) return;
    const r = getSectorRrg(s);
    const tail = getRrgTail(r);
    const rows = tail
      .map((pt, idx) => {
        const q = pt.rs_ratio >= 100 && pt.rs_momentum >= 100 ? "领先" : pt.rs_ratio >= 100 ? "走弱" : pt.rs_momentum >= 100 ? "改善" : "滞后";
        return `<li><span>${pt.date}${idx === tail.length - 1 ? " (最新)" : ""}</span><span>${pt.rs_ratio} / ${pt.rs_momentum} <b style="color:${quadColor(q)}">${q}</b></span></li>`;
      })
      .join("");
    const freqBadge = state.rrgFreq === "daily" ? "日频·10日" : "周频·6周";
    $("rrg-focus-content").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px">
        <strong>${esc(s.name)} <span class="tag-mini tag-neutral">${freqBadge}</span> ${r.quad_shift ? `<span class="tag-mini tag-pass">${esc(r.quad_shift)}</span>` : ""}</strong>
        <button class="btn btn-primary btn-xs" id="btn-rrg-open-detail">五步体检 ↗</button>
      </div>
      <ul class="rrg-trail-list">${rows}</ul>`;
    on("btn-rrg-open-detail", "click", () => openDetail(code));
  }

  function renderReviewTable() {
    const thead = $("sectors-thead");
    const tbody = $("sectors-tbody");
    if (!thead || !tbody) return;

    const regimeF = $("filter-regime")?.value || "all";
    const specialF = $("filter-special")?.value || "all";
    const kw = ($("search-sector")?.value || "").trim().toLowerCase();

    let rows = [...(state.overview.sectors || [])];
    if (state.styleFilter !== "all") rows = rows.filter((r) => r.group === state.styleFilter);
    if (regimeF !== "all") rows = rows.filter((r) => r.regime === regimeF);
    if (specialF === "starred") rows = rows.filter((r) => state.stars.has(r.code));
    else if (specialF === "action_buy") rows = rows.filter((r) => r.action?.radar_bucket === "action_buy");
    else if (specialF === "watch_only") rows = rows.filter((r) => r.action?.radar_bucket === "watch_squeeze" || r.action?.radar_bucket === "left_watch");
    else if (specialF === "no_avoid") rows = rows.filter((r) => r.action?.code !== "avoid_risk");
    else if (specialF === "rising_delta") rows = rows.filter((r) => (r.score_delta_5d || 0) >= 8);
    else if (specialF === "rr_ok") rows = rows.filter((r) => (r.rr_ratio || 0) >= 2.0);
    else if (specialF === "low_crowd") rows = rows.filter((r) => r.crowding_pctile_5y !== null && r.crowding_pctile_5y <= 25.0);
    else if (specialF === "pure_etf") rows = rows.filter((r) => r.primary_etf?.has_pure_etf);

    if (kw) {
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(kw) ||
          r.code.includes(kw) ||
          (r.primary_etf?.name || "").toLowerCase().includes(kw) ||
          (r.primary_etf?.code || "").includes(kw)
      );
    }

    const dir = state.sortDir === "asc" ? 1 : -1;
    const toneRank = (t) => (t === "bull" ? 4 : t === "safe" ? 3 : t === "neutral" ? 2 : t === "warn" ? 1 : 0);
    const quadRank = (q) => (q === "领先" ? 4 : q === "改善" ? 3 : q === "走弱" ? 2 : 1);
    const getVal = (r, key) => {
      if (key === "name") return r.name;
      if (key === "action_rank") return actionPriorityRank(r.action);
      if (key === "rps20") return r.rps20 ?? -999;
      if (key === "adx") return r.matrix?.adx?.val ?? -999;
      if (key === "vol_ratio") return r.matrix?.vol_ratio?.val ?? -999;
      if (key === "rsi") return r.matrix?.rsi?.val ?? -999;
      if (key === "bbw_pctile") return r.matrix?.bbw_pctile?.val ?? 999;
      if (key === "w_trend") return r.w_bull ? 1 : 0;
      if (key === "ema_align") return toneRank(r.matrix?.ema_align?.tone);
      if (key === "macd") return toneRank(r.matrix?.macd?.tone);
      if (key === "rrg_quad") return quadRank((r.rrg_zzqz || r.rrg)?.quadrant);
      if (key === "obv") return toneRank(r.matrix?.obv?.tone);
      if (key === "kdj") {
        const first = Number(String(r.matrix?.kdj?.val || "").split("/")[0]);
        return Number.isNaN(first) ? -999 : first;
      }
      return r[key] ?? -999999;
    };
    rows.sort((a, b) => {
      const va = getVal(a, state.sortKey), vb = getVal(b, state.sortKey);
      return typeof va === "string" ? va.localeCompare(vb, "zh-CN") * dir : (va - vb) * dir;
    });
    state.filteredCodes = rows.map((r) => r.code);
    const arrow = (k) => (state.sortKey === k ? (state.sortDir === "asc" ? " ▲" : " ▼") : "");

    if (state.viewMode === "decision") {
      thead.innerHTML = `
        <tr>
          <th data-sort="name">申万一级行业${arrow("name")}</th>
          <th data-sort="action_rank">综合建议${arrow("action_rank")}</th>
          <th data-sort="regime">行情状态${arrow("regime")}</th>
          <th data-sort="total_score">四维分 / Δ5日${arrow("total_score")}</th>
          <th data-sort="checklist_pass">五步体检${arrow("checklist_pass")}</th>
          <th data-sort="pct_5d">5日 / 20日趋势${arrow("pct_5d")}</th>
          <th data-sort="crowding_pctile_5y">交易拥挤度${arrow("crowding_pctile_5y")}</th>
          <th data-sort="rr_ratio">盈亏比/止损${arrow("rr_ratio")}</th>
          <th>触发依据与防误用警示</th>
          <th>代表ETF(60日相关)</th>
        </tr>`;
      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="10" class="table-empty-cell">当前筛选条件下暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置全部筛选</button></td></tr>`;
      } else {
        tbody.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const act = r.action || { label: "中性观望", tone: "neutral", one_liner: "" };
            const sigHtml = (r.signals || []).map((s) => `<span class="sig-pill ${signalBadgeClass(s)}">${esc(s)}</span>`).join("");
            const warnHtml = (r.warnings || []).slice(0, 2).map((w) => `<span class="sig-pill ${w.level === "danger" ? "sig-danger" : "sig-warn"}" title="${esc(w.detail)}">⚠${esc(w.label)}</span>`).join("");
            const chkCls = r.checklist_pass >= 4 ? "tag-pass" : r.checklist_pass >= 3 ? "tag-warn" : "tag-fail";
            const crd = r.crowding_pctile_5y;
            const crdCls = crd !== null && crd >= 90 ? "tag-fail" : crd !== null && crd >= 75 ? "tag-warn" : crd !== null && crd <= 15 ? "tag-pass" : "tag-neutral";
            const delta = r.score_delta_5d || 0;
            const dCls = delta >= 5 ? "delta-up" : delta <= -5 ? "delta-down" : "delta-flat";
            const etf = r.primary_etf || {};
            return `
              <tr data-code="${r.code}">
                <td>
                  <div class="sector-cell">
                    <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}" title="关注/持仓星标">${isStar ? "★" : "☆"}</button>
                    <div>
                      <div class="sector-name">${esc(r.name)} <span class="sector-code">${esc(r.group)}</span></div>
                      <div class="sector-code">${r.code} · ${esc(r.resonance)}</div>
                    </div>
                  </div>
                </td>
                <td><span class="tag-mini ${actionTagClass(act)}" title="${esc(act.one_liner)}">${esc(act.label)}</span></td>
                <td><span class="tag-mini ${regimeTagClass(r.regime)}">${esc(r.regime)}</span></td>
                <td>
                  <div class="score-bar-cell">
                    <div class="score-track"><div class="score-fill" style="width:${r.total_score}%;background:${scoreBarColor(r.total_score)}"></div></div>
                    <span class="score-val">${r.total_score}</span>
                    <span class="delta-pill ${dCls}" title="较5日前边际变化">${delta >= 0 ? "+" : ""}${delta}</span>
                  </div>
                </td>
                <td><span class="tag-mini ${chkCls}">${r.checklist_pass}/5 通过</span></td>
                <td>
                  <div class="${pctClass(r.pct_5d)}" style="font-weight:700">5日 ${fmtPct(r.pct_5d, 1)}</div>
                  <div class="muted-text">20日 ${fmtPct(r.pct_20d, 1)} · 收 ${fmtPct(r.pct_chg, 2)}</div>
                </td>
                <td>
                  <span class="tag-mini ${crdCls}">${crd !== null ? Math.round(crd) + "%" : "--"} · ${esc(r.crowding_label || "")}</span>
                  <div class="muted-text">额占比 ${fmtNum(r.amount_share_pct, 2)}%</div>
                </td>
                <td><strong class="${r.rr_ratio >= 2 ? "text-info" : "muted-text"}">${fmtNum(r.rr_ratio, 2)}:1</strong><div class="muted-text">止损 -${fmtNum(r.stop_loss_pct, 1)}%</div></td>
                <td><div class="pill-list">${sigHtml}${warnHtml || (!sigHtml ? '<span class="muted-text">—</span>' : "")}</div></td>
                <td>
                  <div style="font-weight:600">${esc(etf.name || "无纯正ETF")}</div>
                  <div class="muted-text">${etf.code ? `${etf.code} · 流动:${etf.liquidity_grade}${etf.corr_60d != null ? ` · ρ=${etf.corr_60d}` : ""}` : "建议看龙头"}</div>
                </td>
              </tr>`;
          })
          .join("");
      }
    } else {
      thead.innerHTML = `
        <tr>
          <th data-sort="name">申万一级行业${arrow("name")}</th>
          <th data-sort="pct_chg">收盘${arrow("pct_chg")}</th>
          <th data-sort="w_trend">周线趋势${arrow("w_trend")}</th>
          <th data-sort="ema_align">日EMA排列${arrow("ema_align")}</th>
          <th data-sort="adx">ADX强度${arrow("adx")}</th>
          <th data-sort="macd">MACD状态${arrow("macd")}</th>
          <th data-sort="rps20">20日RPS${arrow("rps20")}</th>
          <th data-sort="rrg_quad">RRG(全指)${arrow("rrg_quad")}</th>
          <th data-sort="vol_ratio">量比${arrow("vol_ratio")}</th>
          <th data-sort="crowding_pctile_5y">拥挤度${arrow("crowding_pctile_5y")}</th>
          <th data-sort="obv">OBV状态${arrow("obv")}</th>
          <th data-sort="rsi">RSI(14)${arrow("rsi")}</th>
          <th data-sort="kdj">KDJ(K/D)${arrow("kdj")}</th>
          <th data-sort="bbw_pctile">BBW分位${arrow("bbw_pctile")}</th>
          <th data-sort="stop_loss_pct">止损幅度${arrow("stop_loss_pct")}</th>
        </tr>`;
      const toneCls = (t) => (t === "bull" ? "tag-bull" : t === "bear" ? "tag-bear" : t === "warn" ? "tag-warn" : t === "safe" ? "tag-pass" : "tag-neutral");
      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="15" class="table-empty-cell">当前筛选条件下暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置全部筛选</button></td></tr>`;
      } else {
        tbody.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const m = r.matrix || {};
            const rq = (r.rrg_zzqz || r.rrg).quadrant;
            return `
              <tr data-code="${r.code}">
                <td>
                  <div class="sector-cell">
                    <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}" title="关注/持仓星标">${isStar ? "★" : "☆"}</button>
                    <span><span class="sector-name">${esc(r.name)}</span> <span class="sector-code">${r.code}</span></span>
                  </div>
                </td>
                <td class="${pctClass(r.pct_chg)}" style="font-weight:700">${fmtPct(r.pct_chg)}</td>
                <td><span class="tag-mini ${toneCls(m.w_trend?.tone)}">${esc(m.w_trend?.text)}</span></td>
                <td><span class="tag-mini ${toneCls(m.ema_align?.tone)}">${esc(m.ema_align?.text)}</span></td>
                <td><span class="tag-mini ${toneCls(m.adx?.tone)}">${esc(m.adx?.text)}</span></td>
                <td><span class="tag-mini ${toneCls(m.macd?.tone)}">${esc(m.macd?.text)}</span></td>
                <td><span class="tag-mini ${toneCls(m.rps20?.tone)}">${fmtNum(m.rps20?.val, 0)}</span></td>
                <td><span class="tag-mini" style="background:#fff;border:1px solid ${quadColor(rq)};color:${quadColor(rq)}">${esc(rq)}</span></td>
                <td><span class="tag-mini ${toneCls(m.vol_ratio?.tone)}">${fmtNum(m.vol_ratio?.val, 2)}x</span></td>
                <td><span class="tag-mini ${toneCls(m.crowding?.tone)}">${esc(m.crowding?.text)}</span></td>
                <td><span class="tag-mini ${toneCls(m.obv?.tone)}">${esc(m.obv?.text)}</span></td>
                <td><span class="tag-mini ${toneCls(m.rsi?.tone)}">${fmtNum(m.rsi?.val, 1)}</span></td>
                <td><span class="tag-mini ${toneCls(m.kdj?.tone)}">${esc(m.kdj?.val)}</span></td>
                <td><span class="tag-mini ${toneCls(m.bbw_pctile?.tone)}">${esc(m.bbw_pctile?.text)}</span></td>
                <td><span class="tag-mini ${toneCls(m.atr_stop_pct?.tone)}">-${fmtNum(r.stop_loss_pct, 1)}%</span></td>
              </tr>`;
          })
          .join("");
      }
    }

    bindTableCommonInteractions(thead, tbody, () => {
      state.styleFilter = "all";
      if ($("filter-regime")) $("filter-regime").value = "all";
      if ($("filter-special")) $("filter-special").value = "all";
      if ($("search-sector")) $("search-sector").value = "";
      renderStyleStrip();
      renderReviewTable();
    });
  }

  // =========================================================================
  // 页面 3：📅 基本面排雷与估值 (data-page="fundamentals")
  // =========================================================================
  function renderFundKPIs() {
    const grid = $("fund-kpi-grid");
    if (!grid) return;
    const secs = state.overview.sectors || [];
    const lowVal = secs.filter((s) => s.primary_val_pctile != null && s.primary_val_pctile <= 25);
    const highVal = secs.filter((s) => s.primary_val_pctile != null && s.primary_val_pctile >= 85);
    const hotCrowd = secs.filter((s) => s.crowding_pctile_5y != null && s.crowding_pctile_5y >= 90);
    const highDiv = secs.filter((s) => (s.dividend_yield_pct || 0) >= 3.5);
    const riskWarn = secs.filter((s) => s.fund_status === "fail" || (s.forecast_neg_ratio_pct != null && s.forecast_neg_ratio_pct >= 45));

    const valDate = secs.find((s) => s.val_date)?.val_date || state.overview.meta.trade_date;
    const pledgeDate = secs.find((s) => s.pledge_date)?.pledge_date || "--";
    const fcPeriod = secs.find((s) => s.forecast_dominant_period)?.forecast_dominant_period || "近150天公告";
    const bond10y = state.overview.market_env?.macro?.bond10y_pct;
    if ($("fund-meta-dates")) {
      $("fund-meta-dates").textContent = `申万估值日：${valDate} ｜ 业绩预告主报告期：${fcPeriod} ｜ 中登质押周报：${pledgeDate} ｜ 10Y国债：${fmtNum(bond10y, 2)}%`;
    }

    grid.innerHTML = `
      <div class="kpi-card tone-pass">
        <div class="muted-label">低估值安全垫（主锚≤25%）</div>
        <div class="kpi-num">${lowVal.length} <small style="font-size:13px">个行业</small></div>
        <div class="kpi-sub">${lowVal.slice(0, 4).map((x) => x.name).join("、") || "暂无"}</div>
      </div>
      <div class="kpi-card tone-pass">
        <div class="muted-label">高股息保护（股息率≥3.5%）</div>
        <div class="kpi-num">${highDiv.length} <small style="font-size:13px">个行业</small></div>
        <div class="kpi-sub">${highDiv.slice(0, 4).map((x) => x.name).join("、") || "暂无"}</div>
      </div>
      <div class="kpi-card tone-warn">
        <div class="muted-label">高估值防杀估值（主锚≥85%）</div>
        <div class="kpi-num">${highVal.length} <small style="font-size:13px">个行业</small></div>
        <div class="kpi-sub">${highVal.slice(0, 4).map((x) => x.name).join("、") || "暂无"}</div>
      </div>
      <div class="kpi-card tone-fail">
        <div class="muted-label">交易拥挤过热（5年分位≥90%）</div>
        <div class="kpi-num">${hotCrowd.length} <small style="font-size:13px">个行业</small></div>
        <div class="kpi-sub">${hotCrowd.slice(0, 4).map((x) => x.name).join("、") || "暂无过热板块"}</div>
      </div>
      <div class="kpi-card tone-fail">
        <div class="muted-label">业绩雷区 / 重点排雷行业</div>
        <div class="kpi-num">${riskWarn.length} <small style="font-size:13px">个行业</small></div>
        <div class="kpi-sub">${riskWarn.slice(0, 4).map((x) => x.name).join("、") || "暂无集中雷区"}</div>
      </div>`;
  }

  function renderFundScatter() {
    const dom = $("fund-scatter-chart");
    if (!dom) return;
    if (!state.fundScatterChart) {
      state.fundScatterChart = echarts.init(dom);
      state.fundScatterChart.on("click", (params) => {
        if (params?.data?.code) openDetail(params.data.code);
      });
      window.addEventListener("resize", () => state.fundScatterChart && state.fundScatterChart.resize());
    }

    const secs = (state.overview.sectors || []).filter((s) => s.primary_val_pctile != null && s.crowding_pctile_5y != null);
    const pointColor = (s) => {
      if (s.fund_status === "fail" || s.crowding_pctile_5y >= 90) return "#be123c";
      if (s.primary_val_pctile <= 35 && s.crowding_pctile_5y <= 35) return "#1d4ed8";
      if (s.primary_val_pctile >= 85 || s.fund_status === "warn") return "#d97706";
      return "#0e9f6e";
    };

    state.fundScatterChart.setOption(
      {
        grid: { left: 52, right: 28, top: 24, bottom: 40 },
        tooltip: {
          trigger: "item",
          formatter: (p) => {
            const s = p.data?.sector;
            if (!s) return "";
            return `<div style="font-weight:700;margin-bottom:4px">${esc(s.name)}（${esc(s.group)}）· ${esc(s.fund_label)}</div>
              <div>主锚 ${esc(s.val_anchor)} = <b>${fmtNum(s.primary_val, s.val_anchor === "PB" ? 2 : 1)}</b>（5年分位 <b>${s.primary_val_pctile}%</b>）</div>
              <div>交易拥挤度：5年分位 <b>${s.crowding_pctile_5y}%</b>（${esc(s.crowding_label)}）</div>
              <div>股息率：${fmtNum(s.dividend_yield_pct, 2)}% ｜ 亏损股 ${s.loss_ratio_pct ?? "--"}% ｜ ST ${s.st_count ?? 0}家</div>
              <div style="color:#64748b;margin-top:3px">点击打开完整五步体检与排雷护盾</div>`;
          },
        },
        xAxis: {
          name: "主估值锚（PE或PB）近5年分位（%）← 越低越便宜",
          nameLocation: "middle",
          nameGap: 25,
          min: 0,
          max: 100,
          splitLine: { lineStyle: { color: "#e2e8f0", type: "dotted" } },
        },
        yAxis: {
          name: "交易拥挤度5年分位(%)",
          min: 0,
          max: 100,
          splitLine: { lineStyle: { color: "#e2e8f0", type: "dotted" } },
        },
        series: [
          {
            type: "scatter",
            data: secs.map((s) => ({
              value: [s.primary_val_pctile, s.crowding_pctile_5y],
              code: s.code,
              name: s.name,
              sector: s,
              symbolSize: state.styleFilter === "all" || state.styleFilter === s.group ? 13 : 8,
              itemStyle: {
                color: pointColor(s),
                opacity: state.styleFilter === "all" || state.styleFilter === s.group ? 0.92 : 0.25,
                borderColor: "#fff",
                borderWidth: 1.5,
              },
            })),
            label: { show: true, formatter: (p) => p.data.name, position: "right", distance: 4, fontSize: 11, color: "#1e293b" },
            labelLayout: { hideOverlap: true },
            markArea: {
              silent: true,
              itemStyle: { opacity: 0.42 },
              data: [
                [{ xAxis: 0, yAxis: 0, itemStyle: { color: "#eff6ff" } }, { xAxis: 35, yAxis: 35 }],
                [{ xAxis: 75, yAxis: 75, itemStyle: { color: "#fff1f2" } }, { xAxis: 100, yAxis: 100 }],
              ],
            },
            markLine: {
              silent: true,
              symbol: "none",
              lineStyle: { type: "dashed", color: "#94a3b8", width: 1 },
              data: [{ xAxis: 50 }, { yAxis: 50 }],
            },
          },
        ],
      },
      true
    );
  }

  function renderFundTable() {
    const thead = $("fund-thead");
    const tbody = $("fund-tbody");
    if (!thead || !tbody) return;

    const specialF = $("fund-filter-special")?.value || "all";
    const anchorF = $("fund-filter-anchor")?.value || "all";
    const kw = ($("fund-search")?.value || "").trim().toLowerCase();

    let rows = [...(state.overview.sectors || [])];
    if (state.styleFilter !== "all") rows = rows.filter((r) => r.group === state.styleFilter);
    if (anchorF !== "all") rows = rows.filter((r) => r.val_anchor === anchorF);

    if (specialF === "starred") rows = rows.filter((r) => state.stars.has(r.code));
    else if (specialF === "low_val") rows = rows.filter((r) => r.primary_val_pctile != null && r.primary_val_pctile <= 25);
    else if (specialF === "golden_zone") rows = rows.filter((r) => r.primary_val_pctile != null && r.primary_val_pctile <= 35 && r.crowding_pctile_5y != null && r.crowding_pctile_5y <= 35);
    else if (specialF === "high_div") rows = rows.filter((r) => (r.dividend_yield_pct || 0) >= 3.5);
    else if (specialF === "risk_only") rows = rows.filter((r) => r.fund_status !== "pass" || (r.crowding_pctile_5y || 0) >= 90);
    else if (specialF === "safe_only") rows = rows.filter((r) => r.fund_status === "pass" && (r.crowding_pctile_5y || 0) < 90);

    if (kw) {
      rows = rows.filter((r) => {
        const flagStr = (r.fund_flags || []).map((f) => f.text).join(" ");
        return r.name.toLowerCase().includes(kw) || r.code.includes(kw) || flagStr.toLowerCase().includes(kw);
      });
    }

    const dir = state.sortDir === "asc" ? 1 : -1;
    const getVal = (r, k) => {
      if (k === "name") return r.name;
      if (k === "primary_val_pctile") return r.primary_val_pctile ?? 999;
      return r[k] ?? -999999;
    };
    rows.sort((a, b) => {
      const va = getVal(a, state.sortKey), vb = getVal(b, state.sortKey);
      return typeof va === "string" ? va.localeCompare(vb, "zh-CN") * dir : (va - vb) * dir;
    });
    state.filteredCodes = rows.map((r) => r.code);
    const arrow = (k) => (state.sortKey === k ? (state.sortDir === "asc" ? " ▲" : " ▼") : "");

    thead.innerHTML = `
      <tr>
        <th data-sort="name">申万一级行业${arrow("name")}</th>
        <th data-sort="primary_val_pctile">主估值锚(5年分位)${arrow("primary_val_pctile")}</th>
        <th data-sort="pe">PE / PB${arrow("pe")}</th>
        <th data-sort="dividend_yield_pct">股息率 / 国债利差${arrow("dividend_yield_pct")}</th>
        <th data-sort="crowding_pctile_5y">交易拥挤度${arrow("crowding_pctile_5y")}</th>
        <th data-sort="forecast_neg_ratio_pct">业绩预告(喜/弱)${arrow("forecast_neg_ratio_pct")}</th>
        <th data-sort="loss_ratio_pct">亏损股占比${arrow("loss_ratio_pct")}</th>
        <th data-sort="st_ratio_pct">ST风险股${arrow("st_ratio_pct")}</th>
        <th data-sort="high_pledge_ratio_pct">高质押(≥30%)${arrow("high_pledge_ratio_pct")}</th>
        <th>排雷结论与安全垫/雷点</th>
      </tr>`;

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="table-empty-cell">当前筛选条件下暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置全部筛选</button></td></tr>`;
    } else {
      tbody.innerHTML = rows
        .map((r) => {
          const isStar = state.stars.has(r.code);
          const p = r.primary_val_pctile;
          const pColor = p == null ? "#94a3b8" : p >= 85 ? "#be123c" : p <= 25 ? "#1d4ed8" : "#64748b";
          const crd = r.crowding_pctile_5y;
          const crdCls = crd != null && crd >= 90 ? "tag-fail" : crd != null && crd >= 75 ? "tag-warn" : crd != null && crd <= 15 ? "tag-pass" : "tag-neutral";
          const fundCls = r.fund_status === "fail" ? "tag-fail" : r.fund_status === "warn" ? "tag-warn" : "tag-pass";
          const flags = (r.fund_flags || [])
            .slice(0, 2)
            .map((fl) => `<span class="sig-pill ${fl.type === "danger" ? "sig-danger" : fl.type === "warn" ? "sig-warn" : "sig-squeeze"}">${esc(fl.text)}</span>`)
            .join("");

          return `
            <tr data-code="${r.code}">
              <td>
                <div class="sector-cell">
                  <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}" title="关注/持仓星标">${isStar ? "★" : "☆"}</button>
                  <div>
                    <div class="sector-name">${esc(r.name)} <span class="sector-code">${esc(r.group)}</span></div>
                    <div class="sector-code">${r.code} · 主锚 ${esc(r.val_anchor)}</div>
                  </div>
                </div>
              </td>
              <td style="min-width:125px">
                <div><strong>${esc(r.val_anchor)} ${fmtNum(r.primary_val, r.val_anchor === "PB" ? 2 : 1)}</strong> <span class="muted-text">(${p != null ? p + "%" : "--"})</span></div>
                <div class="pct-bar-mini"><div class="pct-bar-fill" style="width:${p || 0}%;background:${pColor}"></div></div>
              </td>
              <td><div>PE ${fmtNum(r.pe, 1)}</div><div class="muted-text">PB ${fmtNum(r.pb, 2)}</div></td>
              <td>
                <div style="font-weight:700">${fmtNum(r.dividend_yield_pct, 2)}%</div>
                <div class="muted-text">${r.div_bond_spread_pct != null ? `利差 ${r.div_bond_spread_pct >= 0 ? "+" : ""}${r.div_bond_spread_pct}%` : "--"}</div>
              </td>
              <td><span class="tag-mini ${crdCls}">${crd != null ? Math.round(crd) + "%" : "--"} · ${esc(r.crowding_label || "")}</span></td>
              <td>${r.forecast_total ? `喜${r.forecast_pos}/弱${r.forecast_neg}<div class="muted-text">雷比 ${r.forecast_neg_ratio_pct != null ? Math.round(r.forecast_neg_ratio_pct) + "%" : "--"}</div>` : '<span class="muted-text">样本少</span>'}</td>
              <td><span class="${(r.loss_ratio_pct || 0) >= 30 ? "text-fail" : ""}">${r.loss_ratio_pct != null ? r.loss_ratio_pct + "%" : "--"}</span></td>
              <td><span class="${(r.st_ratio_pct || 0) >= 5 ? "text-warn" : ""}">${r.st_count ?? 0}家 (${r.st_ratio_pct ?? 0}%)</span></td>
              <td><span class="${(r.high_pledge_ratio_pct || 0) >= 5 ? "text-warn" : ""}">${r.high_pledge_count ?? 0}家 (${r.high_pledge_ratio_pct ?? 0}%)</span></td>
              <td>
                <div style="margin-bottom:3px"><span class="tag-mini ${fundCls}">${esc(r.fund_label)}</span></div>
                <div class="pill-list">${flags || '<span class="muted-text">未见显著排雷异常</span>'}</div>
              </td>
            </tr>`;
        })
        .join("");
    }

    bindTableCommonInteractions(thead, tbody, () => {
      state.styleFilter = "all";
      if ($("fund-filter-special")) $("fund-filter-special").value = "all";
      if ($("fund-filter-anchor")) $("fund-filter-anchor").value = "all";
      if ($("fund-search")) $("fund-search").value = "";
      renderStyleStrip();
      renderFundScatter();
      renderFundTable();
    });
  }

  function bindTableCommonInteractions(thead, tbody, onReset) {
    thead.querySelectorAll("th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const k = th.dataset.sort;
        if (state.sortKey === k) state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
        else {
          state.sortKey = k;
          state.sortDir = k === "name" || k === "primary_val_pctile" ? "asc" : "desc";
        }
        renderPageTable();
      });
    });
    tbody.querySelectorAll("[data-star]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleStar(btn.dataset.star);
      });
    });
    tbody.querySelectorAll("tr[data-code]").forEach((tr) => {
      tr.addEventListener("click", () => openDetail(tr.dataset.code));
    });
    const resetBtn = $("btn-reset-filters");
    if (resetBtn) resetBtn.addEventListener("click", onReset);
  }

  // =========================================================================
  // 共享组件：单行业深度下钻抽屉（五步体检 + 三模式K线 + 条件胜率 + 仓位计算器）
  // =========================================================================
  async function openDetail(code) {
    $("detail-overlay").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    try {
      let detail = state.sectorCache[code];
      if (!detail) {
        let resp = await fetch(`${state.activeDataBase}/sectors/${code}.json?t=${Date.now()}`);
        if (!resp.ok && state.activeDataBase !== "./data") {
          resp = await fetch(`./data/sectors/${code}.json?t=${Date.now()}`);
        }
        if (!resp.ok) throw new Error("行业详情文件读取失败");
        detail = await resp.json();
        state.sectorCache[code] = detail;
      }
      state.currentDetail = detail;
      const hasEtfKline = Array.isArray(detail.primary_etf_kline) && detail.primary_etf_kline.length >= 20;
      $("btn-period-etf").disabled = !hasEtfKline;
      if (state.klinePeriod === "etf" && !hasEtfKline) {
        state.klinePeriod = "daily";
        $("kline-period-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.period === "daily"));
      }
      syncKlineControlStates();
      renderDetail(detail);
    } catch (e) {
      showToast("加载行业详情失败：" + e.message);
    }
  }

  function syncKlineControlStates() {
    const mk = $("chk-markers");
    if (!mk) return;
    const isDaily = state.klinePeriod === "daily";
    mk.disabled = !isDaily;
    const lbl = mk.closest("label");
    if (lbl) {
      lbl.classList.toggle("disabled", !isDaily);
      lbl.title = isDaily ? "在指数日线上标注近1年历史买点" : "历史买点打点仅在「指数日线」视图可用";
    }
  }

  function stepDetail(offset) {
    if (!state.currentDetail) return;
    const list = state.filteredCodes.length ? state.filteredCodes : (state.overview?.sectors || []).map((x) => x.code);
    const idx = list.indexOf(state.currentDetail.summary.code);
    if (idx === -1 || !list.length) return;
    openDetail(list[(idx + offset + list.length) % list.length]);
  }

  function closeDetail() {
    if (!$("detail-overlay")) return;
    $("detail-overlay").classList.add("hidden");
    document.body.style.overflow = "";
  }

  function renderDetail(detail) {
    const s = detail.summary;
    updateDrawerStar(s.code);
    $("d-code").textContent = s.code;
    $("d-name").textContent = `${s.name}（${s.group}）`;
    $("d-regime").textContent = s.regime;
    const delta = s.score_delta_5d || 0;
    $("d-score").textContent = `四维分 ${s.total_score} (5日Δ ${delta >= 0 ? "+" : ""}${delta} · 趋${s.dim_scores.trend}/动${s.dim_scores.momentum}/量${s.dim_scores.volume}/摆${s.dim_scores.osc})`;
    const pctEl = $("d-pct");
    pctEl.textContent = `${fmtNum(s.close, 2)} (${fmtPct(s.pct_chg)})`;
    pctEl.className = "pct-big " + pctClass(s.pct_chg);

    // 抽屉顶部：💡 综合决策建议参谋卡
    const advEl = $("d-advice-banner");
    const act = s.action;
    if (advEl && act) {
      advEl.className = `advice-banner tone-${act.tone || "neutral"}`;
      const cap = state.riskCfg.total_capital || 500000;
      const riskPct = state.riskCfg.max_risk_per_trade_pct || 1.5;
      const secCapPct = state.riskCfg.max_single_sector_pct || 20;
      const stopPct = Math.max(0.5, detail.risk_panel?.stop_loss_pct || 4.0);
      const mktFactor = state.overview?.market_env?.position_factor ?? 1.0;
      const baseLimit = Math.min((cap * (riskPct / 100)) / (stopPct / 100), cap * (secCapPct / 100) * mktFactor);
      const scale = act.position_scale ?? 0;
      const recMoney = baseLimit * scale;
      const recPct = (recMoney / cap) * 100;
      const posText =
        scale > 0
          ? `${fmtMoney(recMoney)} <small style="font-size:12px">(${recPct.toFixed(1)}%仓位)</small>`
          : `暂不建仓 <small style="font-size:12px">(0%)</small>`;
      const posSub =
        scale === 1
          ? "按五步风控上限正常执行"
          : scale > 0
          ? "受限折半试错，严守止损"
          : act.code === "avoid_risk"
          ? "触发风险/空头红线，空仓回避"
          : "待满足触发条件后再建仓";

      advEl.innerHTML = `
        <div class="advice-main">
          <div class="advice-top">
            <span class="advice-rating-pill tone-${act.tone || "neutral"}">💡 综合建议：${esc(act.label)}</span>
            ${(act.constraints || []).slice(0, 3).map((c) => `<span class="tag-mini tag-warn">约束：${esc(c)}</span>`).join("")}
          </div>
          <p class="advice-text">${esc(act.one_liner)}</p>
          <div class="advice-trigger"><strong>关键触发 / 防守条件：</strong>${esc(act.trigger_condition)}</div>
        </div>
        <div class="advice-pos-box">
          <div class="muted-label">结合你账户资金的建议上限</div>
          <div class="advice-pos-val">${posText}</div>
          <div class="muted-text">${posSub}</div>
        </div>`;
      advEl.classList.remove("hidden");
    }

    const warnRow = $("d-warnings-row");
    const warns = detail.risk_panel.warnings || [];
    if (warns.length) {
      warnRow.innerHTML = warns.map((w) => `<span class="warn-chip ${w.level}" title="${esc(w.detail)}">⚠ ${esc(w.label)}：${esc(w.detail)}</span>`).join("");
      warnRow.classList.remove("hidden");
    } else {
      warnRow.classList.add("hidden");
    }

    const re = detail.regime_explain;
    $("d-regime-mask-hint").textContent = `启用：${(re.active_indicators || []).slice(0, 2).join("、")} ｜ 屏蔽：${(re.masked_indicators || [])[0] || "无"}`;
    const stIcon = { pass: "✓ 通过", warn: "△ 谨慎", fail: "✕ 未过" };
    $("d-checklist-grid").innerHTML = (detail.checklist || [])
      .map(
        (c) => `
        <div class="chk-card st-${c.status}">
          <div class="chk-card-top"><span>STEP ${c.step} · ${esc(c.name)}</span><span>${stIcon[c.status] || ""}</span></div>
          <div class="chk-card-sum">${esc(c.summary)}</div>
          <div class="chk-card-dtl">${esc(c.detail)}</div>
        </div>`
      )
      .join("");

    const rp = detail.risk_panel;
    const rrEl = $("d-rr-pill");
    rrEl.textContent = `盈亏比 ${fmtNum(rp.rr_ratio, 2)}:1 · ${rp.rr_grade}`;
    rrEl.className = "rr-pill " + (rp.rr_ratio >= 2 ? "tag-pass" : "tag-warn");
    $("d-risk-levels").innerHTML = `
      <div class="rl-item"><div class="rl-label">综合参考止损</div><div class="rl-val text-down">${fmtNum(rp.ref_stop, 2)} (-${fmtNum(rp.stop_loss_pct, 1)}%)</div></div>
      <div class="rl-item"><div class="rl-label">1.5×ATR / 结构支撑</div><div class="rl-val">${fmtNum(rp.atr_stop, 2)} / ${fmtNum(rp.struct_stop, 2)}</div></div>
      <div class="rl-item"><div class="rl-label">上方阻力 (${esc(rp.resistance_note.slice(0, 8))})</div><div class="rl-val text-up">${fmtNum(rp.resistance, 2)} (+${fmtNum(rp.upside_pct, 1)}%)</div></div>`;

    setupPositionCalculator(detail);
    renderEtfCard(detail);
    renderFundamentalCard(detail);
    renderBreadthCard(detail);
    setupBacktestPanel(detail);
    renderKlineChart();
  }

  function setupPositionCalculator(detail) {
    const sel = $("calc-target-select");
    const opts = [];
    (detail.etfs?.items || []).forEach((e, idx) => {
      if (e.price) {
        opts.push({ val: `etf_${idx}`, label: `${e.alias || e.name}(${e.code}) · 现价¥${e.price} · ATR止损-${e.atr_stop_pct}%`, price: e.price, stopPct: e.atr_stop_pct, isEtf: true });
      }
    });
    opts.push({ val: "index", label: `${detail.summary.name}指数口径 · 参考止损-${detail.risk_panel.stop_loss_pct}%`, price: null, stopPct: detail.risk_panel.stop_loss_pct, isEtf: false });
    sel._opts = opts;
    sel.innerHTML = opts.map((o) => `<option value="${o.val}">${esc(o.label)}</option>`).join("");

    $("calc-capital").value = state.riskCfg.total_capital;
    $("calc-risk-pct").value = state.riskCfg.max_risk_per_trade_pct;
    $("calc-sector-cap").value = state.riskCfg.max_single_sector_pct;
    $("calc-stop-pct").value = opts[0].stopPct || detail.risk_panel.stop_loss_pct;
    recalcPosition();
  }

  function recalcPosition() {
    const sel = $("calc-target-select");
    const chosen = (sel._opts || []).find((o) => o.val === sel.value) || { price: null, isEtf: false };
    const cap = Math.max(1000, Number($("calc-capital").value) || 500000);
    const riskPct = Math.max(0.1, Number($("calc-risk-pct").value) || 1.5);
    const secCapPct = Math.max(1, Number($("calc-sector-cap").value) || 20);
    const stopPct = Math.max(0.5, Number($("calc-stop-pct").value) || 4.0);
    const mktFactor = state.overview?.market_env?.position_factor ?? 1.0;

    const byRiskStop = (cap * (riskPct / 100.0)) / (stopPct / 100.0);
    const bySectorCap = cap * (secCapPct / 100.0);
    const byMarketFactor = bySectorCap * mktFactor;
    const finalMoney = Math.min(byRiskStop, bySectorCap, byMarketFactor);
    const finalPct = (finalMoney / cap) * 100.0;

    let binding = "单笔止损风险约束生效";
    if (finalMoney === byMarketFactor && mktFactor < 1.0 && byMarketFactor < byRiskStop) binding = `大盘环境系数(×${mktFactor})约束生效`;
    else if (finalMoney === bySectorCap && bySectorCap < byRiskStop) binding = `单行业上限(${secCapPct}%)约束生效`;

    let sharesHtml = "";
    if (chosen.isEtf && chosen.price > 0) {
      const shares = Math.floor(finalMoney / chosen.price / 100) * 100;
      sharesHtml = `<div>对应 ETF 建议上限：<strong>${shares.toLocaleString()} 份</strong>（约 ${fmtMoney(shares * chosen.price)}，按100份整数倍）</div>`;
    }

    $("calc-output").innerHTML = `
      <div class="calc-out-main">
        <span>安全买入上限</span>
        <span class="calc-money">${fmtMoney(finalMoney)} <small style="font-size:12px;color:#e2e8f0">(${finalPct.toFixed(1)}%仓位)</small></span>
      </div>
      <div class="calc-out-sub">
        ${sharesHtml}
        <div>主导约束：<strong>${binding}</strong> ｜ 触发止损最大亏 ${fmtMoney(finalMoney * (stopPct / 100.0))}</div>
        <div>对比：止损反推 ${fmtMoney(byRiskStop)} / 行业上限 ${fmtMoney(bySectorCap)} / 环境折算 ${fmtMoney(byMarketFactor)}</div>
      </div>`;
  }

  function renderEtfCard(detail) {
    const etfs = detail.etfs;
    $("d-etf-pure-tag").textContent = etfs.has_pure_etf ? "纯正行业ETF覆盖" : "⚠ 无纯正单行业ETF";
    const items = etfs.items || [];
    if (!items.length) {
      $("d-etf-list").innerHTML = `<div class="muted-text">${esc(etfs.note || "该行业暂无对应高流动性ETF")}</div>`;
      return;
    }
    $("d-etf-list").innerHTML =
      `<div class="muted-text" style="margin-bottom:7px">${esc(etfs.note)}</div>` +
      items
        .map((e, idx) => {
          const liqCls = e.liquidity_grade === "高" ? "tag-pass" : e.liquidity_grade === "中" ? "tag-neutral" : "tag-warn";
          return `
            <div class="etf-item">
              <div class="etf-top">
                <span>${esc(e.alias || e.name)} <small class="muted-text">${e.code} · ${esc(e.role)}</small></span>
                <span class="${pctClass(e.pct_chg)}">¥${fmtNum(e.price, 3)} (${fmtPct(e.pct_chg)})</span>
              </div>
              <div class="etf-meta">
                <span>20日均额 <strong>${fmtWan(e.ma20_amount_wan)}</strong> <span class="tag-mini ${liqCls}">流动性${esc(e.liquidity_grade)}</span></span>
                <span>自身趋势：<strong>${esc(e.trend_label)}</strong></span>
              </div>
              <div class="etf-meta">
                <span>对齐20日偏离 <strong>${fmtPct(e.tracking_diff_20d, 2)}</strong> ｜ 60日相关 <strong>${fmtNum(e.corr_60d, 2)}</strong></span>
                <a href="javascript:void(0)" class="text-info" data-pick-etf="etf_${idx}" style="font-weight:600;text-decoration:none">带入计算器 ↑</a>
              </div>
            </div>`;
        })
        .join("");
    $("d-etf-list").querySelectorAll("[data-pick-etf]").forEach((a) => {
      a.addEventListener("click", () => {
        const sel = $("calc-target-select");
        sel.value = a.dataset.pickEtf;
        const chosen = (sel._opts || []).find((o) => o.val === sel.value);
        if (chosen) $("calc-stop-pct").value = chosen.stopPct;
        recalcPosition();
        showToast("已将所选 ETF 价格与 ATR 止损幅度带入仓位计算器");
      });
    });
  }

  function renderFundamentalCard(detail) {
    const f = detail.fundamentals;
    const badge = $("d-fund-badge");
    badge.textContent = `${f.label} · 主锚${f.val_anchor}`;
    badge.className = "fund-pill " + (f.status === "fail" ? "tag-fail" : f.status === "warn" ? "tag-warn" : "tag-pass");
    const pctColor = (p) => (p === null ? "#94a3b8" : p >= 85 ? "#be123c" : p <= 25 ? "#1d4ed8" : "#64748b");
    const flagsHtml = (f.flags || []).map((fl) => `<div class="flag-item flag-${fl.type}">${esc(fl.text)}</div>`).join("");
    const spreadTxt = f.div_bond_spread_pct != null ? `（较10Y国债 ${f.div_bond_spread_pct >= 0 ? "+" : ""}${f.div_bond_spread_pct}%）` : "";

    $("d-fund-body").innerHTML = `
      <div class="fund-kv-grid">
        <div class="fund-kv ${f.val_anchor === "PE" ? "anchor-main" : ""}">
          <div class="rl-label">${f.val_anchor === "PE" ? "★主锚 " : ""}市盈率 PE（5年分位 ${f.pe_pctile_5y != null ? f.pe_pctile_5y + "%" : "--"}）</div>
          <div class="rl-val">${fmtNum(f.pe, 1)} <small class="muted-text">股息 ${fmtNum(f.dividend_yield_pct, 2)}%</small></div>
          <div class="pct-bar-mini"><div class="pct-bar-fill" style="width:${f.pe_pctile_5y || 0}%;background:${pctColor(f.pe_pctile_5y)}"></div></div>
        </div>
        <div class="fund-kv ${f.val_anchor === "PB" ? "anchor-main" : ""}">
          <div class="rl-label">${f.val_anchor === "PB" ? "★主锚 " : ""}市净率 PB（5年分位 ${f.pb_pctile_5y != null ? f.pb_pctile_5y + "%" : "--"}）</div>
          <div class="rl-val">${fmtNum(f.pb, 2)} <small class="muted-text">亏损股 ${f.loss_ratio_pct != null ? f.loss_ratio_pct + "%" : "--"}</small></div>
          <div class="pct-bar-mini"><div class="pct-bar-fill" style="width:${f.pb_pctile_5y || 0}%;background:${pctColor(f.pb_pctile_5y)}"></div></div>
        </div>
        <div class="fund-kv">
          <div class="rl-label">近150天业绩预告（预喜/雷区）</div>
          <div class="rl-val">${f.forecast_total ? `喜${f.forecast_pos} / 弱${f.forecast_neg} <small class="muted-text">(共${f.forecast_total}家)</small>` : "披露样本较少"}</div>
        </div>
        <div class="fund-kv">
          <div class="rl-label">ST风险股 / 高质押(≥30%)</div>
          <div class="rl-val">${f.st_count}家(${f.st_ratio_pct}%) / ${f.high_pledge_count}家(${f.high_pledge_ratio_pct}%)</div>
        </div>
      </div>
      ${spreadTxt ? `<div class="muted-text" style="margin-bottom:6px">股息率 ${fmtNum(f.dividend_yield_pct, 2)}% ${spreadTxt}</div>` : ""}
      <div class="flag-list">${flagsHtml || '<div class="muted-text">各项估值与排雷指标均处于中性正常区间。</div>'}</div>`;
  }

  function renderBreadthCard(detail) {
    const b = detail.breadth;
    const crd = b.crowding_pctile_5y;
    const crdCls = crd != null && crd >= 90 ? "tag-fail" : crd != null && crd >= 75 ? "tag-warn" : crd != null && crd <= 15 ? "tag-pass" : "tag-neutral";
    $("d-breadth-meta").innerHTML = `拥挤度 <span class="tag-mini ${crdCls}">${crd != null ? Math.round(crd) + "%" : "--"} ${esc(b.crowding_label || "")}</span>`;
    const rows = (b.top_gainers || [])
      .map(
        (st) => `
        <tr>
          <td><strong>${esc(st.name)}</strong> <span class="muted-text">${st.code}</span></td>
          <td class="${pctClass(st.pct_chg)}" style="font-weight:700">${fmtPct(st.pct_chg)}</td>
          <td>${fmtNum(st.amount_yi, 1)}亿</td>
          <td>${fmtNum(st.turnover, 1)}%</td>
        </tr>`
      )
      .join("");
    $("d-breadth-body").innerHTML = `
      <div class="breadth-bar-wrap"><div class="breadth-bar-up" style="width:${b.up_ratio_pct || 50}%"></div></div>
      <div class="breadth-stats" style="margin-bottom:6px">
        <span class="text-up">上涨 <strong>${b.up_count}</strong> (${b.up_ratio_pct ?? "--"}%)</span>
        <span class="text-down">下跌 <strong>${b.down_count}</strong></span>
        <span class="muted-text">大涨≥5%: ${b.big_up_count} ｜ 涨停: ${b.limit_up_count} ｜ 剔除ST:${b.st_count}</span>
      </div>
      <div class="muted-text">成交额 ${fmtNum(b.amount_yi, 1)}亿 ｜ 全市场占比 ${fmtNum(b.amount_share_pct, 2)}%</div>
      <table class="top-stocks-table">
        <thead><tr><th>当日领涨代表股(Top5)</th><th>涨跌幅</th><th>成交额</th><th>换手</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="muted-text">暂无成交活跃成分股数据</td></tr>'}</tbody>
      </table>`;
  }

  function setupBacktestPanel(detail) {
    const sel = $("bt-signal-select");
    const mktAll = detail.backtest?.market_benchmark?.all || detail.backtest?.market_benchmark || {};
    const sigKeys = Object.keys(mktAll);
    sel.innerHTML = sigKeys.map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join("");
    const activeMatch = (detail.summary.signals || []).find((s) => sigKeys.includes(s));
    if (activeMatch) sel.value = activeMatch;
    renderBacktestTable();
  }

  function renderBacktestTable() {
    const detail = state.currentDetail;
    if (!detail) return;
    const sig = $("bt-signal-select").value;
    const reg = state.btRegime;
    const secStat = (detail.backtest?.sector?.[reg] || detail.backtest?.sector || {})[sig] || { count: 0, horizons: {} };
    const mktStat = (detail.backtest?.market_benchmark?.[reg] || detail.backtest?.market_benchmark || {})[sig] || { count: 0, horizons: {} };
    const regLabel = reg === "tailwind" ? "仅大盘顺风(全指>EMA20)" : reg === "headwind" ? "仅大盘逆风(全指≤EMA20)" : "全部市场环境";

    const rowHtml = (label, stat) => {
      const cell = (h) =>
        h?.win_rate == null
          ? `<span class="muted-text">--</span>`
          : `<div><strong>${h.win_rate}%</strong> <small class="muted-text">${h.pl_ratio ? `赔${h.pl_ratio}` : ""}</small></div>
             <div class="${pctClass(h.avg_ret)}" style="font-size:11px">均${fmtPct(h.avg_ret, 1)} / 撤${fmtNum(h.median_mdd, 1)}%</div>`;
      return `<tr><td><strong>${label}</strong> <span class="muted-text">(n=${stat.count})</span></td><td>${cell(stat.horizons?.["5"])}</td><td>${cell(stat.horizons?.["10"])}</td><td>${cell(stat.horizons?.["20"])}</td></tr>`;
    };

    $("bt-table-wrap").innerHTML = `
      <table class="bt-table">
        <thead><tr><th>样本范围（${esc(sig)} · ${regLabel}）</th><th>5日（胜率·赔 / 均益·撤）</th><th>10日（胜率·赔 / 均益·撤）</th><th>20日（胜率·赔 / 均益·撤）</th></tr></thead>
        <tbody>${rowHtml(detail.summary.name + "本行业", secStat)}${rowHtml("全31行业大样本基准", mktStat)}</tbody>
      </table>
      <div class="muted-text" style="margin-top:6px">口径：近 ${detail.backtest.lookback_days} 交易日触发（${detail.backtest.cooldown_days} 日去重，无未来函数）；“赔”= 平均盈利÷平均亏损。</div>`;
  }

  function renderKlineChart() {
    const detail = state.currentDetail;
    if (!detail || !$("detail-kline-chart")) return;
    let bars = detail.daily_kline;
    let isEtfMode = false;
    if (state.klinePeriod === "weekly") bars = detail.weekly_kline;
    else if (state.klinePeriod === "etf" && detail.primary_etf_kline?.length) {
      bars = detail.primary_etf_kline;
      isEtfMode = true;
    }
    if (!bars || !bars.length) return;

    if (!state.klineChart) {
      state.klineChart = echarts.init($("detail-kline-chart"));
      window.addEventListener("resize", () => state.klineChart && state.klineChart.resize());
    }

    const dates = bars.map((b) => b.d);
    const ohlc = bars.map((b) => [b.o, b.c, b.l, b.h]);
    const showEma = $("chk-ema").checked;
    const showBoll = $("chk-boll").checked;
    const showLevels = $("chk-levels").checked;
    const showMarkers = $("chk-markers").checked && state.klinePeriod === "daily";

    const series = [
      {
        name: isEtfMode ? "主力ETF K线" : "指数K线",
        type: "candlestick",
        data: ohlc,
        itemStyle: { color: "#d93025", color0: "#0e9f6e", borderColor: "#d93025", borderColor0: "#0e9f6e" },
      },
    ];

    if (showLevels) {
      if (isEtfMode) {
        const pe = detail.etfs?.items?.[0];
        if (pe && pe.atr_stop) {
          series[0].markLine = {
            symbol: ["none", "none"],
            label: { position: "insideEndTop", fontSize: 11 },
            data: [{ yAxis: pe.atr_stop, name: "ETF止损", lineStyle: { color: "#0e9f6e", type: "dashed", width: 1.5 }, label: { formatter: `ETF 1.5×ATR止损 ¥${pe.atr_stop}`, color: "#0e9f6e" } }],
          };
        }
      } else {
        const rp = detail.risk_panel;
        series[0].markLine = {
          symbol: ["none", "none"],
          label: { position: "insideEndTop", fontSize: 11 },
          data: [
            { yAxis: rp.resistance, name: "阻力", lineStyle: { color: "#d93025", type: "dashed", width: 1.2 }, label: { formatter: `阻力 ${rp.resistance}`, color: "#d93025" } },
            { yAxis: rp.ref_stop, name: "止损", lineStyle: { color: "#0e9f6e", type: "dashed", width: 1.4 }, label: { formatter: `参考止损 ${rp.ref_stop}`, color: "#0e9f6e" } },
          ],
        };
      }
    }

    if (showMarkers) {
      const dateSet = new Set(dates);
      const pts = (detail.backtest?.markers || [])
        .filter((m) => dateSet.has(m.date))
        .map((m) => ({ name: m.signal, coord: [m.date, m.price], value: m.signal.slice(0, 2), itemStyle: { color: m.signal.includes("底") || m.signal.includes("超跌") ? "#0e9f6e" : "#1d4ed8" } }));
      series[0].markPoint = { symbol: "pin", symbolSize: 30, label: { fontSize: 9.5, color: "#fff" }, data: pts };
    }

    if (showEma) {
      series.push(
        { name: "EMA20", type: "line", data: bars.map((b) => b.e20), showSymbol: false, lineStyle: { width: 1.5, color: "#2563eb" } },
        { name: "EMA60", type: "line", data: bars.map((b) => b.e60), showSymbol: false, lineStyle: { width: 1.5, color: "#d97706" } }
      );
    }
    if (showBoll) {
      series.push(
        { name: "BOLL上轨", type: "line", data: bars.map((b) => b.bu), showSymbol: false, lineStyle: { width: 1, type: "dotted", color: "#94a3b8" } },
        { name: "BOLL下轨", type: "line", data: bars.map((b) => b.bl), showSymbol: false, lineStyle: { width: 1, type: "dotted", color: "#94a3b8" } }
      );
    }

    const subType = state.subChartType;
    const yAxes = [
      { scale: true, splitArea: { show: false }, splitLine: { lineStyle: { color: "#f1f5f9" } } },
      { gridIndex: 1, scale: true, splitNumber: 3, splitLine: { lineStyle: { color: "#f1f5f9" } } },
    ];
    if (subType === "vol") {
      yAxes.push({ gridIndex: 1, scale: true, show: false });
      series.push(
        { name: isEtfMode ? "成交额(万)" : "成交额(亿)", type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: bars.map((b) => ({ value: b.v, itemStyle: { color: b.c >= b.o ? "rgba(217,48,37,0.55)" : "rgba(14,159,110,0.55)" } })) },
        { name: "OBV", type: "line", xAxisIndex: 1, yAxisIndex: 2, showSymbol: false, data: bars.map((b) => b.obv), lineStyle: { width: 1.4, color: "#0f2942" } }
      );
    } else if (subType === "macd") {
      series.push(
        { name: "MACD柱", type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: bars.map((b) => ({ value: b.hist, itemStyle: { color: (b.hist || 0) >= 0 ? "#d93025" : "#0e9f6e" } })) },
        { name: "DIF", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dif), lineStyle: { width: 1.3, color: "#1d4ed8" } },
        { name: "DEA", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dea), lineStyle: { width: 1.3, color: "#d97706" } }
      );
    } else if (subType === "rsi") {
      series.push({ name: "RSI(14)", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.rsi), lineStyle: { width: 1.6, color: "#1d4ed8" }, markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#94a3b8" }, data: [{ yAxis: 70 }, { yAxis: 50 }, { yAxis: 30 }] } });
    } else if (subType === "kdj") {
      series.push(
        { name: "K", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.k), lineStyle: { width: 1.3, color: "#1d4ed8" } },
        { name: "D", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dv), lineStyle: { width: 1.3, color: "#d97706" } },
        { name: "J", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.j), lineStyle: { width: 1.1, color: "#9333ea" } }
      );
    }

    const startPct = bars.length > 100 ? Math.round(((bars.length - 100) / bars.length) * 100) : 0;
    state.klineChart.setOption(
      {
        animation: false,
        tooltip: { trigger: "axis", axisPointer: { type: "cross" } },
        axisPointer: { link: [{ xAxisIndex: "all" }] },
        grid: [
          { left: 54, right: 20, top: 18, height: "57%" },
          { left: 54, right: 20, top: "71%", height: "19%" },
        ],
        xAxis: [
          { type: "category", data: dates, boundaryGap: true, axisLine: { lineStyle: { color: "#cbd5e1" } } },
          { type: "category", gridIndex: 1, data: dates, boundaryGap: true, axisLabel: { show: false }, axisLine: { lineStyle: { color: "#cbd5e1" } } },
        ],
        yAxis: yAxes,
        dataZoom: [
          { type: "inside", xAxisIndex: [0, 1], start: startPct, end: 100 },
          { type: "slider", xAxisIndex: [0, 1], top: "92%", height: 18, start: startPct, end: 100 },
        ],
        series,
      },
      true
    );
    setTimeout(() => state.klineChart && state.klineChart.resize(), 40);
  }

  // =========================================================================
  // 0.4 秒盘中实时刷价核心（优先 /api/live，纯静态直连腾讯财经 <script charset="gbk">）
  // =========================================================================
  function loadQqBatchScript(symbols) {
    return new Promise((resolve) => {
      const sc = document.createElement("script");
      sc.charset = "gbk";
      sc.async = true;
      sc.src = "https://qt.gtimg.cn/q=" + symbols.join(",") + "&_=" + Date.now();
      const cleanup = () => { try { sc.remove(); } catch (_) {} };
      const timer = setTimeout(() => { cleanup(); resolve(false); }, 6000);
      sc.onload = () => { clearTimeout(timer); cleanup(); resolve(true); };
      sc.onerror = () => { clearTimeout(timer); cleanup(); resolve(false); };
      document.head.appendChild(sc);
    });
  }

  function parseQqVar(sym) {
    const raw = window["v_" + sym];
    if (typeof raw !== "string" || !raw.includes("~")) return null;
    const p = raw.split("~");
    if (p.length < 40) return null;
    const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
    const price = num(p[3], 0);
    const ts = p[30] || "";
    const date = ts.length >= 8 && /^\d{8}/.test(ts) ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : "";
    return {
      symbol: sym,
      name: (p[1] || "").trim(),
      code: (p[2] || "").trim(),
      price,
      open: num(p[5], price),
      high: num(p[33], price),
      low: num(p[34], price),
      pct_chg: num(p[32], 0),
      amount_wan: num(p[37], 0),
      turnover: num(p[38], 0),
      date,
    };
  }

  async function fetchDirectBrowserLive() {
    const t0 = Date.now();
    if (!state.liveUniverse) {
      const uResp = await fetch("./data/live_universe.json?t=" + Date.now());
      if (!uResp.ok) throw new Error("缺少 live_universe.json");
      state.liveUniverse = await uResp.json();
    }
    const uni = state.liveUniverse;
    const allCore = [];
    Object.values(uni.sector_core_stocks || {}).forEach((arr) => {
      arr.forEach((pair) => allCore.push(Array.isArray(pair) ? pair[0] : pair));
    });
    const uniqueSyms = Array.from(new Set([...(uni.benchmarks || []), ...(uni.etfs || []), ...allCore]));
    const chunks = [];
    for (let i = 0; i < uniqueSyms.length; i += 140) chunks.push(uniqueSyms.slice(i, i + 140));
    await Promise.all(chunks.map((ch) => loadQqBatchScript(ch)));

    const indices = {};
    let latestDate = "";
    (uni.benchmarks || []).forEach((sym) => {
      const q = parseQqVar(sym);
      if (q && q.price > 0) {
        indices[sym] = q;
        if (q.date > latestDate) latestDate = q.date;
      }
    });
    const etfs = {};
    (uni.etfs || []).forEach((sym) => {
      const q = parseQqVar(sym);
      if (q && q.price > 0) etfs[sym] = q;
    });

    const swCurrent = {};
    const sectorBreadth = {};
    let mktValid = 0, mktUp = 0, mktDown = 0, mktBigUp = 0, mktBigDown = 0;
    const seenCore = new Set();

    Object.entries(uni.sector_core_stocks || {}).forEach(([secCode, pairs]) => {
      let valid = 0, up = 0, down = 0, bigUp = 0, bigDown = 0, limitUp = 0, wSum = 0, wPctSum = 0;
      const cands = [];
      pairs.forEach((item) => {
        const sym = Array.isArray(item) ? item[0] : item;
        const w = Array.isArray(item) && item[1] > 0 ? Number(item[1]) : 1;
        const q = parseQqVar(sym);
        if (!q || q.price <= 0) return;
        valid++;
        const pct = q.pct_chg || 0;
        wSum += w;
        wPctSum += w * pct;
        if (pct > 0.01) up++;
        else if (pct < -0.01) down++;
        if (pct >= 5) bigUp++;
        if (pct <= -5) bigDown++;
        const lim = q.code.startsWith("30") || q.code.startsWith("68") ? 19.5 : 9.5;
        if (pct >= lim) limitUp++;
        cands.push({ code: q.code, name: q.name, price: Number(q.price.toFixed(2)), pct_chg: Number(pct.toFixed(2)), amount_yi: Number(((q.amount_wan || 0) / 10000).toFixed(2)), turnover: Number((q.turnover || 0).toFixed(2)) });
        if (!seenCore.has(sym)) {
          seenCore.add(sym);
          mktValid++;
          if (pct > 0.01) mktUp++;
          else if (pct < -0.01) mktDown++;
          if (pct >= 5) mktBigUp++;
          if (pct <= -5) mktBigDown++;
        }
      });
      cands.sort((a, b) => (b.pct_chg - a.pct_chg) || (b.amount_yi - a.amount_yi));
      const estPct = wSum > 0 ? Number((wPctSum / wSum).toFixed(2)) : null;
      if (estPct !== null) swCurrent[secCode] = { code: secCode, source: "direct_qq_weighted", pct_chg: estPct, close: null };
      sectorBreadth[secCode] = { sample_size: valid, up_count: up, down_count: down, up_ratio_pct: valid > 0 ? Number(((up / valid) * 100).toFixed(1)) : null, big_up_count: bigUp, big_down_count: bigDown, limit_up_count: limitUp, top_gainers: cands.slice(0, 5) };
    });

    if (Object.keys(swCurrent).length < 20) throw new Error("直连实时行情拉取不完整，请检查网络连接");
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return {
      ok: true,
      mode: "direct_browser_live",
      trade_date: latestDate,
      updated_at: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
      elapsed_ms: Date.now() - t0,
      sw_ok: Object.keys(swCurrent).length,
      indices,
      etfs,
      sw_current: swCurrent,
      sector_breadth: sectorBreadth,
      market_breadth_core: {
        sample_size: mktValid,
        up_count: mktUp,
        down_count: mktDown,
        up_ratio_pct: mktValid > 0 ? Number(((mktUp / mktValid) * 100).toFixed(1)) : null,
        big_up_count: mktBigUp,
        big_down_count: mktBigDown,
        sw_total_amount_yi: indices.sh000985?.amount_wan ? Math.round(indices.sh000985.amount_wan / 10000) : null,
      },
    };
  }

  function applyLiveSnapshot(live) {
    const ov = state.overview;
    if (!ov || !live || !live.ok) return;
    if (live.trade_date) ov.meta.trade_date = live.trade_date;
    ov.meta.generated_at = live.updated_at || ov.meta.generated_at;
    ov.meta.elapsed_sec = Number(((live.elapsed_ms || 0) / 1000).toFixed(2));
    ov.meta.is_live_mode = true;

    const idxMap = { "000001": "sh000001", "399001": "sz399001", "399006": "sz399006", "000688": "sh000688", "000985": "sh000985", "000300": "sh000300" };
    (ov.market_env?.indices || []).forEach((idx) => {
      const q = live.indices?.[idxMap[idx.code]];
      if (q && q.price > 0) {
        idx.close = Number(q.price.toFixed(2));
        idx.pct_chg = Number((q.pct_chg ?? idx.pct_chg).toFixed(2));
        if (q.date) idx.date = q.date;
      }
    });

    const mb = live.market_breadth_core;
    if (mb && mb.sample_size > 100 && ov.market_env?.breadth) {
      const b = ov.market_env.breadth;
      b.up_ratio_pct = mb.up_ratio_pct;
      b.up_count = Math.round((b.valid_stocks || mb.sample_size) * (mb.up_ratio_pct / 100));
      b.down_count = Math.max(0, (b.valid_stocks || mb.sample_size) - b.up_count);
      b.big_up_count = mb.big_up_count;
      b.big_down_count = mb.big_down_count;
      if (mb.sw_total_amount_yi && mb.sw_total_amount_yi > 500) b.total_amount_yi = mb.sw_total_amount_yi;
    }

    const swCur = live.sw_current || {};
    const sbMap = live.sector_breadth || {};
    const etfQuotes = live.etfs || {};

    (ov.sectors || []).forEach((s) => {
      if (!s._base_prev_close && s.close > 0) {
        s._base_prev_close = s.pct_chg != null ? s.close / (1 + s.pct_chg / 100) : s.close;
      }
      const cur = swCur[s.code];
      if (cur && (cur.close > 0 || cur.pct_chg !== null)) {
        if (cur.close > 0) {
          s.close = Number(cur.close.toFixed(2));
          if (cur.pct_chg != null) s.pct_chg = cur.pct_chg;
        } else if (cur.pct_chg !== null && s._base_prev_close) {
          s.pct_chg = cur.pct_chg;
          s.close = Number((s._base_prev_close * (1 + cur.pct_chg / 100)).toFixed(2));
        }
        if (live.trade_date) s.date = live.trade_date;
        if (s.ref_stop && s.ref_stop < s.close) s.stop_loss_pct = Number(((1 - s.ref_stop / s.close) * 100).toFixed(2));
        if (s.resistance && s.resistance > s.close && s.stop_loss_pct > 0) {
          s.upside_pct = Number(((s.resistance / s.close - 1) * 100).toFixed(2));
          s.rr_ratio = Number((s.upside_pct / s.stop_loss_pct).toFixed(2));
          s.rr_grade = s.rr_ratio >= 3 ? "优质(≥3:1)" : s.rr_ratio >= 2 ? "达标(≥2:1)" : "不足(<2:1)";
        }
      }
      const sb = sbMap[s.code];
      if (sb && sb.up_ratio_pct != null) {
        s.up_ratio_pct = sb.up_ratio_pct;
        s.big_up_count = sb.big_up_count;
        s.limit_up_count = sb.limit_up_count;
      }
      if (s.primary_etf?.code) {
        const sym = (s.primary_etf.code.startsWith("5") ? "sh" : "sz") + s.primary_etf.code;
        const eq = etfQuotes[sym];
        if (eq && eq.price > 0) s.primary_etf.pct_chg = Number((eq.pct_chg ?? 0).toFixed(2));
      }
    });

    (ov.style_groups || []).forEach((g) => {
      const sub = (ov.sectors || []).filter((s) => s.group === g.group && s.pct_chg != null);
      if (sub.length) g.avg_pct = Number((sub.reduce((acc, x) => acc + x.pct_chg, 0) / sub.length).toFixed(2));
    });

    const byCode = Object.fromEntries((ov.sectors || []).map((s) => [s.code, s]));
    Object.entries(state.sectorCache).forEach(([code, det]) => {
      const fresh = byCode[code];
      const cur = swCur[code];
      const sb = sbMap[code];
      if (fresh) Object.assign(det.summary, fresh);
      if (fresh && det.daily_kline?.length) {
        det.risk_panel.close = fresh.close;
        det.risk_panel.stop_loss_pct = fresh.stop_loss_pct;
        det.risk_panel.upside_pct = fresh.upside_pct;
        det.risk_panel.rr_ratio = fresh.rr_ratio;
        det.risk_panel.rr_grade = fresh.rr_grade;
        const lastBar = det.daily_kline[det.daily_kline.length - 1];
        const dt = live.trade_date || lastBar.d;
        const cVal = fresh.close;
        if (dt === lastBar.d) {
          lastBar.c = cVal;
          lastBar.h = Math.max(lastBar.h, cVal);
          lastBar.l = Math.min(lastBar.l, cVal);
          lastBar.p = fresh.pct_chg ?? lastBar.p;
          if (cur?.amount_yi) lastBar.v = cur.amount_yi;
        } else if (dt > lastBar.d) {
          det.daily_kline.push({ ...lastBar, d: dt, o: cur?.open || cVal, h: cur?.high || cVal, l: cur?.low || cVal, c: cVal, p: fresh.pct_chg ?? 0, v: cur?.amount_yi || lastBar.v });
        }
      }
      if (sb && det.breadth) {
        det.breadth.up_ratio_pct = sb.up_ratio_pct;
        det.breadth.big_up_count = sb.big_up_count;
        det.breadth.limit_up_count = sb.limit_up_count;
        if (sb.top_gainers?.length) det.breadth.top_gainers = sb.top_gainers;
      }
      (det.etfs?.items || []).forEach((e) => {
        const eq = etfQuotes[e.symbol];
        if (eq && eq.price > 0) {
          e.price = Number(eq.price.toFixed(3));
          e.pct_chg = Number((eq.pct_chg ?? e.pct_chg).toFixed(2));
          if (eq.amount_wan > 0) e.today_amount_wan = Number(eq.amount_wan.toFixed(1));
        }
      });
    });

    renderAll();
    if (state.currentDetail && !$("detail-overlay").classList.contains("hidden")) {
      renderDetail(state.currentDetail);
    }
    const h = $("meta-health");
    if (h) {
      h.textContent = `⚡实时 · ${ov.meta.elapsed_sec}s`;
      h.className = "meta-pill status-ok";
    }
  }

  // ---------------- 事件绑定：公共 + 分页 ----------------
  async function copyTextWithFallback(txt) {
    if (window.AndroidBridge && typeof window.AndroidBridge.copyText === "function") {
      try { if (window.AndroidBridge.copyText(txt)) return true; } catch (_) {}
    }
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(txt); return true; } catch (_) {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = txt;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, txt.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return !!ok;
    } catch (_) {
      return false;
    }
  }

  function bindCommonEvents() {
    on("meta-health", "click", () => {
      const m = state.overview?.meta;
      if (!m) return;
      const msg = m.is_live_mode
        ? `当前已同步至实时行情（${m.generated_at}，耗时 ${m.elapsed_sec}s），盘后深度指标保持最近收盘日基底。`
        : m.degraded_count > 0
        ? `交易日 ${m.trade_date}，共 ${m.sector_count} 行业；${m.degraded_count} 项启用本地缓存兜底。`
        : `交易日 ${m.trade_date}，全部 ${m.sector_count} 个申万一级行业、49只ETF及全市场广度采集正常（耗时 ${m.elapsed_sec}s）。`;
      showToast(msg, 5000);
    });

    // 抽屉通用控件
    on("d-star-btn", "click", () => { if (state.currentDetail) toggleStar(state.currentDetail.summary.code); });
    on("btn-prev-sector", "click", () => stepDetail(-1));
    on("btn-next-sector", "click", () => stepDetail(1));
    on("btn-close-detail", "click", closeDetail);
    on("detail-overlay", "click", (e) => { if (e.target === $("detail-overlay")) closeDetail(); });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeDetail();
        $("settings-overlay")?.classList.add("hidden");
        $("cloud-guide-overlay")?.classList.add("hidden");
      } else if ($("detail-overlay") && !$("detail-overlay").classList.contains("hidden")) {
        if (document.activeElement && ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
        if (e.key === "ArrowLeft") stepDetail(-1);
        if (e.key === "ArrowRight") stepDetail(1);
      }
    });

    window.__SW_HANDLE_BACK__ = function () {
      if ($("cloud-guide-overlay") && !$("cloud-guide-overlay").classList.contains("hidden")) { $("cloud-guide-overlay").classList.add("hidden"); return true; }
      if ($("settings-overlay") && !$("settings-overlay").classList.contains("hidden")) { $("settings-overlay").classList.add("hidden"); return true; }
      if ($("detail-overlay") && !$("detail-overlay").classList.contains("hidden")) { closeDetail(); return true; }
      return false;
    };

    on("kline-period-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn || btn.disabled) return;
      $("kline-period-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.klinePeriod = btn.dataset.period;
      syncKlineControlStates();
      renderKlineChart();
    });
    on("subchart-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("subchart-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.subChartType = btn.dataset.sub;
      renderKlineChart();
    });
    ["chk-ema", "chk-boll", "chk-levels", "chk-markers"].forEach((id) => on(id, "change", renderKlineChart));

    on("bt-regime-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("bt-regime-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.btRegime = btn.dataset.btRegime;
      renderBacktestTable();
    });
    on("bt-signal-select", "change", renderBacktestTable);

    on("calc-target-select", "change", () => {
      const sel = $("calc-target-select");
      const chosen = (sel._opts || []).find((o) => o.val === sel.value);
      if (chosen) $("calc-stop-pct").value = chosen.stopPct;
      recalcPosition();
    });
    ["calc-capital", "calc-risk-pct", "calc-sector-cap", "calc-stop-pct"].forEach((id) => {
      on(id, "input", recalcPosition);
      on(id, "blur", () => {
        const el = $(id);
        const v = Number(el.value);
        if (id === "calc-capital" && (!v || v < 1000)) el.value = state.riskCfg.total_capital;
        if (id === "calc-risk-pct" && (!v || v < 0.1 || v > 10)) el.value = state.riskCfg.max_risk_per_trade_pct;
        if (id === "calc-sector-cap" && (!v || v < 1 || v > 100)) el.value = state.riskCfg.max_single_sector_pct;
        if (id === "calc-stop-pct" && (!v || v < 0.5 || v > 30)) el.value = state.currentDetail?.risk_panel?.stop_loss_pct || 4.0;
        recalcPosition();
      });
    });

    // 设置弹窗
    on("btn-open-settings", "click", () => {
      $("set-capital").value = state.riskCfg.total_capital;
      $("set-risk-pct").value = state.riskCfg.max_risk_per_trade_pct;
      $("set-sector-cap").value = state.riskCfg.max_single_sector_pct;
      try { $("set-gh-token").value = localStorage.getItem(GH_TOKEN_KEY) || ""; } catch (_) {}
      $("settings-overlay").classList.remove("hidden");
    });
    on("btn-close-settings", "click", () => $("settings-overlay").classList.add("hidden"));
    on("settings-overlay", "click", (e) => { if (e.target === $("settings-overlay")) $("settings-overlay").classList.add("hidden"); });
    on("btn-clear-token", "click", () => {
      $("set-gh-token").value = "";
      try { localStorage.removeItem(GH_TOKEN_KEY); } catch (_) {}
      showToast("已清除本机保存的 GitHub 令牌");
    });
    on("btn-reset-settings", "click", () => {
      const d = state.overview?.risk_defaults || {};
      $("set-capital").value = d.total_capital ?? 500000;
      $("set-risk-pct").value = d.max_risk_per_trade_pct ?? 1.5;
      $("set-sector-cap").value = d.max_single_sector_pct ?? 20.0;
    });
    on("set-gh-token", "keydown", (e) => { if (e.key === "Enter") $("btn-save-settings")?.click(); });
    on("btn-save-settings", "click", () => {
      saveRiskCfg({
        total_capital: Math.max(10000, Number($("set-capital").value) || 500000),
        max_risk_per_trade_pct: Math.max(0.2, Number($("set-risk-pct").value) || 1.5),
        max_single_sector_pct: Math.max(5, Number($("set-sector-cap").value) || 20),
      });
      const tk = ($("set-gh-token").value || "").trim();
      try {
        if (tk) localStorage.setItem(GH_TOKEN_KEY, tk);
        else localStorage.removeItem(GH_TOKEN_KEY);
      } catch (_) {}
      $("settings-overlay").classList.add("hidden");
      if (state.currentDetail) setupPositionCalculator(state.currentDetail);
      showToast("账户级风控参数已保存（跨三页自动同步生效）");
    });
    on("btn-close-cloud-guide", "click", () => $("cloud-guide-overlay").classList.add("hidden"));
    on("cloud-guide-overlay", "click", (e) => { if (e.target === $("cloud-guide-overlay")) $("cloud-guide-overlay").classList.add("hidden"); });
    on("btn-guide-open-token", "click", () => {
      $("cloud-guide-overlay").classList.add("hidden");
      $("btn-open-settings")?.click();
      setTimeout(() => $("set-gh-token")?.focus(), 100);
    });
  }

  function bindPageEvents() {
    // 1. 盘中实时页事件
    on("live-filter-special", "change", renderLiveTable);
    on("live-search", "input", renderLiveTable);
    on("btn-refresh-data", "click", async () => {
      const btn = $("btn-refresh-data");
      btn.disabled = true;
      btn.textContent = "秒刷中...";
      const host = window.location.hostname || "";
      const tryEdgeApi = !host.endsWith("github.io") && host !== "appassets.androidplatform.net";
      if (tryEdgeApi) {
        try {
          const liveResp = await fetch("./api/live?t=" + Date.now(), { cache: "no-store" });
          const ctype = liveResp.headers.get("content-type") || "";
          if (liveResp.ok && ctype.includes("application/json")) {
            const live = await liveResp.json();
            if (live && live.ok) {
              applyLiveSnapshot(live);
              const sec = ((live.elapsed_ms || 0) / 1000).toFixed(1);
              showToast(`⚡ 实时行情已刷新（耗时 ${sec}s）· ${live.updated_at}（6指数/31行业/49ETF/768权重股）`, 4500);
              btn.disabled = false;
              btn.textContent = "↻ 立即更新";
              return;
            }
          }
        } catch (_) {}
      }

      try {
        const directLive = await fetchDirectBrowserLive();
        if (directLive && directLive.ok) {
          applyLiveSnapshot(directLive);
          const sec = ((directLive.elapsed_ms || 0) / 1000).toFixed(1);
          showToast(`⚡ 国内直连实时行情已刷新（耗时 ${sec}s）· ${directLive.updated_at}（6指数/31行业/49ETF/768权重股）`, 4500);
          btn.disabled = false;
          btn.textContent = "↻ 立即更新";
          return;
        }
      } catch (e) {
        showToast("实时行情直连失败：" + e.message, 4500);
      }
      btn.disabled = false;
      btn.textContent = "↻ 立即更新";
    });

    // 2. 盘后复盘页事件
    on("btn-copy-brief", "click", async () => {
      const txt = state.overview?.daily_brief?.copy_text || "";
      if (!txt) return;
      const ok = await copyTextWithFallback(txt);
      showToast(ok ? "已复制今日3句话盘后简报，可直接粘贴到笔记或群聊" : "复制失败，请手动选中复制");
    });
    on("rrg-freq-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("rrg-freq-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.rrgFreq = btn.dataset.freq;
      renderRRG();
      if (state.rrgFocusedCode) renderRRGFocus(state.rrgFocusedCode);
    });
    on("rrg-bench-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("rrg-bench-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.rrgBench = btn.dataset.bench;
      renderRRG();
      if (state.rrgFocusedCode) renderRRGFocus(state.rrgFocusedCode);
    });
    on("rrg-filter-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("rrg-filter-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.rrgFilter = btn.dataset.rrg;
      renderRRG();
    });
    on("rrg-show-all-tails", "change", (e) => { state.rrgShowAllTails = e.target.checked; renderRRG(); });
    on("view-mode-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("view-mode-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.viewMode = btn.dataset.view;
      const decisionCols = new Set(["name", "action_rank", "regime", "total_score", "checklist_pass", "pct_5d", "crowding_pctile_5y", "rr_ratio"]);
      const matrixCols = new Set(["name", "pct_chg", "w_trend", "ema_align", "adx", "macd", "rps20", "rrg_quad", "vol_ratio", "crowding_pctile_5y", "obv", "rsi", "kdj", "bbw_pctile", "stop_loss_pct"]);
      const allowed = state.viewMode === "decision" ? decisionCols : matrixCols;
      if (!allowed.has(state.sortKey)) {
        state.sortKey = state.viewMode === "decision" ? "total_score" : "pct_chg";
        state.sortDir = "desc";
      }
      renderReviewTable();
    });
    on("filter-regime", "change", renderReviewTable);
    on("filter-special", "change", renderReviewTable);
    on("search-sector", "input", renderReviewTable);

    // 3. 基本面排雷页事件
    on("fund-filter-special", "change", renderFundTable);
    on("fund-filter-anchor", "change", renderFundTable);
    on("fund-search", "input", renderFundTable);
  }

  document.addEventListener("DOMContentLoaded", init);
})();
