/* 金十数据风格（v3.0）· 申万一级行业技术分析与ETF择时双端交互引擎 */
(function () {
  "use strict";

  const PAGE = document.body.dataset.page || "live";
  const STORAGE_KEY = "sw_sector_radar_risk_cfg_v1";
  const STAR_KEY = "sw_sector_radar_stars_v1";
  const GH_TOKEN_KEY = "sw_sector_radar_gh_token_v1";
  const CACHED_OV_KEY = "sw_sector_radar_cached_overview_v1";
  const LAST_LIVE_KEY = "sw_sector_radar_last_live_v1";
  const AUTO_REFRESH_KEY = "sw_sector_radar_auto_refresh_sec_v1";
  const AUTO_REFRESH_STEPS = [15, 30, 60, 0];
  const REMOTE_DATA_MIRRORS = [
    "https://dsbsbb1234.github.io/sw-sector-radar/data",
    "https://gcore.jsdelivr.net/gh/dsbsbb1234/sw-sector-radar@main/web/data",
    "https://fastly.jsdelivr.net/gh/dsbsbb1234/sw-sector-radar@main/web/data",
  ];

  const state = {
    page: PAGE,
    overview: null,
    baseGeneratedAt: "",
    lastLive: null,
    activeDataBase: "./data",
    liveUniverse: null,
    sectorCache: {},
    indexCache: {},
    minuteCache: {},
    detailMode: "sector", // sector | index
    lastOpenedMode: "sector",
    currentIndexDetail: null,
    autoRefreshSec: 15,
    autoTimerId: null,
    isRefreshing: false,
    cfExpanded: false,
    capitalData: null,
    cfWindow: 60, // 20 | 60 | 120 | 250 | 0(all) | -1(custom date range)
    cfStartDate: "",
    cfEndDate: "",
    cfBroadMode: "share", // share | amt | vr | spread
    cfMarginMode: "bal", // bal | vr
    cfTierFilter: "all",
    cfBroadChart: null,
    cfMarginChart: null,
    viewMode: "decision", // decision | matrix
    styleFilter: "all",
    sortKey: PAGE === "live" ? "pct_chg" : PAGE === "fundamentals" ? "primary_val_pctile" : "total_score",
    sortDir: PAGE === "fundamentals" ? "asc" : "desc",
    filteredCodes: [],
    liveSideTab: "top_up", // top_up | top_down | stars
    radarTab: "action_buy", // action_buy | watch_squeeze | left_watch | avoid_risk
    fundSideTab: "risks", // risks | safe
    detailTab: "exec", // exec | check | bt | fund
    rrgFreq: "weekly",
    rrgTailLen: 6,
    rrgBench: "zzqz",
    rrgFilter: "all",
    rrgShowAllTails: false,
    rrgFocusedCode: null,
    rrgChart: null,
    fundScatterChart: null,
    klineChart: null,
    currentDetail: null,
    klinePeriod: "daily",
    klineWin: 66, // 22 | 66 | 130 | 250 | 0(all) | -1(custom date range)
    klineStartDate: "",
    klineEndDate: "",
    subChartType: "vol",
    btRegime: "all",
    stars: new Set(),
    riskCfg: { total_capital: 500000, max_risk_per_trade_pct: 1.5, max_single_sector_pct: 20.0 },
  };

  // ---------------- 公共工具 ----------------
  const $ = (id) => document.getElementById(id);
  const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  function fmtNum(v, digits = 2, suffix = "") {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    return Number(v).toFixed(digits) + suffix;
  }
  function fmtPct(v, digits = 2, signed = true) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    const n = Number(v);
    return `${signed && n > 0 ? "+" : ""}${n.toFixed(digits)}%`;
  }
  function pctClass(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "";
    const n = Number(v);
    return n > 0.001 ? "text-up" : n < -0.001 ? "text-down" : "";
  }
  function chgPillHtml(v, digits = 2) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return `<span class="chg-pill flat">--</span>`;
    const n = Number(v);
    const cls = n > 0.001 ? "up" : n < -0.001 ? "down" : "flat";
    return `<span class="chg-pill ${cls}">${fmtPct(n, digits)}</span>`;
  }
  function fmtMoney(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    return "¥" + Math.round(Number(v)).toLocaleString("zh-CN");
  }
  function fmtWan(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
    const n = Number(v);
    return n >= 10000 ? (n / 10000).toFixed(2) + "亿" : Math.round(n) + "万";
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
    const base = { total_capital: defaults?.total_capital ?? 500000, max_risk_per_trade_pct: defaults?.max_risk_per_trade_pct ?? 1.5, max_single_sector_pct: defaults?.max_single_sector_pct ?? 20.0 };
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && typeof saved === "object") return { ...base, ...saved };
    } catch (_) {}
    return base;
  }
  function saveRiskCfg(cfg) {
    state.riskCfg = cfg;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg)); } catch (_) {}
  }
  function loadStars() {
    try { const arr = JSON.parse(localStorage.getItem(STAR_KEY) || "[]"); if (Array.isArray(arr)) return new Set(arr); } catch (_) {}
    return new Set();
  }
  function toggleStar(code) {
    if (state.stars.has(code)) state.stars.delete(code);
    else state.stars.add(code);
    try { localStorage.setItem(STAR_KEY, JSON.stringify([...state.stars])); } catch (_) {}
    renderStyleStrip();
    renderPageTable();
    if (state.page === "live") renderLiveSideFeed();
    if (state.currentDetail && state.currentDetail.summary.code === code) updateDrawerStar(code);
  }
  function updateDrawerStar(code) {
    const btn = $("d-star-btn");
    if (!btn) return;
    const isStar = state.stars.has(code);
    btn.textContent = isStar ? "★" : "☆";
    btn.classList.toggle("starred", isStar);
  }

  function actionTagClass(action) {
    const t = action?.tone || "neutral";
    return t === "pass" ? "tag-pass" : t === "warn" ? "tag-warn" : t === "fail" ? "tag-fail" : t === "info" ? "tag-info" : "tag-neutral";
  }
  function actionPriorityRank(action) {
    const c = action?.code || "neutral_wait";
    return c === "strong_buy" ? 5 : c === "cautious_buy" ? 4 : c === "watch_trigger" ? 3 : c === "neutral_wait" ? 2 : 1;
  }
  function regimeTagClass(regime) {
    return regime === "单边上升" ? "tag-bull" : regime === "缩量变盘前夕" ? "tag-pass" : regime === "区间震荡" ? "tag-warn" : regime === "底部筑底预警" ? "tag-neutral" : "tag-bear";
  }
  function signalBadgeClass(sig) {
    if (sig.includes("买点") || sig.includes("突破")) return "sig-buy";
    if (sig.includes("蓄势")) return "sig-squeeze";
    if (sig.includes("背离预警") || sig.includes("超跌")) return "sig-bottom";
    return "sig-warn";
  }
  function quadColor(q) {
    return q === "领先" ? "#e84545" : q === "改善" ? "#2962ff" : q === "走弱" ? "#d97706" : "#16a34a";
  }
  function getSectorRrg(s) {
    return state.rrgBench === "zzqz" && s.rrg_zzqz ? s.rrg_zzqz : s.rrg;
  }
  function getRrgTail(r) {
    if (!r) return [];
    const raw = state.rrgFreq === "daily" && Array.isArray(r.daily_tail) && r.daily_tail.length ? r.daily_tail : r.tail || [];
    const n = Math.max(2, Number(state.rrgTailLen) || (state.rrgFreq === "daily" ? 10 : 6));
    return raw.slice(-n);
  }

  function parseTs(str) {
    if (!str) return 0;
    const t = Date.parse(String(str).trim().replace(" ", "T"));
    return Number.isFinite(t) ? t : 0;
  }

  function loadSavedLive() {
    try {
      const saved = JSON.parse(localStorage.getItem(LAST_LIVE_KEY) || "null");
      if (saved && saved.ok && saved.updated_at) return saved;
    } catch (_) {}
    return null;
  }

  function saveLiveToStorage(live) {
    if (!live || !live.ok || !live.updated_at) return;
    try {
      const prev = loadSavedLive();
      if (!prev || parseTs(live.updated_at) >= parseTs(prev.updated_at)) {
        localStorage.setItem(LAST_LIVE_KEY, JSON.stringify(live));
      }
    } catch (_) {}
  }

  function replaySavedLiveIfNewer() {
    const savedLive = loadSavedLive();
    if (!savedLive || !state.overview) return false;
    const baseTs = parseTs(state.baseGeneratedAt || state.overview?.meta?.generated_at);
    const liveTs = parseTs(savedLive.updated_at);
    const baseDate = state.overview?.meta?.trade_date || "";
    const liveDate = savedLive.trade_date || "";
    // 严格单调递增：只要最近一次实时快照晚于当前盘后基底且交易日不落后，自动回放，绝不退回旧数据
    if (liveTs > baseTs && (!baseDate || !liveDate || liveDate >= baseDate)) {
      state.lastLive = savedLive;
      applyLiveSnapshot(savedLive, { persist: false, skipRender: true });
      return true;
    }
    return false;
  }

  function calcSectorBudget(stopLossPct, posScale) {
    const cap = state.riskCfg.total_capital || 500000;
    const riskPct = state.riskCfg.max_risk_per_trade_pct || 1.5;
    const secCapPct = state.riskCfg.max_single_sector_pct || 20;
    const mktFactor = state.overview?.market_env?.position_factor ?? 1.0;
    const stopP = Math.max(0.5, Number(stopLossPct) || 4.0);
    const byStop = (cap * (riskPct / 100)) / (stopP / 100);
    const byCap = cap * (secCapPct / 100) * mktFactor;
    const baseLimit = Math.min(byStop, byCap);
    const scale = posScale == null ? 1 : posScale;
    const money = baseLimit * scale;
    return {
      cap,
      maxLossMoney: cap * (riskPct / 100),
      sectorEnvCap: byCap,
      money,
      pct: (money / cap) * 100,
    };
  }

  // ---------------- 初始化（0ms本地缓存瞬出 + 严格单调不回退） ----------------
  async function init() {
    state.stars = loadStars();
    state.autoRefreshSec = loadAutoRefreshSec();
    bindCommonEvents();
    bindPageEvents();
    updateAutoRefreshChip();

    let instantRendered = false;
    try {
      const cached = JSON.parse(localStorage.getItem(CACHED_OV_KEY) || "null");
      if (cached?.meta?.generated_at && Array.isArray(cached.sectors)) {
        state.overview = cached;
        state.baseGeneratedAt = cached.meta.generated_at;
        state.riskCfg = loadRiskCfg(cached.risk_defaults);
        replaySavedLiveIfNewer();
        renderAll();
        instantRendered = true;
      }
    } catch (_) {}

    try {
      const resp = await fetch("./data/overview.json?t=" + Date.now());
      if (!resp.ok) throw new Error("无法加载 overview.json");
      const bundled = await resp.json();
      const bundledTs = parseTs(bundled?.meta?.generated_at);
      const currentBaseTs = parseTs(state.baseGeneratedAt);
      if (!instantRendered || bundledTs > currentBaseTs) {
        state.overview = bundled;
        state.baseGeneratedAt = bundled?.meta?.generated_at || "";
        state.riskCfg = loadRiskCfg(bundled.risk_defaults);
        try { localStorage.setItem(CACHED_OV_KEY, JSON.stringify(bundled)); } catch (_) {}
        replaySavedLiveIfNewer();
        renderAll();
      }
      syncNewerDailySnapshotInBackground();
      setupAutoRefreshEngine();

      if (window.location.hash === "#setup-token") {
        openSettingsModal();
        try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch (_) {}
        setTimeout(() => $("set-gh-token")?.focus(), 120);
      }
    } catch (err) {
      if (!instantRendered) showToast("数据加载失败：" + err.message, 6000);
    }
  }

  async function syncNewerDailySnapshotInBackground() {
    const host = window.location.hostname || "";
    if (host === "127.0.0.1" || host === "localhost" || host === "") return;
    const curBaseTs = parseTs(state.baseGeneratedAt || state.overview?.meta?.generated_at);
    let bestFresh = null, bestBase = "", bestTs = curBaseTs;
    for (const base of REMOTE_DATA_MIRRORS) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        const r = await fetch(`${base}/overview.json?t=${Date.now()}`, { signal: ctrl.signal, cache: "no-store" });
        clearTimeout(timer);
        if (!r.ok) continue;
        const fresh = await r.json();
        const fTs = parseTs(fresh?.meta?.generated_at);
        if (fTs > bestTs) { bestTs = fTs; bestFresh = fresh; bestBase = base; }
      } catch (_) {}
    }
    if (bestFresh) {
      state.activeDataBase = bestBase;
      state.sectorCache = {};
      state.overview = bestFresh;
      state.baseGeneratedAt = bestFresh.meta.generated_at;
      try { localStorage.setItem(CACHED_OV_KEY, JSON.stringify(bestFresh)); } catch (_) {}
      replaySavedLiveIfNewer();
      renderAll();
      showToast(`已同步最新盘后数据：${bestFresh.meta.trade_date}`, 3000);
    }
  }

  function renderAll() {
    renderHeader();
    renderStyleStrip();
    if (state.page === "live") {
      renderTickerStrip();
      renderLiveSideSummary();
      renderLiveSideFeed();
      renderLiveTable();
    } else if (state.page === "review") {
      renderReviewMarketEnv();
      renderDailyBrief();
      renderRadarTabs();
      renderRRG();
      renderReviewTable();
    } else if (state.page === "capital") {
      loadAndRenderCapitalPage();
    } else if (state.page === "fundamentals") {
      renderFundKPIs();
      renderFundSideFeed();
      renderFundScatter();
      renderFundTable();
    }
  }

  function renderPageTable() {
    if (state.page === "live") renderLiveTable();
    else if (state.page === "review") renderReviewTable();
    else if (state.page === "fundamentals") renderFundTable();
  }

  // ---------------- 公共顶栏与单行风格胶囊 ----------------
  function renderHeader() {
    const m = state.overview.meta;
    if ($("meta-trade-date")) {
      $("meta-trade-date").textContent =
        state.page === "fundamentals"
          ? `估值日 ${state.overview.sectors?.[0]?.val_date || m.trade_date || "--"}`
          : `${m.trade_date || "--"}`;
    }
    if ($("meta-pledge-date")) {
      const pd = state.overview.sectors?.find((s) => s.pledge_date)?.pledge_date || "--";
      $("meta-pledge-date").textContent = `质押 ${pd}`;
    }
    const chip = $("meta-health");
    const htxt = $("meta-health-text");
    if (chip && htxt) {
      if (m.is_live_mode) {
        chip.classList.remove("warn");
        htxt.textContent = `⚡实时 ${(m.generated_at || "").slice(11, 16)}`;
      } else if (m.degraded_count > 0) {
        chip.classList.add("warn");
        htxt.textContent = `缓存(${m.degraded_count})`;
      } else {
        chip.classList.remove("warn");
        htxt.textContent = state.page === "live" ? `${(m.generated_at || "").slice(11, 16)}` : `31行业正常`;
      }
    }
    if ($("live-updated-sub")) {
      $("live-updated-sub").textContent = m.is_live_mode
        ? `⚡实时 ${(m.generated_at || "").slice(5, 19)}`
        : `快照 ${(m.generated_at || "").slice(5, 16)} · 点更新0.4s直连`;
    }
    if ($("footer-build-info")) {
      $("footer-build-info").textContent = `最新数据：${m.generated_at} · v4.2.4`;
    }
  }

  // ---------------- 克制单行用途提示条（默认1行不撑版面，点一下就地展开详情） ----------------
  function setHintStrip(id, shortText, fullText) {
    const el = $(id);
    if (!el) return;
    el.dataset.short = shortText || "";
    el.dataset.full = fullText || shortText || "";
    const expanded = el.classList.contains("expanded");
    const txt = expanded ? el.dataset.full : el.dataset.short;
    if (!txt) { el.innerHTML = ""; return; }
    const hasMore = el.dataset.full && el.dataset.full !== el.dataset.short;
    el.innerHTML = `<span class="hint-text">💡 ${esc(txt)}</span>${hasMore ? `<span class="hint-toggle">${expanded ? "收起 ▴" : "说明 ▾"}</span>` : ""}`;
  }

  // ---------------- 全站统一风格自定义浮动下拉菜单（彻底替换丑陋的原生 select 弹窗） ----------------
  const SELECT_OPTION_HINTS = {
    "cf-tier-filter": {
      all: "对比三梯队全部宽基与A500对照，全局看资金流向",
      big: "国家队护盘第一主阵地，放量优先看是否托底",
      mid: "检验护盘是否扩散至中小盘（A500作对照）",
      gem: "高弹性成长温度计，放量代表风险偏好回升",
    },
    "live-filter-special": {
      all: "展示全部31个申万一级行业实时行情",
      starred: "仅盯盘你点击星标收藏的重点行业",
      action_buy: "直出已触发右侧买点或政策底超跌的建议行业",
      up_only: "只看当前翻红走强板块，快速聚焦领涨主线",
      rr_ok: "上方阻力空间 ≥ 2倍下方止损，赔率达标才出手",
      pure_etf: "剔除无纯正ETF行业，确保场内一键可买",
    },
    "filter-regime": {
      all: "不限趋势状态，浏览全部31个行业",
      "单边上升": "周日均线多头排列，适合等缩量回踩低吸",
      "缩量变盘前夕": "布林带极度压缩蓄势，放入自选盯放量突破",
      "区间震荡": "无单边趋势，仅看箱体下轨低吸/上轨兑现",
      "底部筑底预警": "下跌动能减速现底背离，须等站稳EMA20确认",
      "弱势下跌": "周日空头压制，破位段回避、跌透出清转观察",
    },
    "filter-special": {
      all: "显示所有行业",
      starred: "仅查看自选星标行业",
      action_buy: "优先关注可配或轻仓试错（唯一可建仓池）",
      watch_only: "蓄势待突破/底背离/趋势等回踩/超跌观察池",
      no_avoid: "过滤掉过热追高、排雷警示与空头破位行业",
      pass4: "五步体检通过 ≥4项，趋势/估值/赔率均较健康",
      rr2: "盈亏比 ≥2:1，具备良好风险收益比",
      low_crowd: "成交额占比处于5年30%低位，冷门筹码干净",
      pure_etf: "具备纯正行业ETF，减少实盘跟踪误差",
    },
    "fund-filter-special": {
      all: "展示全部31个行业估值与排雷全景",
      starred: "仅查看自选星标行业",
      low_val: "主估值锚处于近5年25%以下低位，安全垫厚",
      golden_zone: "低估值(≤35%)且低拥挤(≤35%)的冷门黄金区",
      high_div: "股息率≥3.5%，具备较强红利防守保护",
      fund_risk: "触发估值过热/ST/预亏/高质押红黄灯，需规避",
    },
    "fund-filter-anchor": {
      all: "按行业属性自动匹配最佳主估值锚",
      PB: "周期与金融重资产看PB+股息，防底部高PE误判",
      PE: "消费/科技/医药盈利驱动看PE历史分位",
    },
    "bt-signal-select": {
      "主升回踩买点": "上升趋势缩量回踩EMA20企稳收阳（右侧主流）",
      "放量突破买点": "放量站上近20日高点（需警惕次日冲高回落）",
      "缩量变盘突破": "布林带极度压缩后放量突破上轨",
      "底部背离预警": "价格新低但MACD/RSI抬升（须等右侧站稳）",
      "超跌均值回归": "BIAS20≤-6%急跌低位拐头（2-6周反转高胜率）",
    },
  };

  let activeCSelect = null;
  function closeAllCSelects() {
    if (!activeCSelect) return;
    activeCSelect.wrap.classList.remove("open");
    activeCSelect.menu.classList.remove("open");
    activeCSelect = null;
  }
  function syncCustomSelect(sel) {
    if (!sel || !sel._cs) return;
    const { labelEl, menu } = sel._cs;
    const opts = Array.from(sel.options);
    const cur = opts.find((o) => o.value === sel.value) || opts[0];
    if (labelEl) labelEl.textContent = cur ? cur.textContent : "--";
    const hintDict = SELECT_OPTION_HINTS[sel.id] || {};
    menu.innerHTML = opts
      .map((o) => {
        const desc = o.dataset.desc || hintDict[o.value] || "";
        const isSel = o.value === sel.value;
        return `<button type="button" class="cselect-opt ${isSel ? "selected" : ""}" data-val="${esc(o.value)}">
          <span class="cselect-opt-main">
            <span class="cselect-opt-title">${esc(o.textContent)}</span>
            ${desc ? `<span class="cselect-opt-desc">${esc(desc)}</span>` : ""}
          </span>
          ${isSel ? `<span class="cselect-opt-check">✓</span>` : ""}
        </button>`;
      })
      .join("");
    menu.querySelectorAll(".cselect-opt").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const nv = btn.dataset.val;
        if (sel.value !== nv) {
          sel.value = nv;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        }
        syncCustomSelect(sel);
        closeAllCSelects();
      });
    });
  }
  function initCustomSelects() {
    document.querySelectorAll("select.select-ctrl").forEach((sel) => {
      if (sel._cs) { syncCustomSelect(sel); return; }
      const wrap = document.createElement("div");
      wrap.className = "cselect-wrap" + (sel.classList.contains("full") ? " full" : "");
      sel.parentNode.insertBefore(wrap, sel);
      wrap.appendChild(sel);
      sel.classList.add("cselect-native");
      sel.tabIndex = -1;

      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "cselect-trigger";
      trigger.innerHTML = `<span class="cselect-label">--</span><svg class="cselect-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
      wrap.appendChild(trigger);

      const menu = document.createElement("div");
      menu.className = "cselect-menu";
      document.body.appendChild(menu);

      sel._cs = { wrap, trigger, labelEl: trigger.querySelector(".cselect-label"), menu };
      syncCustomSelect(sel);

      trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        const wasOpen = wrap.classList.contains("open");
        closeAllCSelects();
        if (wasOpen) return;
        syncCustomSelect(sel);
        const rect = trigger.getBoundingClientRect();
        menu.classList.add("open");
        wrap.classList.add("open");
        const mw = Math.max(rect.width, 224);
        const left = Math.min(window.innerWidth - mw - 10, Math.max(8, rect.left));
        const mh = Math.min(menu.scrollHeight || 240, 290);
        const spaceBelow = window.innerHeight - rect.bottom - 12;
        const top = spaceBelow >= mh || spaceBelow >= rect.top ? rect.bottom + 4 : Math.max(8, rect.top - mh - 4);
        menu.style.width = `${mw}px`;
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        activeCSelect = { wrap, menu };
      });
    });
    if (!window.__SW_CS_BOUND__) {
      window.__SW_CS_BOUND__ = true;
      document.addEventListener("click", closeAllCSelects);
      window.addEventListener("scroll", closeAllCSelects, true);
      window.addEventListener("resize", closeAllCSelects);
    }
  }

  // =========================================================================
  // 页面 3：🏛 资金风向 (capital.html · 国家队宽基与两融多周期监控)
  // =========================================================================
  async function loadAndRenderCapitalPage() {
    if (!state.capitalData) {
      try {
        let r = await fetch(`${state.activeDataBase}/capital_flow.json?t=${Date.now()}`);
        if (!r.ok && state.activeDataBase !== "./data") r = await fetch(`./data/capital_flow.json?t=${Date.now()}`);
        if (r.ok) state.capitalData = await r.json();
      } catch (_) {}
    }
    if (!state.capitalData) {
      state.capitalData = { summary: state.overview?.market_env?.capital_flow || {}, broad_history: [], margin_history: [], events: [] };
    }
    // 融合最新实时刷新的宽基成交额摘要
    const liveCf = state.overview?.market_env?.capital_flow;
    if (liveCf) state.capitalData.summary = liveCf;
    renderCapitalSidePanels();
    renderCapitalBroadChart();
    renderCapitalMarginChart();
    renderCapitalEtfTable();
  }

  function renderCapitalSidePanels() {
    const cf = state.capitalData?.summary || state.overview?.market_env?.capital_flow;
    if (!cf) return;
    const toneMap = { pass: "tag-pass", warn: "tag-warn", fail: "tag-fail", info: "tag-info", neutral: "tag-neutral" };
    if ($("cf-signal-badge")) {
      $("cf-signal-badge").textContent = cf.signal_label || "常态";
      $("cf-signal-badge").className = `tag-mini ${toneMap[cf.signal_tone] || "tag-neutral"}`;
    }
    if ($("cf-tiers-grid") && cf.tiers) {
      $("cf-tiers-grid").innerHTML = ["big", "mid", "gem"]
        .map((k) => {
          const t = cf.tiers[k];
          if (!t) return "";
          const vr = Number(t.vr || 1);
          const cardCls = vr >= 1.6 ? "hot" : vr <= 0.7 ? "cold" : "";
          const vrCls = vr >= 1.6 ? "text-up" : vr <= 0.7 ? "text-down" : "";
          return `<div class="cap-tier-card ${cardCls}" title="5日均 ${fmtNum(t.ma5_yi, 1)}亿 · 20日均 ${fmtNum(t.ma20_yi, 1)}亿 · Z=${fmtNum(t.zscore, 2)}">
            <span class="cap-tier-name">${esc(t.name)}</span>
            <span class="cap-tier-vr ${vrCls}">${fmtNum(vr, 2)}x</span>
            <span class="cap-tier-amt">${fmtNum(t.amount_yi, 0)}亿 / 均${fmtNum(t.ma20_yi, 0)}</span>
          </div>`;
        })
        .join("");
    }
    if ($("cf-tot-kv")) {
      const spread = Number(((cf.tiers?.big?.vr || 1) - (cf.tiers?.mid?.vr || 1)).toFixed(2));
      $("cf-tot-kv").innerHTML = `
        <div class="kv-mini"><div class="k">10大宽基合计 / 20日均</div><div class="v">${fmtNum(cf.total_amount_yi, 0)}亿 <span class="muted-text">(${fmtNum(cf.total_vr, 2)}x)</span></div></div>
        <div class="kv-mini"><div class="k">蓝筹-中小剪刀差 / Z值</div><div class="v ${spread > 0.45 ? "text-warn" : ""}">${spread >= 0 ? "+" : ""}${spread} <span class="muted-text">(Z ${fmtNum(cf.total_zscore, 2)})</span></div></div>`;
    }
    const res = cf.resonance || {};
    const cen = cf.pulse_centroid || {};
    const sh = cf.share_summary || {};
    if ($("cf-build-kv")) {
      const resCls = res.tone === "pass" ? "text-info" : res.tone === "warn" ? "text-warn" : "";
      const cenCls = cen.tone === "pass" ? "text-up" : cen.tone === "warn" ? "text-warn" : "";
      const sh60 = sh.chg_60d_pct != null ? `${sh.chg_60d_pct >= 0 ? "+" : ""}${sh.chg_60d_pct}%` : "--";
      $("cf-build-kv").innerHTML = `
        <div class="kv-mini" title="${esc((res.names || []).join('、') || '今日无显著放量宽基')}"><div class="k">7大宽基共振数</div><div class="v ${resCls}">${esc(res.label || "--")}</div></div>
        <div class="kv-mini" title="${esc(cen.detail || '')}"><div class="k">300脉冲重心律</div><div class="v ${cenCls}">${esc(cen.label || "--")}</div></div>
        <div class="kv-mini" title="上交所官方场内份额(${esc(sh.date || 'T-1')})：近20日 ${sh.chg_20d_yi != null ? (sh.chg_20d_yi>=0?'+':'')+sh.chg_20d_yi : '--'}亿份"><div class="k">510300 份额真量 (60日)</div><div class="v text-info">${fmtNum(sh.sh510300_yi, 1)}亿份 <span class="muted-text">(${sh60})</span></div></div>
        <div class="kv-mini" title="${esc(sh.build_stage_note || '')}"><div class="k">客观建仓阶段 (回补${fmtNum(sh.recover_pct, 0)}%)</div><div class="v">${esc(sh.build_stage || "--")}</div></div>`;
    }
    if ($("cf-signal-note")) {
      const sNote = sh.build_stage_note ? `【真量阶段】${sh.build_stage_note}` : "";
      $("cf-signal-note").textContent = [cf.signal_note, sNote].filter(Boolean).join(" ");
    }

    const mg = cf.margin || {};
    if ($("cf-margin-badge")) {
      $("cf-margin-badge").textContent = mg.state || "两融常态";
      $("cf-margin-badge").className = `tag-mini ${toneMap[mg.tone] || "tag-neutral"}`;
    }
    if ($("cf-margin-kpis")) {
      const c5 = mg.chg_5d_yi, c20 = mg.chg_20d_yi;
      $("cf-margin-kpis").innerHTML = `
        <div class="kv-mini"><div class="k">两融余额 (${mg.date ? mg.date.slice(5) : "T-1"})</div><div class="v">${mg.rzrq_yi != null ? Math.round(mg.rzrq_yi).toLocaleString() : "--"}亿</div></div>
        <div class="kv-mini"><div class="k">5日 / 20日净变化</div><div class="v"><span class="${c5 >= 0 ? "text-up" : "text-down"}">${c5 != null ? (c5 >= 0 ? "+" : "") + Math.round(c5) : "--"}</span> / <span class="muted-text">${c20 != null ? (c20 >= 0 ? "+" : "") + Math.round(c20) : "--"}亿</span></div></div>
        <div class="kv-mini"><div class="k">单日融资买入 / 20日量比</div><div class="v">${mg.rz_buy_yi != null ? Math.round(mg.rz_buy_yi) : "--"}亿 <span class="${(mg.rz_buy_vr20 || 1) >= 1.4 ? "text-up" : (mg.rz_buy_vr20 || 1) <= 0.65 ? "text-info" : "muted-text"}">(${fmtNum(mg.rz_buy_vr20, 2)}x)</span></div></div>
        <div class="kv-mini"><div class="k">单日融资净买入</div><div class="v ${(mg.rz_net_yi || 0) >= 0 ? "text-up" : "text-down"}">${mg.rz_net_yi != null ? (mg.rz_net_yi >= 0 ? "+" : "") + fmtNum(mg.rz_net_yi, 1) : "--"}亿</div></div>`;
    }
    if ($("cf-margin-rule-note")) {
      $("cf-margin-rule-note").textContent = mg.rz_freeze
        ? "触发融资买入冰点(≤0.65x)：杠杆情绪出清，逆风仓位上限适度放宽至75%（回测20日胜率80%）。"
        : mg.rz_outflow
          ? "触发两融5日净流出≥300亿：非顺风期单行业仓位上限自动收紧至45%，防范杠杆去化踩踏。"
          : mg.rz_surge
            ? "触发融资买入激增(≥1.40x)：短线风险偏好激活（回测5日胜率72.7%），顺风主线可积极跟踪。"
            : "当前两融指标处于常规区间，按大盘温度与行业五步体检常规执行仓位控制。";
    }

    const evs = state.capitalData?.events || [];
    if ($("cf-events-cnt")) $("cf-events-cnt").textContent = `近120日 ${evs.length} 次`;
    const feed = $("cf-events-feed");
    if (feed) {
      if (!evs.length) {
        feed.innerHTML = `<div class="muted-text" style="padding:20px;text-align:center">近120个交易日暂无极端资金异动</div>`;
      } else {
        feed.innerHTML = evs
          .map((ev) => {
            const v5 = ev.after_5d_pct != null ? `<span class="${pctClass(ev.after_5d_pct)}" style="font-weight:700">后5日 ${fmtPct(ev.after_5d_pct, 2)}</span>` : `<span class="muted-text">待5日验证</span>`;
            return `<div class="radar-feed-item" style="cursor:default">
              <div class="rf-top">
                <span class="rf-name"><span class="muted-text">${esc(ev.date.slice(5))}</span> <span class="tag-mini ${toneMap[ev.tone] || "tag-neutral"}">${esc(ev.label)}</span></span>
                ${v5}
              </div>
              <div class="rf-cond">${esc(ev.detail)}</div>
            </div>`;
          })
          .join("");
      }
    }
  }

  function filterSeriesByRange(arr, winDays, startDate, endDate) {
    if (!Array.isArray(arr) || !arr.length) return [];
    if (winDays === -1 && (startDate || endDate)) {
      const s = startDate || "0000-00-00";
      const e = endDate || "9999-99-99";
      const filtered = arr.filter((x) => x.d >= s && x.d <= e);
      return filtered.length ? filtered : arr;
    }
    if (!winDays || winDays <= 0) return arr;
    return arr.slice(-winDays);
  }

  function syncCapitalDateInputs() {
    const raw = state.cfBroadMode === "share" && state.capitalData?.share_history?.length
      ? state.capitalData.share_history
      : (state.capitalData?.broad_history || []);
    if (!raw.length) return;
    const sub = filterSeriesByRange(raw, state.cfWindow, state.cfStartDate, state.cfEndDate);
    const sEl = $("cf-date-start"), eEl = $("cf-date-end");
    if (sEl && eEl && sub.length) {
      sEl.min = raw[0].d; sEl.max = raw[raw.length - 1].d;
      eEl.min = raw[0].d; eEl.max = raw[raw.length - 1].d;
      if (state.cfWindow !== -1) {
        sEl.value = sub[0].d;
        eEl.value = sub[sub.length - 1].d;
      }
    }
  }

  function renderCapitalBroadChart() {
    const dom = $("cf-broad-chart");
    const raw = state.capitalData?.broad_history || [];
    const shRaw = state.capitalData?.share_history || [];
    if (!dom || (!raw.length && !shRaw.length)) return;
    if (!state.cfBroadChart) {
      state.cfBroadChart = echarts.init(dom);
      window.addEventListener("resize", () => state.cfBroadChart && state.cfBroadChart.resize());
    }
    syncCapitalDateInputs();
    const mode = state.cfBroadMode;
    const broadDescMap = {
      share: ["份额真量：看T-1真实筹码留存，分辨建仓还是派发", "份额真量（上交所官方T-1）：剔除日内换手噪音，直看真实留存筹码。份额大涨+指数磨底 = 国家队低位吃货；持续净赎回 = 警惕主力派发。"],
      amt: ["成交额：对比蓝筹/中小/双创三梯队资金体量", "三梯队成交额：对比「300/50蓝筹、500/1000中小、双创」绝对体量，直观识别当日资金在权重托底还是全面扩散。"],
      vr: ["量比VR：相对20日均额，识别弱势托底与高位缩量", "量比VR（当日额÷前20日均额）：≥1.6x为显著放量，≤0.7x为缩量。弱势放巨量=托底承接；高位持续缩量=警惕上涨失血。"],
      spread: ["剪刀差：300/50减500/1000量比，防蓝筹独护抽血", "蓝筹-中小剪刀差：突破+0.45警戒线 = 蓝筹单边护盘抽血中小创，短期(5–10日)宜偏红利/金融防御、忌盲抄小盘。"],
    };
    const bd = broadDescMap[mode] || ["", ""];
    setHintStrip("cf-broad-mode-desc", bd[0], bd[1]);
    if (mode === "share" && shRaw.length) {
      const subS = filterSeriesByRange(shRaw, state.cfWindow, state.cfStartDate, state.cfEndDate);
      const datesS = subS.map((x) => x.d.slice(5));
      const isMob = window.innerWidth <= 860;
      state.cfBroadChart.setOption({
        animation: false,
        color: ["#2962ff", "#e84545", "#f59e0b", "#94a3b8", "#151922"],
        tooltip: {
          trigger: "axis", confine: true, extraCssText: "z-index: 20; pointer-events: none;",
          formatter: (ps) => {
            const row = subS[ps[0]?.dataIndex];
            if (!row) return "";
            return `<div style="font-weight:700;margin-bottom:4px">${row.d} (上交所官方T-1场内份额)</div>
              <div>510300(沪深300)：<b>${fmtNum(row.s300, 1)}亿份</b> (当日 <b class="${row.d300 >= 0 ? "text-up" : "text-down"}">${row.d300 >= 0 ? "+" : ""}${fmtNum(row.d300, 1)}</b>)</div>
              <div>510050(上证50)：<b>${fmtNum(row.s50, 1)}亿份</b> ｜ 512100(中证1000)：<b>${fmtNum(row.s1000, 1)}亿份</b></div>
              <div>588000(科创50)：<b>${fmtNum(row.s588, 1)}亿份</b> ｜ 512050(A500对照)：<b>${fmtNum(row.sa500, 1)}亿份</b></div>
              <div>5大主力合计：<b>${fmtNum(row.core5, 1)}亿份</b> ｜ 沪深300：<b>${fmtNum(row.hs300, 2)}</b></div>`;
          },
        },
        legend: { top: 0, left: 0, itemWidth: 14, itemHeight: 9, itemGap: isMob ? 8 : 12, data: ["510300份额", "单日净申赎", "512100", "A500对照", "沪深300(右)"], textStyle: { fontSize: isMob ? 10.5 : 11 } },
        grid: { left: 48, right: 48, top: isMob ? 74 : 58, bottom: 48 },
        xAxis: { type: "category", data: datesS, axisLabel: { fontSize: 10.5, color: "#64748b" } },
        yAxis: [
          { type: "value", name: "场内份额(亿份)", nameGap: 10, nameTextStyle: { fontSize: 10.5, align: "left", padding: [0, 0, 0, -20] }, splitLine: { lineStyle: { color: "#eef2f7" } }, axisLabel: { fontSize: 10.5 } },
          { type: "value", scale: true, splitLine: { show: false }, axisLabel: { fontSize: 10.5, color: "#475569" } },
          { type: "value", show: false, scale: true },
        ],
        dataZoom: [{ type: "inside", xAxisIndex: 0 }, { type: "slider", xAxisIndex: 0, bottom: 4, height: 18 }],
        series: [
          { name: "510300份额", type: "line", data: subS.map((x) => x.s300), showSymbol: false, lineStyle: { width: 2.5, color: "#2962ff" }, areaStyle: { color: "rgba(41,98,255,0.09)" } },
          { name: "单日净申赎", type: "bar", yAxisIndex: 2, data: subS.map((x) => ({ value: x.d300, itemStyle: { color: (x.d300 || 0) >= 0 ? "rgba(232,69,69,0.58)" : "rgba(22,163,74,0.58)" } })) },
          { name: "512100", type: "line", data: subS.map((x) => x.s1000), showSymbol: false, lineStyle: { width: 1.6, color: "#f59e0b" } },
          { name: "A500对照", type: "line", data: subS.map((x) => x.sa500), showSymbol: false, lineStyle: { width: 1.3, type: "dashed", color: "#94a3b8" } },
          { name: "沪深300(右)", type: "line", yAxisIndex: 1, data: subS.map((x) => x.hs300), showSymbol: false, lineStyle: { width: 1.9, color: "#151922" } },
        ],
      }, true);
      return;
    }
    const sub = filterSeriesByRange(raw, state.cfWindow, state.cfStartDate, state.cfEndDate);
    const dates = sub.map((x) => x.d.slice(5));
    let series = [], yLeftName = "成交额(亿元)", legendData = [];
    const isMob2 = window.innerWidth <= 860;

    if (mode === "amt") {
      legendData = ["300/50蓝筹", "500/1000中小", "双创弹性", "沪深300(右)"];
      series = [
        { name: "300/50蓝筹", type: "bar", stack: "amt", data: sub.map((x) => x.big), itemStyle: { color: "#2962ff" } },
        { name: "500/1000中小", type: "bar", stack: "amt", data: sub.map((x) => x.mid), itemStyle: { color: "#f59e0b" } },
        { name: "双创弹性", type: "bar", stack: "amt", data: sub.map((x) => x.gem), itemStyle: { color: "#10b981" } },
        { name: "沪深300(右)", type: "line", yAxisIndex: 1, data: sub.map((x) => x.hs300), showSymbol: false, lineStyle: { width: 2, color: "#151922" } },
      ];
    } else if (mode === "vr") {
      yLeftName = "相对20日量比(x)";
      legendData = ["300/50量比", "500/1000量比", "双创量比", "沪深300(右)"];
      series = [
        { name: "300/50量比", type: "line", data: sub.map((x) => x.big_vr), showSymbol: false, lineStyle: { width: 2, color: "#e84545" }, markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#94a3b8" }, label: { position: "insideStartTop", fontSize: 10.5, backgroundColor: "rgba(255,255,255,0.88)", padding: [1, 4], borderRadius: 3 }, data: [{ yAxis: 1.6, label: { formatter: "1.6x 放量线", color: "#e84545" } }, { yAxis: 0.7, label: { formatter: "0.7x 缩量线", color: "#16a34a" } }] } },
        { name: "500/1000量比", type: "line", data: sub.map((x) => x.mid_vr), showSymbol: false, lineStyle: { width: 1.7, color: "#2962ff" } },
        { name: "双创量比", type: "line", data: sub.map((x) => x.gem_vr), showSymbol: false, lineStyle: { width: 1.5, color: "#10b981" } },
        { name: "沪深300(右)", type: "line", yAxisIndex: 1, data: sub.map((x) => x.hs300), showSymbol: false, lineStyle: { width: 1.5, type: "dotted", color: "#475569" } },
      ];
    } else {
      yLeftName = "蓝筹-中小量比差";
      legendData = ["蓝筹-中小剪刀差", "沪深300(右)"];
      series = [
        { name: "蓝筹-中小剪刀差", type: "bar", data: sub.map((x) => ({ value: x.spread, itemStyle: { color: x.spread >= 0.45 ? "#e84545" : x.spread >= 0 ? "#93c5fd" : "#16a34a" } })), markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#d97706" }, label: { position: "insideStartTop", fontSize: 10.5, color: "#b45309", backgroundColor: "rgba(255,255,255,0.9)", padding: [1, 4], borderRadius: 3 }, data: [{ yAxis: 0.45, label: { formatter: "+0.45 蓝筹独护警戒" } }] } },
        { name: "沪深300(右)", type: "line", yAxisIndex: 1, data: sub.map((x) => x.hs300), showSymbol: false, lineStyle: { width: 2, color: "#151922" } },
      ];
    }

    state.cfBroadChart.setOption({
      animation: false,
      color: mode === "amt" ? ["#2962ff", "#f59e0b", "#10b981", "#151922"] : mode === "vr" ? ["#e84545", "#2962ff", "#10b981", "#475569"] : ["#e84545", "#151922"],
      tooltip: {
        trigger: "axis", confine: true, extraCssText: "z-index: 20; pointer-events: none;",
        formatter: (ps) => {
          const idx = ps[0]?.dataIndex;
          const row = sub[idx];
          if (!row) return "";
          return `<div style="font-weight:700;margin-bottom:4px">${row.d}${row.tag ? ` · <span style="color:#e84545">${row.tag}</span>` : ""}</div>
            <div>300/50蓝筹：<b>${row.big}亿</b> (${row.big_vr}x)</div>
            <div>500/1000中小：<b>${row.mid}亿</b> (${row.mid_vr}x)</div>
            <div>双创弹性：<b>${row.gem}亿</b> (${row.gem_vr}x)</div>
            <div>10大合计：<b>${row.tot}亿</b> (${row.tot_vr}x · Z=${row.z}) ｜ 沪深300：<b>${row.hs300}</b></div>`;
        },
      },
      legend: { top: 0, left: 0, itemWidth: 14, itemHeight: 9, itemGap: isMob2 ? 8 : 12, data: legendData, textStyle: { fontSize: isMob2 ? 10.5 : 11 } },
      grid: { left: 48, right: 48, top: isMob2 ? 72 : 58, bottom: 48 },
      xAxis: { type: "category", data: dates, axisLabel: { fontSize: 10.5, color: "#64748b" } },
      yAxis: [
        { type: "value", name: yLeftName, nameGap: 10, nameTextStyle: { fontSize: 10.5, align: "left", padding: [0, 0, 0, -20] }, splitLine: { lineStyle: { color: "#eef2f7" } }, axisLabel: { fontSize: 10.5 } },
        { type: "value", scale: true, splitLine: { show: false }, axisLabel: { fontSize: 10.5, color: "#475569" } },
      ],
      dataZoom: [{ type: "inside", xAxisIndex: 0 }, { type: "slider", xAxisIndex: 0, bottom: 4, height: 18 }],
      series,
    }, true);
  }

  function renderCapitalMarginChart() {
    const dom = $("cf-margin-chart");
    const raw = state.capitalData?.margin_history || [];
    if (!dom || !raw.length) return;
    if (!state.cfMarginChart) {
      state.cfMarginChart = echarts.init(dom);
      window.addEventListener("resize", () => state.cfMarginChart && state.cfMarginChart.resize());
    }
    const sub = filterSeriesByRange(raw, state.cfWindow, state.cfStartDate, state.cfEndDate);
    const dates = sub.map((x) => x.d.slice(5));
    const mode = state.cfMarginMode;
    const marginDescMap = {
      bal: ["余额+净买入：跟踪杠杆资金存量趋势与连续净流出", "余额+净买入（T-1披露）：跟踪全市场杠杆水位。若连续5日净流出≥300亿说明杠杆收缩，非顺风期自动压紧仓位防踩踏。"],
      vr: ["融资买入量比：≥1.4x短线进攻，≤0.65x底部冰点", "融资买入量比（当日买入÷前20日均额）：≥1.4x激增 = 短期(5日)风险偏好进攻；≤0.65x冰点 = 杠杆出清，20日底部反转胜率高。"],
    };
    const md = marginDescMap[mode] || ["", ""];
    setHintStrip("cf-margin-mode-desc", md[0], md[1]);
    let series = [], yLeftName = "两融余额(亿)", legendData = [];

    if (mode === "bal") {
      legendData = ["两融余额(左)", "单日净买入(亿)", "中证全指(右)"];
      series = [
        { name: "两融余额(左)", type: "line", data: sub.map((x) => x.rzrq), showSymbol: false, lineStyle: { width: 2.2, color: "#2962ff" }, areaStyle: { color: "rgba(41,98,255,0.08)" } },
        { name: "单日净买入(亿)", type: "bar", yAxisIndex: 2, data: sub.map((x) => ({ value: x.net, itemStyle: { color: (x.net || 0) >= 0 ? "rgba(232,69,69,0.55)" : "rgba(22,163,74,0.55)" } })) },
        { name: "中证全指(右)", type: "line", yAxisIndex: 1, data: sub.map((x) => x.zzqz), showSymbol: false, lineStyle: { width: 1.8, color: "#151922" } },
      ];
    } else {
      yLeftName = "融资买入量比(x)";
      legendData = ["融资买入相对20日量比", "中证全指(右)"];
      series = [
        { name: "融资买入相对20日量比", type: "line", data: sub.map((x) => x.buy_vr), showSymbol: false, lineStyle: { width: 2, color: "#e84545" }, markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#94a3b8" }, label: { position: "insideStartTop", fontSize: 10.5, backgroundColor: "rgba(255,255,255,0.9)", padding: [1, 4], borderRadius: 3 }, data: [{ yAxis: 1.4, label: { formatter: "1.4x 激增", color: "#e84545" } }, { yAxis: 0.65, label: { formatter: "0.65x 冰点", color: "#2962ff" } }] } },
        { name: "中证全指(右)", type: "line", yAxisIndex: 1, data: sub.map((x) => x.zzqz), showSymbol: false, lineStyle: { width: 1.6, type: "dotted", color: "#151922" } },
      ];
    }

    state.cfMarginChart.setOption({
      animation: false,
      color: mode === "bal" ? ["#2962ff", "#e84545", "#151922"] : ["#e84545", "#151922"],
      tooltip: {
        trigger: "axis", confine: true, extraCssText: "z-index: 20; pointer-events: none;",
        formatter: (ps) => {
          const row = sub[ps[0]?.dataIndex];
          if (!row) return "";
          return `<div style="font-weight:700;margin-bottom:4px">${row.d} (T-1披露)</div>
            <div>两融余额：<b>${Math.round(row.rzrq).toLocaleString()}亿</b> (5日 ${row.chg_5d >= 0 ? "+" : ""}${row.chg_5d}亿)</div>
            <div>融资买入：<b>${row.buy}亿</b> (相对20日 <b>${row.buy_vr}x</b>)</div>
            <div>单日净买：<b>${row.net >= 0 ? "+" : ""}${row.net}亿</b> ｜ 中证全指：<b>${row.zzqz}</b></div>`;
        },
      },
      legend: { top: 0, left: 0, itemWidth: 14, itemHeight: 9, itemGap: 8, data: legendData, textStyle: { fontSize: 10.5 } },
      grid: { left: 54, right: 48, top: 64, bottom: 48 },
      xAxis: { type: "category", data: dates, axisLabel: { fontSize: 10.5, color: "#64748b" } },
      yAxis: [
        { type: "value", name: yLeftName, nameGap: 10, scale: mode === "bal", nameTextStyle: { fontSize: 10.5, align: "left", padding: [0, 0, 0, -22] }, splitLine: { lineStyle: { color: "#eef2f7" } }, axisLabel: { fontSize: 10.5 } },
        { type: "value", scale: true, splitLine: { show: false }, axisLabel: { fontSize: 10.5, color: "#475569" } },
        { type: "value", show: false, scale: true },
      ],
      dataZoom: [{ type: "inside", xAxisIndex: 0 }, { type: "slider", xAxisIndex: 0, bottom: 4, height: 18 }],
      series,
    }, true);
  }

  function renderCapitalEtfTable() {
    const etfs = (state.capitalData?.summary?.etfs || []).filter((e) => state.cfTierFilter === "all" || e.tier === state.cfTierFilter);
    const tbody = $("cf-etf-tbody");
    const mList = $("cf-etf-mobile-list");
    if (tbody) {
      tbody.innerHTML = etfs
        .map((e) => {
          const vrCls = e.vol_ratio >= 1.6 ? "text-up" : e.vol_ratio <= 0.7 ? "text-down" : "";
          const shTxt = e.share_yi != null ? `<strong>${fmtNum(e.share_yi, 1)}亿份</strong> <span class="${(e.share_chg_5d || 0) >= 0 ? "text-up" : "text-down"}">${e.share_chg_5d != null ? (e.share_chg_5d >= 0 ? "+" : "") + fmtNum(e.share_chg_5d, 1) : ""}</span>` : `<span class="muted-text">深市暂缺</span>`;
          const t15Cls = (e.tail15_pct || 0) >= 20 ? "text-up" : (e.tail15_pct || 0) >= 14 ? "text-warn" : "muted-text";
          const t15Txt = e.tail15_pct != null ? `<strong class="${t15Cls}">${fmtNum(e.tail15_pct, 1)}%</strong>${e.tail15_pct >= 20 ? " 🔥" : ""}` : `<span class="muted-text">--</span>`;
          return `<tr data-broad-code="${e.code}">
            <td><div class="sec-name-col"><span class="sec-name">${esc(e.name)}</span><span class="sec-sub">${e.code}</span></div></td>
            <td><span class="tag-mini tag-neutral">${esc(e.tier_name)}</span></td>
            <td><strong>${fmtNum(e.price, 3)}</strong></td>
            <td>${chgPillHtml(e.pct_chg)}</td>
            <td><span class="${pctClass(e.pct_5d)}">${fmtPct(e.pct_5d, 1)}</span> / <span class="${pctClass(e.pct_20d)}">${fmtPct(e.pct_20d, 1)}</span></td>
            <td>${shTxt}</td>
            <td><strong>${fmtNum(e.amount_yi, 1)}亿</strong> · <strong class="${vrCls}">${fmtNum(e.vol_ratio, 2)}x</strong></td>
            <td>${t15Txt}</td>
            <td class="${(e.zscore_60d || 0) >= 1.5 ? "text-up" : "muted-text"}">${e.zscore_60d != null ? (e.zscore_60d >= 0 ? "+" : "") + fmtNum(e.zscore_60d, 2) : "--"}</td>
          </tr>`;
        })
        .join("");
      tbody.querySelectorAll("tr[data-broad-code]").forEach((tr) => tr.addEventListener("click", () => openIndexDetail(tr.dataset.broadCode)));
    }
    if (mList) {
      mList.innerHTML = etfs
        .map((e) => {
          const vrCls = e.vol_ratio >= 1.6 ? "text-up" : e.vol_ratio <= 0.7 ? "text-down" : "";
          const shSub = e.share_yi != null ? `份额 ${fmtNum(e.share_yi, 0)}亿(${e.share_chg_5d >= 0 ? "+" : ""}${fmtNum(e.share_chg_5d, 1)})` : `均 ${fmtNum(e.ma20_amount_yi, 0)}亿`;
          const t15Sub = e.tail15_pct != null ? ` · 尾盘${fmtNum(e.tail15_pct, 0)}%` : "";
          return `<div class="m-quote-row" data-broad-code="${e.code}">
            <div class="m-row-left">
              <div style="min-width:0">
                <div class="m-row-title">${esc(e.name)} <span class="tag-mini tag-neutral">${esc(e.tier_name)}</span></div>
                <div class="m-row-sub">${e.code} · ${shSub}${t15Sub}</div>
              </div>
            </div>
            <div class="m-row-mid">
              <div class="m-row-price">${fmtNum(e.price, 3)}</div>
              <div class="m-row-extra">${fmtNum(e.amount_yi, 0)}亿 · <strong class="${vrCls}">${fmtNum(e.vol_ratio, 2)}x</strong></div>
            </div>
            <div class="m-row-right">${chgPillHtml(e.pct_chg)}</div>
          </div>`;
        })
        .join("");
      mList.querySelectorAll(".m-quote-row[data-broad-code]").forEach((row) => row.addEventListener("click", () => openIndexDetail(row.dataset.broadCode)));
    }
  }

  function renderStyleStrip() {
    const bar = $("style-strip");
    if (!bar || !state.overview) return;
    const groups = state.overview.style_groups || [];
    const allChip = `<button type="button" class="style-chip ${state.styleFilter === "all" ? "active" : ""}" data-style="all">全部 <span class="chip-sub">31</span></button>`;
    const items = groups
      .map((g) => {
        let subHtml = `<span class="chip-sub ${pctClass(g.avg_pct)}">${fmtPct(g.avg_pct, 1)}</span>`;
        if (state.page === "review") subHtml = `<span class="chip-sub">${g.avg_score}分</span>`;
        else if (state.page === "fundamentals") {
          const sub = (state.overview.sectors || []).filter((s) => s.group === g.group && s.primary_val_pctile != null);
          const avgV = sub.length ? Math.round(sub.reduce((a, b) => a + b.primary_val_pctile, 0) / sub.length) : "--";
          subHtml = `<span class="chip-sub">估${avgV}%</span>`;
        }
        return `<button type="button" class="style-chip ${state.styleFilter === g.group ? "active" : ""}" data-style="${esc(g.group)}">${esc(g.group)} ${subHtml}</button>`;
      })
      .join("");
    bar.innerHTML = allChip + items;
    bar.querySelectorAll("[data-style]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.styleFilter = btn.dataset.style;
        renderStyleStrip();
        renderPageTable();
        if (state.page === "fundamentals") renderFundScatter();
      });
    });
  }

  // =========================================================================
  // 页面 1：⚡ 盘中实时 (index.html)
  // =========================================================================
  function renderTickerStrip() {
    const wrap = $("ticker-strip");
    if (!wrap) return;
    const inds = state.overview.market_env?.indices || [];
    wrap.innerHTML = inds
      .map((idx) => {
        const dotCls = idx.w_bull && idx.d_bull ? "bull" : !idx.w_bull && !idx.d_bull ? "bear" : "warn";
        return `
          <div class="ticker-cell" data-idx-code="${idx.code}" role="button" tabindex="0" title="点击查看 ${esc(idx.name)}(${idx.code}) 分时走势、K线与技术指标 ｜ ${esc(idx.trend_label)}">
            <div class="ticker-top">
              <span class="ticker-name">${esc(idx.name)}</span>
              <span class="ticker-right-meta">
                <span class="ticker-dot ${dotCls}" title="${esc(idx.trend_label)}"></span>
                <span class="ticker-hint-arrow">›</span>
              </span>
            </div>
            <div class="ticker-nums ${pctClass(idx.pct_chg)}">
              <span class="ticker-price">${fmtNum(idx.close, 2)}</span>
              <span class="ticker-pct">${fmtPct(idx.pct_chg)}</span>
            </div>
          </div>`;
      })
      .join("");
    wrap.querySelectorAll(".ticker-cell[data-idx-code]").forEach((el) => {
      el.addEventListener("click", () => openIndexDetail(el.dataset.idxCode));
    });
  }

  function renderLiveSideSummary() {
    const env = state.overview.market_env;
    const b = env.breadth;
    if ($("mkt-up-bar")) $("mkt-up-bar").style.width = `${Math.max(2, Math.min(98, b.up_ratio_pct || 50))}%`;
    if ($("mkt-up-cnt")) $("mkt-up-cnt").textContent = b.up_count;
    if ($("mkt-up-ratio")) $("mkt-up-ratio").textContent = fmtNum(b.up_ratio_pct, 1);
    if ($("mkt-down-cnt")) $("mkt-down-cnt").textContent = b.down_count;
    if ($("mkt-big-up")) $("mkt-big-up").textContent = b.big_up_count;
    if ($("mkt-big-down")) $("mkt-big-down").textContent = b.big_down_count;
    if ($("mkt-amount")) $("mkt-amount").textContent = `${Math.round(b.total_amount_yi || 0).toLocaleString()} 亿`;
    const bud = calcSectorBudget(4.0, 1.0);
    if ($("live-pos-factor")) $("live-pos-factor").textContent = `${fmtMoney(bud.sectorEnvCap)}`;
    if ($("live-risk-budget-line")) {
      $("live-risk-budget-line").innerHTML = `<span>总资金 <strong>${fmtMoney(bud.cap)}</strong></span><span>单笔止损红线 <strong class="text-fail">${fmtMoney(bud.maxLossMoney)}</strong> (${state.riskCfg.max_risk_per_trade_pct}%)</span>`;
    }
    const regEl = $("live-mkt-regime");
    if (regEl) {
      regEl.textContent = `${env.regime} · ${env.temperature_score}分`;
      regEl.className = "tag-mini " + (env.regime === "顺风区" ? "tag-pass" : env.regime === "震荡中性区" ? "tag-warn" : "tag-fail");
    }
  }

  function renderLiveSideFeed() {
    const feed = $("live-side-feed");
    if (!feed || !state.overview) return;
    const secs = [...(state.overview.sectors || [])];
    let list = [];
    if (state.liveSideTab === "top_up") {
      list = secs.sort((a, b) => (b.pct_chg ?? -99) - (a.pct_chg ?? -99)).slice(0, 6);
    } else if (state.liveSideTab === "top_down") {
      list = secs.sort((a, b) => (a.pct_chg ?? 99) - (b.pct_chg ?? 99)).slice(0, 6);
    } else {
      list = secs.filter((s) => state.stars.has(s.code));
    }

    if (!list.length) {
      feed.innerHTML = `<div class="muted-text" style="padding:24px 12px;text-align:center">${state.liveSideTab === "stars" ? "暂未收藏关注行业，点击左侧星标 ☆ 即可加入实时盯盘" : "暂无数据"}</div>`;
      return;
    }
    feed.innerHTML = list
      .map((s) => {
        const act = s.action || { label: "观望", tone: "neutral" };
        return `
          <div class="mini-rank-row" data-code="${s.code}">
            <div>
              <span style="font-weight:700;color:var(--text)">${esc(s.name)}</span>
              <span class="tag-mini ${actionTagClass(act)}" style="margin-left:4px">${esc(act.label)}</span>
              <div class="muted-text">${esc(s.primary_etf?.name || "无纯正ETF")} · 盈亏 ${fmtNum(s.rr_ratio, 1)}:1</div>
            </div>
            ${chgPillHtml(s.pct_chg)}
          </div>`;
      })
      .join("");
    feed.querySelectorAll("[data-code]").forEach((el) => el.addEventListener("click", () => openDetail(el.dataset.code)));
  }

  function renderLiveTable() {
    const thead = $("live-thead"), tbody = $("live-tbody"), mList = $("live-mobile-list");
    if (!thead || !tbody) return;
    const specialF = $("live-filter-special")?.value || "all";
    const liveHints = {
      all: ["全部31行业实时监控，点击任意行看分时/K线与建议上限", "盘中实时监控全部31个申万一级行业：按涨跌幅、上涨占比与实时盈亏比排序，点击任意行可查看分时图、K线与仓位计算器。"],
      starred: ["自选盯盘池：仅跟踪你星标收藏的重点行业", "自选关注模式：集中盯盘你点亮星标的行业，减少31行信息干扰。"],
      action_buy: ["可配/轻仓池：直出今日已触发买点的行动候选", "仅展示触发右侧买点或政策底超跌的行业，配合单行业安全上限执行。"],
      up_only: ["仅看上涨：快速锁定当日盘面走强的领涨主线", "过滤掉下跌行业，便于盘中观察资金主攻方向与领涨龙头风格。"],
      rr_ok: ["盈亏比≥2:1：只看上方空间≥2倍止损的高赔率行业", "盈亏比过滤：保证每笔潜在盈利空间至少为下方止损幅度的2倍，过滤追高鸡肋单。"],
      pure_etf: ["纯正行业ETF：屏蔽无对应纯ETF板块，方便场内落地", "剔除无纯正对应ETF的行业，减少指数与实盘交易载体之间的跟踪偏离。"],
    };
    const lh = liveHints[specialF] || liveHints.all;
    setHintStrip("live-filter-desc", lh[0], lh[1]);
    const kw = ($("live-search")?.value || "").trim().toLowerCase();

    let rows = [...(state.overview.sectors || [])];
    if (state.styleFilter !== "all") rows = rows.filter((r) => r.group === state.styleFilter);
    if (specialF === "starred") rows = rows.filter((r) => state.stars.has(r.code));
    else if (specialF === "action_buy") rows = rows.filter((r) => r.action?.radar_bucket === "action_buy");
    else if (specialF === "up_only") rows = rows.filter((r) => (r.pct_chg || 0) > 0);
    else if (specialF === "rr_ok") rows = rows.filter((r) => (r.rr_ratio || 0) >= 2.0);
    else if (specialF === "pure_etf") rows = rows.filter((r) => r.primary_etf?.has_pure_etf);
    if (kw) rows = rows.filter((r) => r.name.toLowerCase().includes(kw) || r.code.includes(kw) || (r.primary_etf?.name || "").toLowerCase().includes(kw) || (r.primary_etf?.code || "").includes(kw));

    const dir = state.sortDir === "asc" ? 1 : -1;
    const getVal = (r, k) => (k === "name" ? r.name : k === "etf_pct" ? r.primary_etf?.pct_chg ?? -999 : k === "action_rank" ? actionPriorityRank(r.action) : r[k] ?? -999999);
    rows.sort((a, b) => {
      const va = getVal(a, state.sortKey), vb = getVal(b, state.sortKey);
      return typeof va === "string" ? va.localeCompare(vb, "zh-CN") * dir : (va - vb) * dir;
    });
    state.filteredCodes = rows.map((r) => r.code);
    const arrow = (k) => (state.sortKey === k ? (state.sortDir === "asc" ? " ▲" : " ▼") : "");

    thead.innerHTML = `
      <tr>
        <th data-sort="name">行业名称${arrow("name")}</th>
        <th data-sort="action_rank">综合建议${arrow("action_rank")}</th>
        <th data-sort="close">最新点位${arrow("close")}</th>
        <th data-sort="pct_chg">实时涨跌幅${arrow("pct_chg")}</th>
        <th data-sort="up_ratio_pct">上涨占比${arrow("up_ratio_pct")}</th>
        <th data-sort="rr_ratio">实时盈亏比${arrow("rr_ratio")}</th>
        <th data-sort="stop_loss_pct">距止损${arrow("stop_loss_pct")}</th>
        <th data-sort="etf_pct">代表ETF实时${arrow("etf_pct")}</th>
      </tr>`;

    if (!rows.length) {
      const emptyHtml = `当前筛选条件下暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置筛选</button>`;
      tbody.innerHTML = `<tr><td colspan="8" class="table-empty-cell">${emptyHtml}</td></tr>`;
      if (mList) mList.innerHTML = `<div class="table-empty-cell">${emptyHtml}</div>`;
    } else {
      tbody.innerHTML = rows
        .map((r) => {
          const isStar = state.stars.has(r.code);
          const etf = r.primary_etf || {};
          const act = r.action || { label: "中性观望", tone: "neutral", one_liner: "" };
          return `
            <tr data-code="${r.code}">
              <td>
                <div class="sector-cell">
                  <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button>
                  <div><div class="sector-name">${esc(r.name)}</div><div class="sector-code">${r.code} · ${esc(r.group)}</div></div>
                </div>
              </td>
              <td><span class="tag-mini ${actionTagClass(act)}" title="${esc(act.one_liner)}">${esc(act.label)}</span></td>
              <td style="font-weight:700">${fmtNum(r.close, 2)}</td>
              <td>${chgPillHtml(r.pct_chg)}</td>
              <td><strong>${r.up_ratio_pct != null ? r.up_ratio_pct + "%" : "--"}</strong> <span class="muted-text">涨停${r.limit_up_count ?? 0}</span></td>
              <td><strong class="${r.rr_ratio >= 2 ? "text-info" : "muted-text"}">${fmtNum(r.rr_ratio, 2)}:1</strong></td>
              <td class="text-down">-${fmtNum(r.stop_loss_pct, 1)}%</td>
              <td>
                <div style="font-weight:600">${esc(etf.name || "无纯正ETF")} ${etf.pct_chg != null ? `<span class="${pctClass(etf.pct_chg)}">${fmtPct(etf.pct_chg)}</span>` : ""}</div>
                <div class="muted-text">${etf.code ? `${etf.code} · 流动:${etf.liquidity_grade}` : "关注龙头"}</div>
              </td>
            </tr>`;
        })
        .join("");

      // 手机端金十/券商 App 无横滑行情列表行
      if (mList) {
        mList.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const act = r.action || { label: "观望", tone: "neutral" };
            const etf = r.primary_etf || {};
            return `
              <div class="m-quote-row" data-code="${r.code}">
                <div class="m-row-left">
                  <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button>
                  <div style="min-width:0">
                    <div class="m-row-title">${esc(r.name)} <span class="tag-mini ${actionTagClass(act)}">${esc(act.label)}</span></div>
                    <div class="m-row-sub">${esc(etf.name || "无ETF")} · 涨比 ${r.up_ratio_pct ?? "--"}%</div>
                  </div>
                </div>
                <div class="m-row-mid">
                  <div class="m-row-mid-main">${fmtNum(r.close, 2)}</div>
                  <div class="m-row-mid-sub">盈亏 ${fmtNum(r.rr_ratio, 1)}:1</div>
                </div>
                <div>${chgPillHtml(r.pct_chg)}</div>
              </div>`;
          })
          .join("");
      }
    }

    const onReset = () => {
      state.styleFilter = "all";
      if ($("live-filter-special")) $("live-filter-special").value = "all";
      if ($("live-search")) $("live-search").value = "";
      renderStyleStrip();
      renderLiveTable();
    };
    bindTableCommonInteractions(thead, tbody, onReset);
    if (mList) bindMobileListInteractions(mList, onReset);
  }

  // =========================================================================
  // 页面 2：🌙 盘后深度复盘 (review.html)
  // =========================================================================
  function renderReviewMarketEnv() {
    const env = state.overview.market_env;
    const lbl = $("mkt-regime-label");
    if (!lbl) return;
    lbl.textContent = env.regime;
    lbl.className = "temp-badge-big " + (env.regime === "顺风区" ? "tone-tailwind" : env.regime === "震荡中性区" ? "tone-neutral" : "tone-headwind");
    $("mkt-temp-score").textContent = env.temperature_score;
    const bud = calcSectorBudget(4.0, 1.0);
    $("mkt-pos-factor-head").textContent = `单行业上限 ${fmtMoney(bud.sectorEnvCap)} · 单笔红线 ${fmtMoney(bud.maxLossMoney)}`;
    const bd = env.score_breakdown;
    $("mkt-temp-breakdown").textContent = bd ? `趋势${bd.trend} · 广度${bd.breadth} · 流动${bd.liquidity}` : "";
    $("mkt-advice").textContent = env.advice;

    const alertBar = $("liquidity-alerts-bar");
    if (env.liquidity_alerts?.length) {
      alertBar.innerHTML = "<strong>流动性/恐慌预警：</strong>" + env.liquidity_alerts.map(esc).join("；");
      alertBar.classList.remove("hidden");
    } else alertBar.classList.add("hidden");

    const b = env.breadth;
    $("mkt-st-excluded").textContent = b.st_excluded;
    $("mkt-up-bar").style.width = `${Math.max(2, Math.min(98, b.up_ratio_pct || 50))}%`;
    $("mkt-up-cnt").textContent = b.up_count;
    $("mkt-up-ratio").textContent = fmtNum(b.up_ratio_pct, 1);
    $("mkt-down-cnt").textContent = b.down_count;
    $("mkt-amount").textContent = `${Math.round(b.total_amount_yi || 0)}亿 (${fmtNum(b.amount_vs_ma20, 2)}x)`;
    const mc = env.macro || {};
    $("mkt-rzrq").textContent = mc.rzrq_chg_5d_yi != null ? `${mc.rzrq_chg_5d_yi >= 0 ? "+" : ""}${fmtNum(mc.rzrq_chg_5d_yi, 0)}亿` : "--";
    $("mkt-bond10y").textContent = mc.bond10y_pct ? `${fmtNum(mc.bond10y_pct, 2)}%` : "--";
  }

  function renderDailyBrief() {
    const brief = state.overview.daily_brief;
    const ul = $("brief-lines");
    if (!ul || !brief?.lines) return;
    // 第3条（综合建议/避坑）采用金十经典标红高亮
    ul.innerHTML = brief.lines
      .map((l, idx) => `<li class="${idx === 2 ? "hot" : ""}">${esc(l)}</li>`)
      .join("");
  }

  function renderRadarTabs() {
    const r = state.overview.radar || {};
    const cntMap = {
      "radar-cnt-buy": (r.action_buy || []).length,
      "radar-cnt-squeeze": (r.watch_squeeze || []).length,
      "radar-cnt-bottom": (r.left_watch || []).length,
      "radar-cnt-risk": (r.avoid_risk || []).length,
    };
    Object.entries(cntMap).forEach(([id, n]) => { if ($(id)) $(id).textContent = n; });

    const feed = $("radar-feed");
    if (!feed) return;
    const arr = r[state.radarTab] || [];
    const emptyMap = {
      action_buy: "今日无达标右侧可配或试错行业，建议耐心观望",
      watch_squeeze: "暂无缩量待突破或趋势等回踩的蓄势行业",
      left_watch: "暂无新触发底部背离或超跌的左侧行业",
      avoid_risk: "当前无显著过热、雷区或强空头回避行业",
    };
    if (!arr.length) {
      feed.innerHTML = `<div class="muted-text" style="padding:26px 12px;text-align:center">${emptyMap[state.radarTab] || "暂无"}</div>`;
      return;
    }
    feed.innerHTML = arr
      .map((item) => {
        const act = item.action || { label: "关注", tone: "neutral", trigger_condition: "", one_liner: "", position_scale: 0 };
        const delta = item.score_delta_5d || 0;
        const bud = calcSectorBudget(item.stop_loss_pct, act.position_scale ?? 0);
        const capHint = (act.position_scale ?? 0) > 0 ? `<strong class="text-info">建议上限 ${fmtMoney(bud.money)} (${bud.pct.toFixed(1)}%)</strong>` : `<span>盈亏 ${fmtNum(item.rr_ratio, 1)}:1</span>`;
        const hTag = act.horizon?.tag ? `<span class="horizon-pill" style="padding:1px 6px;font-size:10.5px">⏱ ${esc(act.horizon.tag)}</span>` : "";
        return `
          <div class="radar-feed-item" data-code="${item.code}" title="${esc(act.one_liner)}">
            <div class="rf-top">
              <span class="rf-name">${esc(item.name)} <span class="tag-mini ${actionTagClass(act)}">${esc(act.label)}</span></span>
              <span class="${pctClass(item.pct_chg)}" style="font-weight:700">${fmtPct(item.pct_chg)}</span>
            </div>
            ${hTag ? `<div style="margin-top:2px">${hTag}</div>` : ""}
            <div class="rf-cond">${esc(act.trigger_condition || act.one_liner.slice(0, 44))}</div>
            <div class="rf-meta">
              <span>分 ${item.total_score}(${delta >= 0 ? "+" : ""}${delta}) · 体检 ${item.checklist_pass}/5</span>
              <span>${capHint}</span>
            </div>
          </div>`;
      })
      .join("");
    feed.querySelectorAll("[data-code]").forEach((el) => el.addEventListener("click", () => openDetail(el.dataset.code)));
  }

  function renderRRG() {
    if (!$("rrg-chart")) return;
    const sectors = state.overview.sectors || [];
    const quads = { 改善: [], 领先: [], 滞后: [], 走弱: [] };
    sectors.forEach((s) => {
      const q = getSectorRrg(s)?.quadrant || "滞后";
      if (quads[q]) quads[q].push(s);
    });

    // 与左侧 RRG 四象限空间 100% 对应：左上=改善、右上=领先、左下=滞后、右下=走弱
    const quadMeta = [
      { key: "改善", desc: "左上 · 弱势转强", color: "#2962ff" },
      { key: "领先", desc: "右上 · 强且加速", color: "#e84545" },
      { key: "滞后", desc: "左下 · 弱势观望", color: "#16a34a" },
      { key: "走弱", desc: "右下 · 高位减速", color: "#d97706" },
    ];
    $("rrg-quad-summary").innerHTML = quadMeta
      .map((qm) => {
        const list = quads[qm.key];
        const links = list.map((x) => `<span class="q-link ${state.rrgFocusedCode === x.code ? "active" : ""}" data-rrg-pick="${x.code}">${esc(x.name)}</span>`).join("");
        return `<div class="quad-card" style="border-top:2.5px solid ${qm.color}"><div class="q-title"><span style="color:${qm.color}">${qm.key}（${list.length}）</span><span class="muted-text">${qm.desc}</span></div><div class="q-names">${links || '<span class="muted-text">暂无</span>'}</div></div>`;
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
        if (code) { state.rrgFocusedCode = code; renderRRG(); renderRRGFocus(code); }
      });
      window.addEventListener("resize", () => state.rrgChart && state.rrgChart.resize());
    }

    const xs = visible.map((s) => getSectorRrg(s)?.rs_ratio ?? 100);
    const ys = visible.map((s) => getSectorRrg(s)?.rs_momentum ?? 100);
    const spanX = Math.max(4.5, ...xs.map((x) => Math.abs(x - 100))) + 1.2;
    const spanY = Math.max(4.5, ...ys.map((y) => Math.abs(y - 100))) + 1.2;
    const minX = Math.floor(100 - spanX), maxX = Math.ceil(100 + spanX);
    const minY = Math.floor(100 - spanY), maxY = Math.ceil(100 + spanY);

    if ($("rrg-focus-label")) {
      $("rrg-focus-label").textContent =
        state.rrgFreq === "daily" ? `轨迹聚焦（点击散点或行业名高亮近 ${state.rrgTailLen} 个交易日路径）` : `轨迹聚焦（点击散点或行业名高亮近 ${state.rrgTailLen} 周路径）`;
    }
    const benchName = state.rrgBench === "zzqz" ? "中证全指" : "沪深300";
    const rrgShort = `${state.rrgFreq === "daily" ? "日频抓短期拐点" : "周频定中期轮动"} · 相对${benchName}看四象限顺时针轮动`;
    const rrgFull = `RRG相对旋转图用途：横轴>100跑赢${benchName}、纵轴>100动量加速。行业通常按「左下滞后→左上改善(潜伏)→右上领先(主升)→右下走弱(止盈)」顺时针轮动；周频定中期方向，日频抓短线拐点，可自由调整轨迹尾长。`;
    setHintStrip("rrg-usage-desc", rrgShort, rrgFull);

    const series = [];
    visible.forEach((s) => {
      const r = getSectorRrg(s);
      const tail = getRrgTail(r);
      if ((state.rrgShowAllTails || state.rrgFocusedCode === s.code) && tail.length >= 2) {
        const isFocus = state.rrgFocusedCode === s.code;
        const step = tail.length > 6 ? 0.85 : 1.35;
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
          symbolSize: isFocus ? 17 : Math.max(8, Math.min(14, 7 + (s.total_score || 50) / 16)),
          itemStyle: { color: quadColor(r.quadrant), borderColor: isFocus ? "#151922" : "#fff", borderWidth: isFocus ? 2.5 : 1.5 },
        };
      }),
      label: { show: true, formatter: (p) => p.data.name, position: "right", distance: 4, fontSize: 11, color: "#151922" },
      labelLayout: { hideOverlap: true },
      markArea: {
        silent: true,
        itemStyle: { opacity: 0.42 },
        data: [
          [{ xAxis: 100, yAxis: 100, itemStyle: { color: "#fff2f2" } }, { xAxis: maxX, yAxis: maxY }],
          [{ xAxis: minX, yAxis: 100, itemStyle: { color: "#eef3ff" } }, { xAxis: 100, yAxis: maxY }],
          [{ xAxis: 100, yAxis: minY, itemStyle: { color: "#fff8eb" } }, { xAxis: maxX, yAxis: 100 }],
          [{ xAxis: minX, yAxis: minY, itemStyle: { color: "#eefaf2" } }, { xAxis: 100, yAxis: 100 }],
        ],
      },
      markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#94a3b8", width: 1.2 }, data: [{ xAxis: 100 }, { yAxis: 100 }] },
    });

    state.rrgChart.setOption(
      {
        grid: { left: 50, right: 28, top: 36, bottom: 42 },
        tooltip: {
          trigger: "item",
          confine: true,
          extraCssText: "z-index: 20; pointer-events: none;",
          formatter: (p) => {
            const s = p.data?.sector, r = p.data?.rrg;
            if (!s || !r) return "";
            return `<div style="font-weight:700;margin-bottom:4px">${esc(s.name)}（${s.code}）· ${esc(r.quadrant)}象限</div>
              <div>相对${benchName}：强弱 <b>${r.rs_ratio}</b> ｜ 动量 <b>${r.rs_momentum}</b></div>
              <div>综合建议：<b>${esc(s.action?.label || "--")}</b> ｜ 四维分 <b>${s.total_score}</b></div>`;
          },
        },
        xAxis: { name: `RS-Ratio 相对强弱（>100 跑赢${benchName}）`, nameLocation: "middle", nameGap: 24, min: minX, max: maxX, splitLine: { lineStyle: { color: "#edf1f7", type: "dotted" } } },
        yAxis: { name: "RS-Momentum 动量", nameGap: 14, nameTextStyle: { align: "left", padding: [0, 0, 0, -24] }, min: minY, max: maxY, splitLine: { lineStyle: { color: "#edf1f7", type: "dotted" } } },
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
    const freqBadge = state.rrgFreq === "daily" ? `日频·${tail.length}日` : `周频·${tail.length}周`;
    $("rrg-focus-content").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:5px">
        <strong>${esc(s.name)} <span class="tag-mini tag-neutral">${freqBadge}</span> ${r.quad_shift ? `<span class="tag-mini tag-pass">${esc(r.quad_shift)}</span>` : ""}</strong>
        <button class="btn btn-primary btn-xs" id="btn-rrg-open-detail">查看详情 ↗</button>
      </div>
      <ul class="rrg-trail-list">${rows}</ul>`;
    on("btn-rrg-open-detail", "click", () => openDetail(code));
  }

  function renderReviewTable() {
    const thead = $("sectors-thead"), tbody = $("sectors-tbody"), mList = $("review-mobile-list");
    if (!thead || !tbody) return;
    const regimeF = $("filter-regime")?.value || "all";
    const specialF = $("filter-special")?.value || "all";
    const revShort = state.viewMode === "matrix"
      ? "15列红绿灯矩阵：逐项核验趋势/均线/MACD/RSI/拥挤度客观状态"
      : "精简决策视图：直看唯一操作建议、v4四维分、体检与盈亏比";
    const revFull = state.viewMode === "matrix"
      ? "15列客观红绿灯矩阵用途：剥离综合打分，让你直接核验每个行业的周线多空、均线排列、ADX、MACD、RPS20、量比、拥挤度、OBV、RSI、KDJ与布林压缩原始信号。"
      : "精简决策视图用途：将五步风控浓缩为唯一不矛盾的「综合建议」与实证正交四维分（趋势30%+动量20%+低拥挤低波30%+估值20%），适合快速筛出次日执行清单。";
    setHintStrip("review-mode-desc", revShort, revFull);
    const kw = ($("search-sector")?.value || "").trim().toLowerCase();

    let rows = [...(state.overview.sectors || [])];
    if (state.styleFilter !== "all") rows = rows.filter((r) => r.group === state.styleFilter);
    if (regimeF !== "all") rows = rows.filter((r) => r.regime === regimeF);
    if (specialF === "starred") rows = rows.filter((r) => state.stars.has(r.code));
    else if (specialF === "action_buy") rows = rows.filter((r) => r.action?.radar_bucket === "action_buy");
    else if (specialF === "watch_only") rows = rows.filter((r) => ["watch_squeeze", "left_watch"].includes(r.action?.radar_bucket));
    else if (specialF === "no_avoid") rows = rows.filter((r) => r.action?.code !== "avoid_risk");
    else if (specialF === "rising_delta") rows = rows.filter((r) => (r.score_delta_5d || 0) >= 8);
    else if (specialF === "rr_ok") rows = rows.filter((r) => (r.rr_ratio || 0) >= 2.0);
    else if (specialF === "low_crowd") rows = rows.filter((r) => r.crowding_pctile_5y != null && r.crowding_pctile_5y <= 25);
    else if (specialF === "pure_etf") rows = rows.filter((r) => r.primary_etf?.has_pure_etf);
    if (kw) rows = rows.filter((r) => r.name.toLowerCase().includes(kw) || r.code.includes(kw) || (r.primary_etf?.name || "").toLowerCase().includes(kw));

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
      if (key === "kdj") { const v = Number(String(r.matrix?.kdj?.val || "").split("/")[0]); return Number.isNaN(v) ? -999 : v; }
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
          <th data-sort="pct_5d">5日 / 20日${arrow("pct_5d")}</th>
          <th data-sort="crowding_pctile_5y">拥挤度${arrow("crowding_pctile_5y")}</th>
          <th data-sort="rr_ratio">盈亏比${arrow("rr_ratio")}</th>
          <th>代表ETF</th>
        </tr>`;
      if (!rows.length) {
        const empty = `当前筛选条件下暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置筛选</button>`;
        tbody.innerHTML = `<tr><td colspan="9" class="table-empty-cell">${empty}</td></tr>`;
      } else {
        tbody.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const act = r.action || { label: "中性观望", tone: "neutral", one_liner: "" };
            const chkCls = r.checklist_pass >= 4 ? "tag-pass" : r.checklist_pass >= 3 ? "tag-warn" : "tag-fail";
            const crd = r.crowding_pctile_5y;
            const crdCls = crd != null && crd >= 90 ? "tag-fail" : crd != null && crd >= 75 ? "tag-warn" : crd != null && crd <= 15 ? "tag-pass" : "tag-neutral";
            const delta = r.score_delta_5d || 0;
            const dCls = delta >= 5 ? "delta-up" : delta <= -5 ? "delta-down" : "delta-flat";
            const etf = r.primary_etf || {};
            return `
              <tr data-code="${r.code}">
                <td><div class="sector-cell"><button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button><div><div class="sector-name">${esc(r.name)}</div><div class="sector-code">${r.code} · ${esc(r.resonance)}</div></div></div></td>
                <td><span class="tag-mini ${actionTagClass(act)}" title="${esc(act.one_liner)}">${esc(act.label)}</span></td>
                <td><span class="tag-mini ${regimeTagClass(r.regime)}">${esc(r.regime)}</span></td>
                <td><div class="score-inline"><span class="score-num">${r.total_score}</span><span class="delta-pill ${dCls}">${delta >= 0 ? "+" : ""}${delta}</span></div></td>
                <td><span class="tag-mini ${chkCls}">${r.checklist_pass}/5</span></td>
                <td><div class="${pctClass(r.pct_5d)}" style="font-weight:700">${fmtPct(r.pct_5d, 1)}</div><div class="muted-text">20日 ${fmtPct(r.pct_20d, 1)}</div></td>
                <td><span class="tag-mini ${crdCls}">${crd != null ? Math.round(crd) + "%" : "--"}</span></td>
                <td><strong class="${r.rr_ratio >= 2 ? "text-info" : "muted-text"}">${fmtNum(r.rr_ratio, 2)}:1</strong></td>
                <td><div style="font-weight:600">${esc(etf.name || "无ETF")}</div><div class="muted-text">${etf.code || "-"}</div></td>
              </tr>`;
          })
          .join("");
      }
    } else {
      thead.innerHTML = `
        <tr>
          <th data-sort="name">行业${arrow("name")}</th>
          <th data-sort="pct_chg">收盘${arrow("pct_chg")}</th>
          <th data-sort="w_trend">周线${arrow("w_trend")}</th>
          <th data-sort="ema_align">EMA${arrow("ema_align")}</th>
          <th data-sort="adx">ADX${arrow("adx")}</th>
          <th data-sort="macd">MACD${arrow("macd")}</th>
          <th data-sort="rps20">RPS20${arrow("rps20")}</th>
          <th data-sort="rrg_quad">RRG${arrow("rrg_quad")}</th>
          <th data-sort="vol_ratio">量比${arrow("vol_ratio")}</th>
          <th data-sort="crowding_pctile_5y">拥挤${arrow("crowding_pctile_5y")}</th>
          <th data-sort="obv">OBV${arrow("obv")}</th>
          <th data-sort="rsi">RSI${arrow("rsi")}</th>
          <th data-sort="kdj">KDJ${arrow("kdj")}</th>
          <th data-sort="bbw_pctile">BBW${arrow("bbw_pctile")}</th>
          <th data-sort="stop_loss_pct">止损${arrow("stop_loss_pct")}</th>
        </tr>`;
      const toneCls = (t) => (t === "bull" ? "tag-bull" : t === "bear" ? "tag-bear" : t === "warn" ? "tag-warn" : t === "safe" ? "tag-pass" : "tag-neutral");
      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="15" class="table-empty-cell">暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置筛选</button></td></tr>`;
      } else {
        tbody.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const m = r.matrix || {};
            const rq = (r.rrg_zzqz || r.rrg).quadrant;
            return `
              <tr data-code="${r.code}">
                <td><div class="sector-cell"><button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button><span class="sector-name">${esc(r.name)}</span></div></td>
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

    // 移动端无横滑行情行（盘后复盘口径）
    if (mList) {
      if (!rows.length) {
        mList.innerHTML = `<div class="table-empty-cell">暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters-m" style="margin-left:8px">重置筛选</button></div>`;
      } else if (state.viewMode === "matrix") {
        const toneCls = (t) => (t === "bull" ? "tag-bull" : t === "bear" ? "tag-bear" : t === "warn" ? "tag-warn" : t === "safe" ? "tag-pass" : "tag-neutral");
        mList.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const m = r.matrix || {};
            const rq = (r.rrg_zzqz || r.rrg).quadrant;
            return `
              <div class="m-quote-row" style="grid-template-columns:minmax(0,1fr) auto" data-code="${r.code}">
                <div class="m-row-left" style="align-items:flex-start">
                  <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button>
                  <div style="min-width:0;flex:1">
                    <div class="m-row-title">${esc(r.name)} <span class="muted-text">${r.code}</span> <span class="tag-mini" style="background:#fff;border:1px solid ${quadColor(rq)};color:${quadColor(rq)}">RRG:${esc(rq)}</span></div>
                    <div class="m-matrix-tags">
                      <span class="tag-mini ${toneCls(m.w_trend?.tone)}">${esc(m.w_trend?.text)}</span>
                      <span class="tag-mini ${toneCls(m.ema_align?.tone)}">${esc(m.ema_align?.text)}</span>
                      <span class="tag-mini ${toneCls(m.macd?.tone)}">${esc(m.macd?.text)}</span>
                      <span class="tag-mini ${toneCls(m.rsi?.tone)}">RSI:${fmtNum(m.rsi?.val, 0)}</span>
                      <span class="tag-mini ${toneCls(m.obv?.tone)}">OBV:${esc(m.obv?.text)}</span>
                      <span class="tag-mini ${toneCls(m.vol_ratio?.tone)}">量:${fmtNum(m.vol_ratio?.val, 1)}x</span>
                    </div>
                  </div>
                </div>
                <div style="text-align:right">
                  ${chgPillHtml(r.pct_chg)}
                  <div class="m-row-mid-sub" style="margin-top:4px">止损 -${fmtNum(r.stop_loss_pct, 1)}%</div>
                </div>
              </div>`;
          })
          .join("");
      } else {
        mList.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const act = r.action || { label: "观望", tone: "neutral" };
            const delta = r.score_delta_5d || 0;
            return `
              <div class="m-quote-row" data-code="${r.code}">
                <div class="m-row-left">
                  <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button>
                  <div style="min-width:0">
                    <div class="m-row-title">${esc(r.name)} <span class="tag-mini ${actionTagClass(act)}">${esc(act.label)}</span></div>
                    <div class="m-row-sub">${esc(r.regime)} · 体检${r.checklist_pass}/5 · 拥挤${r.crowding_pctile_5y != null ? Math.round(r.crowding_pctile_5y) + "%" : "--"}</div>
                  </div>
                </div>
                <div class="m-row-mid">
                  <div class="m-row-mid-main">${r.total_score}分 <small class="${delta >= 0 ? "text-up" : "text-down"}">${delta >= 0 ? "+" : ""}${delta}</small></div>
                  <div class="m-row-mid-sub">盈亏 ${fmtNum(r.rr_ratio, 1)}:1</div>
                </div>
                <div>${chgPillHtml(r.pct_5d, 1)}</div>
              </div>`;
          })
          .join("");
      }
    }

    const onReset = () => {
      state.styleFilter = "all";
      if ($("filter-regime")) $("filter-regime").value = "all";
      if ($("filter-special")) $("filter-special").value = "all";
      if ($("search-sector")) $("search-sector").value = "";
      renderStyleStrip();
      renderReviewTable();
    };
    bindTableCommonInteractions(thead, tbody, onReset);
    if (mList) bindMobileListInteractions(mList, onReset);
  }

  // =========================================================================
  // 页面 3：📅 基本面排雷与估值 (fundamentals.html)
  // =========================================================================
  function renderFundKPIs() {
    const grid = $("fund-kpi-grid");
    if (!grid) return;
    const secs = state.overview.sectors || [];
    const lowVal = secs.filter((s) => s.primary_val_pctile != null && s.primary_val_pctile <= 25);
    const highDiv = secs.filter((s) => (s.dividend_yield_pct || 0) >= 3.5);
    const hotCrowd = secs.filter((s) => s.crowding_pctile_5y != null && s.crowding_pctile_5y >= 90);
    const riskWarn = secs.filter((s) => s.fund_status === "fail" || (s.forecast_neg_ratio_pct != null && s.forecast_neg_ratio_pct >= 45));

    const valDate = secs.find((s) => s.val_date)?.val_date || state.overview.meta.trade_date;
    const bond10y = state.overview.market_env?.macro?.bond10y_pct;
    if ($("fund-meta-dates")) $("fund-meta-dates").textContent = `估值日 ${valDate} ｜ 10Y国债 ${fmtNum(bond10y, 2)}%`;

    grid.innerHTML = `
      <div class="kpi-tile pass"><div class="muted-label">低估安全垫(≤25%)</div><div class="n">${lowVal.length}</div><div class="s">${lowVal.slice(0, 3).map((x) => x.name).join("、") || "暂无"}</div></div>
      <div class="kpi-tile pass"><div class="muted-label">高股息保护(≥3.5%)</div><div class="n">${highDiv.length}</div><div class="s">${highDiv.slice(0, 3).map((x) => x.name).join("、") || "暂无"}</div></div>
      <div class="kpi-tile fail"><div class="muted-label">拥挤过热(≥90%)</div><div class="n">${hotCrowd.length}</div><div class="s">${hotCrowd.slice(0, 3).map((x) => x.name).join("、") || "暂无"}</div></div>
      <div class="kpi-tile warn"><div class="muted-label">重点排雷警示</div><div class="n">${riskWarn.length}</div><div class="s">${riskWarn.slice(0, 3).map((x) => x.name).join("、") || "暂无"}</div></div>`;
  }

  function renderFundSideFeed() {
    const feed = $("fund-side-feed");
    if (!feed) return;
    const secs = state.overview.sectors || [];
    let list = [];
    if (state.fundSideTab === "risks") {
      list = secs.filter((s) => s.fund_status === "fail" || s.fund_status === "warn" || (s.crowding_pctile_5y || 0) >= 90)
        .sort((a, b) => (b.fund_status === "fail" ? 2 : 1) - (a.fund_status === "fail" ? 2 : 1));
    } else {
      list = secs.filter((s) => (s.primary_val_pctile != null && s.primary_val_pctile <= 30) || (s.dividend_yield_pct || 0) >= 3.5)
        .sort((a, b) => (a.primary_val_pctile ?? 99) - (b.primary_val_pctile ?? 99));
    }
    if (!list.length) {
      feed.innerHTML = `<div class="muted-text" style="padding:24px 12px;text-align:center">暂无对应行业</div>`;
      return;
    }
    feed.innerHTML = list
      .map((s) => {
        const flags = (s.fund_flags || []).map((f) => f.text).slice(0, 2).join("；") || `${s.val_anchor}分位 ${s.primary_val_pctile}%`;
        return `
          <div class="radar-feed-item" data-code="${s.code}">
            <div class="rf-top">
              <span class="rf-name">${esc(s.name)} <span class="tag-mini ${s.fund_status === "fail" ? "tag-fail" : s.fund_status === "warn" ? "tag-warn" : "tag-pass"}">${esc(s.fund_label)}</span></span>
              <span class="muted-text">${esc(s.val_anchor)} ${s.primary_val_pctile ?? "--"}%</span>
            </div>
            <div class="rf-cond">${esc(flags)}</div>
            <div class="rf-meta"><span>股息 ${fmtNum(s.dividend_yield_pct, 2)}%</span><span>拥挤度 ${s.crowding_pctile_5y ?? "--"}%</span></div>
          </div>`;
      })
      .join("");
    feed.querySelectorAll("[data-code]").forEach((el) => el.addEventListener("click", () => openDetail(el.dataset.code)));
  }

  function renderFundScatter() {
    const dom = $("fund-scatter-chart");
    if (!dom) return;
    if (!state.fundScatterChart) {
      state.fundScatterChart = echarts.init(dom);
      state.fundScatterChart.on("click", (p) => { if (p?.data?.code) openDetail(p.data.code); });
      window.addEventListener("resize", () => state.fundScatterChart && state.fundScatterChart.resize());
    }
    const secs = (state.overview.sectors || []).filter((s) => s.primary_val_pctile != null && s.crowding_pctile_5y != null);
    const ptColor = (s) => (s.fund_status === "fail" || s.crowding_pctile_5y >= 90 ? "#e84545" : s.primary_val_pctile <= 35 && s.crowding_pctile_5y <= 35 ? "#2962ff" : s.primary_val_pctile >= 85 || s.fund_status === "warn" ? "#d97706" : "#16a34a");

    state.fundScatterChart.setOption(
      {
        grid: { left: 46, right: 34, top: 38, bottom: 42 },
        tooltip: {
          trigger: "item",
          confine: true,
          extraCssText: "z-index: 20; pointer-events: none;",
          formatter: (p) => {
            const s = p.data?.sector;
            if (!s) return "";
            return `<div style="font-weight:700;margin-bottom:4px">${esc(s.name)} · ${esc(s.fund_label)}</div>
              <div>主锚 ${esc(s.val_anchor)} = <b>${fmtNum(s.primary_val, s.val_anchor === "PB" ? 2 : 1)}</b>（分位 <b>${s.primary_val_pctile}%</b>）</div>
              <div>交易拥挤度：<b>${s.crowding_pctile_5y}%</b> ｜ 股息率 ${fmtNum(s.dividend_yield_pct, 2)}%</div>`;
          },
        },
        xAxis: { name: "主估值锚近5年分位（%）← 越低越便宜", nameLocation: "middle", nameGap: 25, min: 0, max: 105, splitLine: { lineStyle: { color: "#edf1f7", type: "dotted" } } },
        yAxis: { name: "交易拥挤度5年分位(%)", nameGap: 14, nameTextStyle: { align: "left", padding: [0, 0, 0, -24] }, min: 0, max: 105, splitLine: { lineStyle: { color: "#edf1f7", type: "dotted" } } },
        series: [
          {
            type: "scatter",
            data: secs.map((s) => ({
              value: [s.primary_val_pctile, s.crowding_pctile_5y],
              code: s.code,
              name: s.name,
              sector: s,
              symbolSize: state.styleFilter === "all" || state.styleFilter === s.group ? 13 : 8,
              label: { position: s.primary_val_pctile >= 76 ? "left" : "right" },
              itemStyle: { color: ptColor(s), opacity: state.styleFilter === "all" || state.styleFilter === s.group ? 0.92 : 0.22, borderColor: "#fff", borderWidth: 1.5 },
            })),
            label: { show: true, formatter: (p) => p.data.name, position: "right", distance: 4, fontSize: 11, color: "#151922" },
            labelLayout: { hideOverlap: true },
            markArea: {
              silent: true,
              itemStyle: { opacity: 0.42 },
              data: [
                [{ xAxis: 0, yAxis: 0, itemStyle: { color: "#eef3ff" } }, { xAxis: 35, yAxis: 35 }],
                [{ xAxis: 75, yAxis: 75, itemStyle: { color: "#fff2f2" } }, { xAxis: 100, yAxis: 100 }],
              ],
            },
            markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#94a3b8", width: 1 }, data: [{ xAxis: 50 }, { yAxis: 50 }] },
          },
        ],
      },
      true
    );
  }

  function renderFundTable() {
    const thead = $("fund-thead"), tbody = $("fund-tbody"), mList = $("fund-mobile-list");
    if (!thead || !tbody) return;
    const specialF = $("fund-filter-special")?.value || "all";
    const anchorF = $("fund-filter-anchor")?.value || "all";
    const fShort = anchorF === "PB"
      ? "PB主锚：周期/金融重资产按市净率+股息评估，防底部高PE误判"
      : anchorF === "PE"
        ? "PE主锚：消费/科技/医药按盈利估值5年分位评估"
        : "排雷与估值：左下方低估低拥挤安全垫厚，右上方过热防杀估值";
    const fFull = "基本面排雷用途：按行业专属主估值锚（周期金融看PB+股息利差，消费科技看PE）叠加ST占比、亏损率、近150日业绩预亏与≥30%高质押筛查雷区，避免在基本面暴雷或拥挤过热板块踩坑。";
    setHintStrip("fund-filter-desc", fShort, fFull);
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
    if (kw) rows = rows.filter((r) => r.name.toLowerCase().includes(kw) || r.code.includes(kw) || (r.fund_flags || []).map((f) => f.text).join(" ").toLowerCase().includes(kw));

    const dir = state.sortDir === "asc" ? 1 : -1;
    const getVal = (r, k) => (k === "name" ? r.name : k === "primary_val_pctile" ? r.primary_val_pctile ?? 999 : r[k] ?? -999999);
    rows.sort((a, b) => {
      const va = getVal(a, state.sortKey), vb = getVal(b, state.sortKey);
      return typeof va === "string" ? va.localeCompare(vb, "zh-CN") * dir : (va - vb) * dir;
    });
    state.filteredCodes = rows.map((r) => r.code);
    const arrow = (k) => (state.sortKey === k ? (state.sortDir === "asc" ? " ▲" : " ▼") : "");

    thead.innerHTML = `
      <tr>
        <th data-sort="name">申万一级行业${arrow("name")}</th>
        <th data-sort="primary_val_pctile">主估值锚(分位)${arrow("primary_val_pctile")}</th>
        <th data-sort="pe">PE / PB${arrow("pe")}</th>
        <th data-sort="dividend_yield_pct">股息/利差${arrow("dividend_yield_pct")}</th>
        <th data-sort="crowding_pctile_5y">拥挤度${arrow("crowding_pctile_5y")}</th>
        <th data-sort="forecast_neg_ratio_pct">业绩预告${arrow("forecast_neg_ratio_pct")}</th>
        <th data-sort="loss_ratio_pct">亏损占比${arrow("loss_ratio_pct")}</th>
        <th data-sort="st_ratio_pct">ST / 质押${arrow("st_ratio_pct")}</th>
        <th>排雷结论</th>
      </tr>`;

    if (!rows.length) {
      const empty = `暂无匹配行业 <button class="btn btn-outline btn-xs" id="btn-reset-filters" style="margin-left:8px">重置筛选</button>`;
      tbody.innerHTML = `<tr><td colspan="9" class="table-empty-cell">${empty}</td></tr>`;
      if (mList) mList.innerHTML = `<div class="table-empty-cell">${empty}</div>`;
    } else {
      tbody.innerHTML = rows
        .map((r) => {
          const isStar = state.stars.has(r.code);
          const p = r.primary_val_pctile;
          const pColor = p == null ? "#94a3b8" : p >= 85 ? "#e84545" : p <= 25 ? "#2962ff" : "#64748b";
          const crd = r.crowding_pctile_5y;
          const crdCls = crd != null && crd >= 90 ? "tag-fail" : crd != null && crd >= 75 ? "tag-warn" : crd != null && crd <= 15 ? "tag-pass" : "tag-neutral";
          const fundCls = r.fund_status === "fail" ? "tag-fail" : r.fund_status === "warn" ? "tag-warn" : "tag-pass";
          return `
            <tr data-code="${r.code}">
              <td><div class="sector-cell"><button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button><div><div class="sector-name">${esc(r.name)}</div><div class="sector-code">${r.code} · 主锚${esc(r.val_anchor)}</div></div></div></td>
              <td><div><strong>${esc(r.val_anchor)} ${fmtNum(r.primary_val, r.val_anchor === "PB" ? 2 : 1)}</strong> <span class="muted-text">(${p != null ? p + "%" : "--"})</span></div><div class="pct-bar-mini"><div class="pct-bar-fill" style="width:${p || 0}%;background:${pColor}"></div></div></td>
              <td><div>PE ${fmtNum(r.pe, 1)}</div><div class="muted-text">PB ${fmtNum(r.pb, 2)}</div></td>
              <td><div style="font-weight:700">${fmtNum(r.dividend_yield_pct, 2)}%</div><div class="muted-text">${r.div_bond_spread_pct != null ? `${r.div_bond_spread_pct >= 0 ? "+" : ""}${r.div_bond_spread_pct}%` : "--"}</div></td>
              <td><span class="tag-mini ${crdCls}">${crd != null ? Math.round(crd) + "%" : "--"}</span></td>
              <td>${r.forecast_total ? `喜${r.forecast_pos}/弱${r.forecast_neg}` : '<span class="muted-text">样本少</span>'}</td>
              <td class="${(r.loss_ratio_pct || 0) >= 30 ? "text-fail" : ""}">${r.loss_ratio_pct != null ? r.loss_ratio_pct + "%" : "--"}</td>
              <td><span class="${(r.st_ratio_pct || 0) >= 5 ? "text-warn" : ""}">ST ${r.st_ratio_pct ?? 0}%</span><div class="muted-text">质押 ${r.high_pledge_ratio_pct ?? 0}%</div></td>
              <td><span class="tag-mini ${fundCls}" title="${esc((r.fund_flags || []).map((f) => f.text).join("；"))}">${esc(r.fund_label)}</span></td>
            </tr>`;
        })
        .join("");

      if (mList) {
        mList.innerHTML = rows
          .map((r) => {
            const isStar = state.stars.has(r.code);
            const fundCls = r.fund_status === "fail" ? "tag-fail" : r.fund_status === "warn" ? "tag-warn" : "tag-pass";
            const p = r.primary_val_pctile;
            const pCls = p == null ? "flat" : p >= 85 ? "up" : p <= 25 ? "down" : "flat";
            return `
              <div class="m-quote-row" data-code="${r.code}">
                <div class="m-row-left">
                  <button class="star-btn ${isStar ? "starred" : ""}" data-star="${r.code}">${isStar ? "★" : "☆"}</button>
                  <div style="min-width:0">
                    <div class="m-row-title">${esc(r.name)} <span class="tag-mini ${fundCls}">${esc(r.fund_label)}</span></div>
                    <div class="m-row-sub">股息 ${fmtNum(r.dividend_yield_pct, 2)}% · 拥挤 ${r.crowding_pctile_5y ?? "--"}% · ST ${r.st_ratio_pct ?? 0}%</div>
                  </div>
                </div>
                <div class="m-row-mid">
                  <div class="m-row-mid-main">${esc(r.val_anchor)} ${fmtNum(r.primary_val, r.val_anchor === "PB" ? 2 : 1)}</div>
                  <div class="m-row-mid-sub">亏损 ${r.loss_ratio_pct ?? "--"}%</div>
                </div>
                <div><span class="chg-pill ${pCls}" style="${p != null && p <= 25 ? "background:#2962ff" : ""}">${p != null ? "分位" + Math.round(p) + "%" : "--"}</span></div>
              </div>`;
          })
          .join("");
      }
    }

    const onReset = () => {
      state.styleFilter = "all";
      if ($("fund-filter-special")) $("fund-filter-special").value = "all";
      if ($("fund-filter-anchor")) $("fund-filter-anchor").value = "all";
      if ($("fund-search")) $("fund-search").value = "";
      renderStyleStrip();
      renderFundScatter();
      renderFundTable();
    };
    bindTableCommonInteractions(thead, tbody, onReset);
    if (mList) bindMobileListInteractions(mList, onReset);
  }

  function bindTableCommonInteractions(thead, tbody, onReset) {
    thead.querySelectorAll("th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const k = th.dataset.sort;
        if (state.sortKey === k) state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
        else { state.sortKey = k; state.sortDir = k === "name" || k === "primary_val_pctile" ? "asc" : "desc"; }
        renderPageTable();
      });
    });
    tbody.querySelectorAll("[data-star]").forEach((btn) => {
      btn.addEventListener("click", (e) => { e.stopPropagation(); toggleStar(btn.dataset.star); });
    });
    tbody.querySelectorAll("tr[data-code]").forEach((tr) => tr.addEventListener("click", () => openDetail(tr.dataset.code)));
    const resetBtn = $("btn-reset-filters");
    if (resetBtn) resetBtn.addEventListener("click", onReset);
  }

  function bindMobileListInteractions(mList, onReset) {
    mList.querySelectorAll("[data-star]").forEach((btn) => {
      btn.addEventListener("click", (e) => { e.stopPropagation(); toggleStar(btn.dataset.star); });
    });
    mList.querySelectorAll(".m-quote-row[data-code]").forEach((row) => row.addEventListener("click", () => openDetail(row.dataset.code)));
    const rb = mList.querySelector("#btn-reset-filters, #btn-reset-filters-m");
    if (rb) rb.addEventListener("click", onReset);
  }

  // =========================================================================
  // 共享组件：单行业详情页（首屏建议卡 + K线 + 4分段Tab）
  // =========================================================================
  function hideAllChartTooltips() {
    try { state.rrgChart?.dispatchAction({ type: "hideTip" }); } catch (_) {}
    try { state.fundScatterChart?.dispatchAction({ type: "hideTip" }); } catch (_) {}
    try { state.klineChart?.dispatchAction({ type: "hideTip" }); } catch (_) {}
    try { state.cfBroadChart?.dispatchAction({ type: "hideTip" }); } catch (_) {}
    try { state.cfMarginChart?.dispatchAction({ type: "hideTip" }); } catch (_) {}
  }

  function setDetailViewMode(mode) {
    state.detailMode = mode;
    const isIdx = mode === "index";
    $("d-star-btn")?.classList.toggle("hidden", isIdx);
    $("d-advice-banner")?.classList.toggle("hidden", isIdx);
    $("d-warnings-row")?.classList.toggle("hidden", isIdx);
    $("detail-tabs-nav")?.classList.toggle("hidden", isIdx);
    document.querySelectorAll(".detail-tab-pane").forEach((p) => {
      if (isIdx) p.classList.add("hidden");
      else p.classList.remove("hidden");
    });
    $("index-metrics-panel")?.classList.toggle("hidden", !isIdx);
    $("btn-period-etf")?.classList.toggle("hidden", isIdx);
    const mkLbl = $("chk-markers")?.closest("label");
    if (mkLbl) mkLbl.classList.toggle("hidden", isIdx);
  }

  function syncPeriodButtons() {
    $("kline-period-group")?.querySelectorAll(".seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.period === state.klinePeriod);
    });
  }

  async function openIndexDetail(idxCode) {
    hideAllChartTooltips();
    $("detail-overlay").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    setDetailViewMode("index");
    try {
      let det = state.indexCache[idxCode];
      if (!det) {
        let resp = await fetch(`${state.activeDataBase}/indices/${idxCode}.json?t=${Date.now()}`);
        if (!resp.ok && state.activeDataBase !== "./data") resp = await fetch(`./data/indices/${idxCode}.json?t=${Date.now()}`);
        if (!resp.ok) throw new Error("指数详情数据读取失败");
        det = await resp.json();
        state.indexCache[idxCode] = det;
      }
      const liveIdx = (state.overview?.market_env?.indices || []).find((x) => x.code === idxCode);
      if (liveIdx) {
        det.summary = { ...det.summary, ...liveIdx };
        if (det.daily_kline?.length && liveIdx.close > 0) {
          const lb = det.daily_kline[det.daily_kline.length - 1];
          if (!liveIdx.date || liveIdx.date === lb.d) {
            lb.c = liveIdx.close;
            lb.h = Math.max(lb.h, liveIdx.close);
            lb.l = Math.min(lb.l, liveIdx.close);
            lb.p = liveIdx.pct_chg ?? lb.p;
          }
        }
      }
      state.currentIndexDetail = det;
      if (state.lastOpenedMode !== "index" || state.klinePeriod === "etf") {
        state.klinePeriod = "min1";
        state.lastOpenedMode = "index";
      }
      syncPeriodButtons();
      syncKlineControlStates();
      renderIndexDetail(det);
    } catch (e) {
      showToast("加载指数行情失败：" + e.message);
    }
  }

  function renderIndexDetail(det) {
    const s = det.summary || {};
    const ind = det.indicators || {};
    $("d-code").textContent = det.code || s.code || "";
    $("d-name").textContent = det.name || s.name || "";
    $("d-regime").textContent = s.trend_label || "宽基指数";
    const pctEl = $("d-pct");
    pctEl.textContent = `${fmtNum(s.close, 2)} (${fmtPct(s.pct_chg)})`;
    pctEl.className = "pct-big " + pctClass(s.pct_chg);
    if ($("idx-trend-sub")) {
      $("idx-trend-sub").textContent = `5日 ${fmtPct(s.pct_5d, 1)} · 20日 ${fmtPct(s.pct_20d, 1)} · 量比 ${fmtNum(ind.vol_ratio, 2)}`;
    }
    const grid = $("index-metrics-grid");
    if (grid) {
      const items = [
        ["MA5 / MA10", `${fmtNum(ind.ma5, 2)} / ${fmtNum(ind.ma10, 2)}`],
        ["MA20 / MA60", `${fmtNum(ind.ma20, 2)} / ${fmtNum(ind.ma60, 2)}`],
        ["EMA20 / EMA60", `${fmtNum(ind.ema20, 2)} / ${fmtNum(ind.ema60, 2)}`],
        ["MACD (DIF/DEA)", `${fmtNum(ind.dif, 2)} / ${fmtNum(ind.dea, 2)}`],
        ["KDJ (K/D/J)", `${fmtNum(ind.k, 1)} / ${fmtNum(ind.d, 1)} / ${fmtNum(ind.j, 1)}`],
        ["RSI(14) / ADX", `${fmtNum(ind.rsi, 1)} / ${fmtNum(ind.adx, 1)}`],
        ["参考支撑位", `<span class="text-down">${fmtNum(ind.support, 2)}</span>`],
        ["参考阻力位", `<span class="text-up">${fmtNum(ind.resistance, 2)}</span>`],
      ];
      grid.innerHTML = items.map(([k, v]) => `<div class="idx-m-card"><span class="idx-m-k">${k}</span><span class="idx-m-v">${v}</span></div>`).join("");
    }
    renderKlineChart();
  }

  async function openDetail(code) {
    hideAllChartTooltips();
    $("detail-overlay").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    setDetailViewMode("sector");
    try {
      let detail = state.sectorCache[code];
      if (!detail) {
        let resp = await fetch(`${state.activeDataBase}/sectors/${code}.json?t=${Date.now()}`);
        if (!resp.ok && state.activeDataBase !== "./data") resp = await fetch(`./data/sectors/${code}.json?t=${Date.now()}`);
        if (!resp.ok) throw new Error("行业详情文件读取失败");
        detail = await resp.json();
        if (state.lastLive) applyLiveToSingleDetail(code, detail, state.lastLive);
        state.sectorCache[code] = detail;
      }
      state.currentDetail = detail;
      if (state.lastOpenedMode === "index") {
        state.klinePeriod = "daily";
        state.lastOpenedMode = "sector";
      }
      const hasEtfKline = Array.isArray(detail.primary_etf_kline) && detail.primary_etf_kline.length >= 20;
      $("btn-period-etf").disabled = !hasEtfKline;
      if (state.klinePeriod === "etf" && !hasEtfKline) {
        state.klinePeriod = "daily";
      }
      syncPeriodButtons();
      syncKlineControlStates();
      renderDetail(detail);
    } catch (e) {
      showToast("加载行业详情失败：" + e.message);
    }
  }

  function syncKlineControlStates() {
    const isMin = state.klinePeriod === "min1" || state.klinePeriod === "min5";
    $("kline-overlay-toggles")?.classList.toggle("hidden", isMin);
    $("subchart-group")?.classList.toggle("hidden", isMin);
    $("kline-range-bar")?.classList.toggle("hidden", isMin);
    const mk = $("chk-markers");
    if (!mk) return;
    const isDaily = state.klinePeriod === "daily" && state.detailMode === "sector";
    mk.disabled = !isDaily;
    const lbl = mk.closest("label");
    if (lbl) {
      lbl.classList.toggle("disabled", !isDaily);
      lbl.title = isDaily ? "在指数日线上标注近1年历史买点" : "历史买点打点仅在「指数日线」视图可用";
    }
  }

  function stepDetail(offset) {
    if (state.detailMode === "index") {
      const cur = state.currentIndexDetail?.code;
      const broadList = (state.overview?.market_env?.capital_flow?.etfs || []).map((x) => x.code);
      const idxList = (state.overview?.market_env?.indices || []).map((x) => x.code);
      const inds = broadList.includes(cur) ? broadList : idxList;
      const idx = inds.indexOf(cur);
      if (idx === -1 || !inds.length) return;
      openIndexDetail(inds[(idx + offset + inds.length) % inds.length]);
      return;
    }
    if (!state.currentDetail) return;
    const list = state.filteredCodes.length ? state.filteredCodes : (state.overview?.sectors || []).map((x) => x.code);
    const idx = list.indexOf(state.currentDetail.summary.code);
    if (idx === -1 || !list.length) return;
    openDetail(list[(idx + offset + list.length) % list.length]);
  }

  function closeDetail() {
    hideAllChartTooltips();
    if (!$("detail-overlay")) return;
    $("detail-overlay").classList.add("hidden");
    document.body.style.overflow = "";
  }

  function renderDetail(detail) {
    const s = detail.summary;
    updateDrawerStar(s.code);
    $("d-code").textContent = s.code;
    $("d-name").textContent = s.name;
    $("d-regime").textContent = s.regime;
    const pctEl = $("d-pct");
    pctEl.textContent = `${fmtNum(s.close, 2)} (${fmtPct(s.pct_chg)})`;
    pctEl.className = "pct-big " + pctClass(s.pct_chg);

    const delta = s.score_delta_5d || 0;
    if ($("d-score-line")) {
      $("d-score-line").textContent = `v4四维分 ${s.total_score}（5日Δ ${delta >= 0 ? "+" : ""}${delta} · 趋${s.dim_scores.trend}/动${s.dim_scores.momentum}/拥低波${s.dim_scores.volume}/估值${s.dim_scores.osc}）`;
    }

    // 首屏 1：💡 综合决策建议参谋卡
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
      const posText = scale > 0 ? `${fmtMoney(recMoney)} <small style="font-size:11.5px">(${recPct.toFixed(1)}%)</small>` : `暂不建仓 <small style="font-size:11.5px">(0%)</small>`;
      const posSub = scale === 1 ? "按五步风控上限执行" : scale > 0 ? "受限折半试错，严守止损" : act.code === "avoid_risk" ? "触发风险/空头红线" : "等待触发条件后再建仓";

      advEl.innerHTML = `
        <div class="advice-main">
          <div class="advice-top">
            <span class="advice-rating-pill tone-${act.tone || "neutral"}">💡 ${esc(act.label)}</span>
            ${act.horizon?.tag ? `<span class="horizon-pill">⏱ ${esc(act.horizon.tag)}</span>` : ""}
            ${(act.constraints || []).slice(0, 3).map((c) => `<span class="tag-mini tag-warn">${esc(c)}</span>`).join("")}
          </div>
          <p class="advice-text">${esc(act.one_liner)}</p>
          <div class="advice-trigger"><strong>关键触发/防守：</strong>${esc(act.trigger_condition)}</div>
          ${act.horizon?.basis ? `<div class="advice-horizon-basis"><strong>适用期与依据：</strong>${esc(act.horizon.window || "")}（${esc(act.horizon.basis)}）</div>` : ""}
        </div>
        <div class="advice-pos-box">
          <div class="muted-label">结合你账户资金建议上限</div>
          <div class="advice-pos-val">${posText}</div>
          <div class="muted-text">${posSub}</div>
        </div>`;
      advEl.classList.remove("hidden");
    }

    const warnRow = $("d-warnings-row");
    const warns = detail.risk_panel.warnings || [];
    if (warns.length) {
      warnRow.innerHTML = warns.map((w) => `<span class="warn-chip ${w.level}" title="${esc(w.detail)}">⚠ ${esc(w.label)}</span>`).join("");
      warnRow.classList.remove("hidden");
    } else warnRow.classList.add("hidden");

    const re = detail.regime_explain;
    if ($("d-regime-mask-hint")) $("d-regime-mask-hint").textContent = `当前行情启用：${(re.active_indicators || []).slice(0, 3).join("、")} ｜ 自动屏蔽：${(re.masked_indicators || [])[0] || "无"}`;
    const stIcon = { pass: "✓ 通过", warn: "△ 谨慎", fail: "✕ 未过" };
    $("d-checklist-grid").innerHTML = (detail.checklist || [])
      .map((c) => `<div class="chk-card st-${c.status}"><div class="chk-card-top"><span>STEP ${c.step} · ${esc(c.name)}</span><span>${stIcon[c.status] || ""}</span></div><div class="chk-card-sum">${esc(c.summary)}</div><div class="chk-card-dtl">${esc(c.detail)}</div></div>`)
      .join("");

    const rp = detail.risk_panel;
    const rrEl = $("d-rr-pill");
    rrEl.textContent = `盈亏比 ${fmtNum(rp.rr_ratio, 2)}:1 · ${rp.rr_grade}`;
    rrEl.className = "tag-mini " + (rp.rr_ratio >= 2 ? "tag-pass" : "tag-warn");
    $("d-risk-levels").innerHTML = `
      <div class="rl-item"><div class="rl-label">综合参考止损</div><div class="rl-val text-down">${fmtNum(rp.ref_stop, 2)} (-${fmtNum(rp.stop_loss_pct, 1)}%)</div></div>
      <div class="rl-item"><div class="rl-label">1.5ATR / 支撑</div><div class="rl-val">${fmtNum(rp.atr_stop, 2)} / ${fmtNum(rp.struct_stop, 2)}</div></div>
      <div class="rl-item"><div class="rl-label">上方阻力</div><div class="rl-val text-up">${fmtNum(rp.resistance, 2)} (+${fmtNum(rp.upside_pct, 1)}%)</div></div>`;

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
      if (e.price) opts.push({ val: `etf_${idx}`, label: `${e.alias || e.name}(${e.code}) · ¥${e.price} · 止损-${e.atr_stop_pct}%`, price: e.price, stopPct: e.atr_stop_pct, isEtf: true });
    });
    opts.push({ val: "index", label: `${detail.summary.name}指数口径 · 止损-${detail.risk_panel.stop_loss_pct}%`, price: null, stopPct: detail.risk_panel.stop_loss_pct, isEtf: false });
    sel._opts = opts;
    sel.innerHTML = opts.map((o) => `<option value="${o.val}">${esc(o.label)}</option>`).join("");
    syncCustomSelect(sel);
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

    let binding = "单笔止损约束";
    if (finalMoney === byMarketFactor && mktFactor < 1.0 && byMarketFactor < byRiskStop) binding = `大盘环境系数(×${mktFactor})约束`;
    else if (finalMoney === bySectorCap && bySectorCap < byRiskStop) binding = `单行业上限(${secCapPct}%)约束`;

    let sharesHtml = "";
    if (chosen.isEtf && chosen.price > 0) {
      const shares = Math.floor(finalMoney / chosen.price / 100) * 100;
      sharesHtml = `<div>ETF 建议上限：<strong>${shares.toLocaleString()} 份</strong>（约 ${fmtMoney(shares * chosen.price)}）</div>`;
    }
    $("calc-output").innerHTML = `
      <div class="calc-out-main"><span>风控安全上限</span><span class="calc-money">${fmtMoney(finalMoney)} <small style="font-size:11.5px;color:#e2e8f0">(${finalPct.toFixed(1)}%)</small></span></div>
      <div class="calc-out-sub">${sharesHtml}<div>主导：<strong>${binding}</strong> ｜ 止损最大亏 ${fmtMoney(finalMoney * (stopPct / 100))}</div></div>`;
  }

  function renderEtfCard(detail) {
    const etfs = detail.etfs;
    $("d-etf-pure-tag").textContent = etfs.has_pure_etf ? "纯正行业ETF" : "⚠ 无纯正ETF";
    const items = etfs.items || [];
    if (!items.length) { $("d-etf-list").innerHTML = `<div class="muted-text">${esc(etfs.note || "暂无对应ETF")}</div>`; return; }
    $("d-etf-list").innerHTML =
      `<div class="muted-text" style="margin-bottom:6px">${esc(etfs.note)}</div>` +
      items.map((e, idx) => {
        const liqCls = e.liquidity_grade === "高" ? "tag-pass" : e.liquidity_grade === "中" ? "tag-neutral" : "tag-warn";
        return `
          <div class="etf-item">
            <div class="etf-top"><span>${esc(e.alias || e.name)} <small class="muted-text">${e.code}</small></span><span class="${pctClass(e.pct_chg)}">¥${fmtNum(e.price, 3)} (${fmtPct(e.pct_chg)})</span></div>
            <div class="etf-meta"><span>20日均额 <strong>${fmtWan(e.ma20_amount_wan)}</strong> <span class="tag-mini ${liqCls}">流动:${esc(e.liquidity_grade)}</span></span><span>${esc(e.trend_label)}</span></div>
            <div class="etf-meta"><span>对齐20日偏离 ${fmtPct(e.tracking_diff_20d, 2)} ｜ 60日相关 ${fmtNum(e.corr_60d, 2)}</span><a href="javascript:void(0)" class="text-info" data-pick-etf="etf_${idx}" style="font-weight:700;text-decoration:none">带入计算器 ↑</a></div>
          </div>`;
      }).join("");
    $("d-etf-list").querySelectorAll("[data-pick-etf]").forEach((a) => {
      a.addEventListener("click", () => {
        const sel = $("calc-target-select");
        sel.value = a.dataset.pickEtf;
        const chosen = (sel._opts || []).find((o) => o.val === sel.value);
        if (chosen) $("calc-stop-pct").value = chosen.stopPct;
        recalcPosition();
        showToast("已带入所选 ETF 与 ATR 止损幅度");
      });
    });
  }

  function renderFundamentalCard(detail) {
    const f = detail.fundamentals;
    const badge = $("d-fund-badge");
    badge.textContent = `${f.label} · 主锚${f.val_anchor}`;
    badge.className = "tag-mini " + (f.status === "fail" ? "tag-fail" : f.status === "warn" ? "tag-warn" : "tag-pass");
    const pctColor = (p) => (p == null ? "#94a3b8" : p >= 85 ? "#e84545" : p <= 25 ? "#2962ff" : "#64748b");
    const flagsHtml = (f.flags || []).map((fl) => `<div class="flag-item flag-${fl.type}">${esc(fl.text)}</div>`).join("");
    $("d-fund-body").innerHTML = `
      <div class="fund-kv-grid">
        <div class="fund-kv ${f.val_anchor === "PE" ? "anchor-main" : ""}"><div class="rl-label">${f.val_anchor === "PE" ? "★主锚 " : ""}PE（分位 ${f.pe_pctile_5y ?? "--"}%）</div><div class="rl-val">${fmtNum(f.pe, 1)} <small class="muted-text">股息 ${fmtNum(f.dividend_yield_pct, 2)}%</small></div><div class="pct-bar-mini"><div class="pct-bar-fill" style="width:${f.pe_pctile_5y || 0}%;background:${pctColor(f.pe_pctile_5y)}"></div></div></div>
        <div class="fund-kv ${f.val_anchor === "PB" ? "anchor-main" : ""}"><div class="rl-label">${f.val_anchor === "PB" ? "★主锚 " : ""}PB（分位 ${f.pb_pctile_5y ?? "--"}%）</div><div class="rl-val">${fmtNum(f.pb, 2)} <small class="muted-text">亏损 ${f.loss_ratio_pct ?? "--"}%</small></div><div class="pct-bar-mini"><div class="pct-bar-fill" style="width:${f.pb_pctile_5y || 0}%;background:${pctColor(f.pb_pctile_5y)}"></div></div></div>
        <div class="fund-kv"><div class="rl-label">近150天业绩预告</div><div class="rl-val">${f.forecast_total ? `喜${f.forecast_pos}/弱${f.forecast_neg}` : "样本较少"}</div></div>
        <div class="fund-kv"><div class="rl-label">ST / 高质押(≥30%)</div><div class="rl-val">${f.st_ratio_pct}% / ${f.high_pledge_ratio_pct}%</div></div>
      </div>
      <div class="flag-list">${flagsHtml || '<div class="muted-text">估值与排雷指标中性正常。</div>'}</div>`;
  }

  function renderBreadthCard(detail) {
    const b = detail.breadth;
    const crd = b.crowding_pctile_5y;
    const crdCls = crd != null && crd >= 90 ? "tag-fail" : crd != null && crd >= 75 ? "tag-warn" : crd != null && crd <= 15 ? "tag-pass" : "tag-neutral";
    $("d-breadth-meta").innerHTML = `拥挤度 <span class="tag-mini ${crdCls}">${crd != null ? Math.round(crd) + "%" : "--"} ${esc(b.crowding_label || "")}</span>`;
    const rows = (b.top_gainers || [])
      .map((st) => `<tr><td><strong>${esc(st.name)}</strong> <span class="muted-text">${st.code}</span></td><td class="${pctClass(st.pct_chg)}" style="font-weight:700">${fmtPct(st.pct_chg)}</td><td>${fmtNum(st.amount_yi, 1)}亿</td><td>${fmtNum(st.turnover, 1)}%</td></tr>`)
      .join("");
    $("d-breadth-body").innerHTML = `
      <div class="breadth-bar-wrap"><div class="breadth-bar-up" style="width:${b.up_ratio_pct || 50}%"></div></div>
      <div class="breadth-row-meta" style="margin-bottom:6px"><span class="text-up">涨 <strong>${b.up_count}</strong> (${b.up_ratio_pct ?? "--"}%)</span><span class="text-down">跌 <strong>${b.down_count}</strong></span><span class="muted-text">涨停 ${b.limit_up_count}</span></div>
      <table class="top-stocks-table"><thead><tr><th>领涨代表股(Top5)</th><th>涨跌</th><th>成交额</th><th>换手</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="muted-text">暂无</td></tr>'}</tbody></table>`;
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
    const regLabel = reg === "tailwind" ? "仅大盘顺风" : reg === "headwind" ? "仅大盘逆风" : "全部环境";
    const rowHtml = (label, stat) => {
      const cell = (h) => h?.win_rate == null ? `<span class="muted-text">--</span>` : `<div><strong>${h.win_rate}%</strong> <small class="muted-text">${h.pl_ratio ? `赔${h.pl_ratio}` : ""}</small></div><div class="${pctClass(h.avg_ret)}" style="font-size:11px">均${fmtPct(h.avg_ret, 1)} / 撤${fmtNum(h.median_mdd, 1)}%</div>`;
      return `<tr><td><strong>${label}</strong> <span class="muted-text">(n=${stat.count})</span></td><td>${cell(stat.horizons?.["5"])}</td><td>${cell(stat.horizons?.["10"])}</td><td>${cell(stat.horizons?.["20"])}</td></tr>`;
    };
    $("bt-table-wrap").innerHTML = `
      <table class="bt-table"><thead><tr><th>样本（${esc(sig)} · ${regLabel}）</th><th>5日</th><th>10日</th><th>20日</th></tr></thead><tbody>${rowHtml(detail.summary.name, secStat)}${rowHtml("全31行业基准", mktStat)}</tbody></table>
      <div class="muted-text" style="margin-top:6px">口径：近 ${detail.backtest.lookback_days} 交易日无未来函数统计；“赔”=均盈÷均亏。</div>`;
  }

  // 生成标准 A 股 242 分钟交易时间轴 (09:30~11:30, 13:00~15:00)
  function buildAsharesMinuteSlots() {
    const slots = [];
    const pushRange = (h1, m1, h2, m2) => {
      for (let t = h1 * 60 + m1; t <= h2 * 60 + m2; t++) {
        const hh = String(Math.floor(t / 60)).padStart(2, "0");
        const mm = String(t % 60).padStart(2, "0");
        slots.push(`${hh}:${mm}`);
      }
    };
    pushRange(9, 30, 11, 30);
    pushRange(13, 0, 15, 0);
    return slots;
  }
  const ASHARE_MINUTE_SLOTS = buildAsharesMinuteSlots();

  function getMinuteTargetMeta() {
    if (state.detailMode === "index" && state.currentIndexDetail) {
      const d = state.currentIndexDetail;
      const isEtfSym = /^(sh5|sz15)/.test(d.symbol || "");
      return { sym: d.symbol, label: `${d.name}(${d.code})`, digits: isEtfSym ? 3 : 2, isIndex: !isEtfSym, corrNote: isEtfSym ? "国家队核心宽基ETF实时逐分钟分时" : "官方指数实时逐分钟分时" };
    }
    const d = state.currentDetail;
    const pe = d?.etfs?.items?.[0];
    if (pe?.symbol) {
      const corrTxt = pe.corr_60d != null ? `60日相关性 r=${pe.corr_60d}` : (d.etfs?.has_pure_etf ? "行业代表ETF" : "宽基参考ETF");
      return { sym: pe.symbol, label: `${pe.alias || pe.name}(${pe.code})`, digits: 3, isIndex: false, corrNote: `分时标的：${pe.alias || pe.name} · ${corrTxt}` };
    }
    return { sym: "sh000985", label: "中证全指(参考)", digits: 2, isIndex: true, corrNote: "无纯正ETF，参考中证全指分时" };
  }

  async function fetchQqMinuteData(sym, mode) {
    const key = `${sym}_${mode}`;
    const cached = state.minuteCache[key];
    if (cached && Date.now() - cached.ts < 20000) return cached.data;
    const endpoint = mode === "min5"
      ? `https://web.ifzq.gtimg.cn/appstock/app/day/query?code=${sym}&_=${Date.now()}`
      : `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}&_=${Date.now()}`;
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), 7000);
    try {
      const r = await fetch(endpoint, { signal: ctrl.signal, cache: "no-store" });
      clearTimeout(tm);
      if (!r.ok) throw new Error("分时接口响应异常");
      const j = await r.json();
      const node = j?.data?.[sym];
      if (!node) throw new Error("暂无分时数据");
      const qt = node.qt?.[sym] || [];
      let preClose = Number(qt[4]) || 0;
      let parsed;
      if (mode === "min5") {
        const daysArr = [...(node.data || [])].reverse();
        const times = [], prices = [], avgs = [], vols = [], colors = [];
        if (daysArr.length && Number(daysArr[0].prec) > 0) preClose = Number(daysArr[0].prec);
        let prevPrice = preClose;
        daysArr.forEach((dayObj) => {
          const dtStr = String(dayObj.date || "");
          const md = dtStr.length === 8 ? `${dtStr.slice(4, 6)}-${dtStr.slice(6, 8)}` : dtStr;
          let prevCumVol = 0, runSum = 0, runCnt = 0;
          (dayObj.data || []).forEach((line, idx) => {
            const p = String(line).trim().split(/\s+/);
            if (p.length < 3) return;
            const hhmm = `${p[0].slice(0, 2)}:${p[0].slice(2, 4)}`;
            const pr = Number(p[1]), cVol = Number(p[2]) || 0, cAmt = Number(p[3]) || 0;
            const dVol = Math.max(0, cVol - prevCumVol);
            prevCumVol = cVol;
            runSum += pr; runCnt++;
            let avgP = runSum / runCnt;
            if (cAmt > 0 && cVol > 0) {
              const rawAvg = cAmt / (cVol * 100);
              if (rawAvg > pr * 0.85 && rawAvg < pr * 1.15) avgP = rawAvg;
            }
            if (idx % 2 === 0 || idx === (dayObj.data.length - 1)) {
              times.push(`${md} ${hhmm}`);
              prices.push(pr);
              avgs.push(Number(avgP.toFixed(4)));
              vols.push(dVol);
              colors.push(pr >= prevPrice ? "rgba(232,69,69,0.65)" : "rgba(22,163,74,0.65)");
            }
            prevPrice = pr;
          });
        });
        parsed = { mode: "min5", date: daysArr.length ? `${daysArr[0].date}~${daysArr[daysArr.length - 1].date}` : "", preClose, times, prices, avgs, vols, colors, lastPrice: prices[prices.length - 1], lastAvg: avgs[avgs.length - 1] };
      } else {
        const rawPts = node.data?.data || [];
        const dtStr = String(node.data?.date || "");
        const bySlot = new Map();
        let prevCumVol = 0, runSum = 0, runCnt = 0, prevP = preClose;
        rawPts.forEach((line) => {
          const p = String(line).trim().split(/\s+/);
          if (p.length < 3) return;
          const hhmm = `${p[0].slice(0, 2)}:${p[0].slice(2, 4)}`;
          const pr = Number(p[1]), cVol = Number(p[2]) || 0, cAmt = Number(p[3]) || 0;
          const dVol = Math.max(0, cVol - prevCumVol);
          prevCumVol = cVol;
          runSum += pr; runCnt++;
          let avgP = runSum / runCnt;
          if (cAmt > 0 && cVol > 0) {
            const rawAvg = cAmt / (cVol * 100);
            if (rawAvg > pr * 0.85 && rawAvg < pr * 1.15) avgP = rawAvg;
          }
          bySlot.set(hhmm, { pr, avg: Number(avgP.toFixed(4)), vol: dVol, col: pr >= prevP ? "rgba(232,69,69,0.65)" : "rgba(22,163,74,0.65)" });
          prevP = pr;
        });
        const prices = [], avgs = [], vols = [], colors = [];
        let lastPrice = null, lastAvg = null, lastTime = "";
        ASHARE_MINUTE_SLOTS.forEach((sl) => {
          const hit = bySlot.get(sl);
          if (hit) {
            prices.push(hit.pr); avgs.push(hit.avg); vols.push(hit.vol); colors.push(hit.col);
            lastPrice = hit.pr; lastAvg = hit.avg; lastTime = sl;
          } else {
            prices.push(null); avgs.push(null); vols.push(null); colors.push("transparent");
          }
        });
        if (!preClose && lastPrice) preClose = lastPrice;
        parsed = { mode: "min1", date: dtStr.length === 8 ? `${dtStr.slice(0, 4)}-${dtStr.slice(4, 6)}-${dtStr.slice(6, 8)}` : dtStr, lastTime, preClose, times: ASHARE_MINUTE_SLOTS, prices, avgs, vols, colors, lastPrice, lastAvg };
      }
      state.minuteCache[key] = { ts: Date.now(), data: parsed };
      return parsed;
    } finally {
      clearTimeout(tm);
    }
  }

  async function renderMinuteChart(mode) {
    if (!$("detail-kline-chart")) return;
    if (!state.klineChart) {
      state.klineChart = echarts.init($("detail-kline-chart"));
      window.addEventListener("resize", () => state.klineChart && state.klineChart.resize());
    }
    const meta = getMinuteTargetMeta();
    const bar = $("chart-meta-bar");
    setHintStrip(
      "kline-ind-desc",
      mode === "min5" ? "五日分时：观察近5日连续盘口重心与强弱延续" : "分时走势：蓝线现价、黄线均价，回踩均价不破偏强",
      mode === "min5"
        ? "五日分时用途：拼接近5个交易日盘中走势，直观识别短期支撑位、连续放量时段与重心是在抬升还是下移。"
        : "分时走势用途：蓝线为实时成交价、黄线为当日分时均价(VWAP)、虚线为昨收。价格回踩黄线不破偏强，尾盘14:45后突放巨量多为权重护盘脉冲。"
    );
    if (bar) bar.innerHTML = `<span class="cm-item">正在加载 <strong>${esc(meta.label)}</strong> 实时${mode === "min5" ? "五日" : ""}分时数据...</span>`;
    try {
      const d = await fetchQqMinuteData(meta.sym, mode);
      if (state.klinePeriod !== mode) return;
      const validP = d.prices.filter((x) => x != null && Number.isFinite(x));
      if (!validP.length) throw new Error("当前时段暂无分时点位");
      const pre = d.preClose || validP[0];
      let maxDiff = 0;
      validP.forEach((v) => { maxDiff = Math.max(maxDiff, Math.abs(v - pre)); });
      const pad = Math.max(pre * 0.005, maxDiff * 1.15);
      const yMin = Number((pre - pad).toFixed(meta.digits));
      const yMax = Number((pre + pad).toFixed(meta.digits));
      const pctNow = pre > 0 && d.lastPrice != null ? ((d.lastPrice / pre - 1) * 100) : 0;
      if (state.detailMode === "index" && d.lastPrice != null && $("d-pct")) {
        $("d-pct").textContent = `${fmtNum(d.lastPrice, meta.digits)} (${fmtPct(pctNow)})`;
        $("d-pct").className = "pct-big " + pctClass(pctNow);
      }
      if (bar) {
        bar.innerHTML = `
          <span class="cm-item"><strong>${esc(meta.label)}</strong></span>
          <span class="cm-item ${pctClass(pctNow)}">现价 <strong>${fmtNum(d.lastPrice, meta.digits)}</strong> (${fmtPct(pctNow)})</span>
          <span class="cm-item" style="color:#d97706">均价 <strong>${fmtNum(d.lastAvg, meta.digits)}</strong></span>
          <span class="cm-item">昨收 ${fmtNum(pre, meta.digits)}</span>
          <span class="cm-item muted-text">${esc(meta.corrNote)}${d.date ? ` · ${d.date}${d.lastTime ? " " + d.lastTime : ""}` : ""}</span>`;
      }
      const volData = d.vols.map((v, i) => (v == null ? null : { value: v, itemStyle: { color: d.colors[i] } }));
      state.klineChart.setOption({
        animation: false,
        tooltip: {
          trigger: "axis", confine: true, extraCssText: "z-index: 95; pointer-events: none;", axisPointer: { type: "cross" },
          formatter: (ps) => {
            const p0 = ps.find((x) => x.seriesName === "分时价");
            if (!p0 || p0.value == null) return "";
            const pAvg = ps.find((x) => x.seriesName === "均价");
            const pVol = ps.find((x) => x.seriesName === "成交量");
            const chg = pre > 0 ? ((p0.value / pre - 1) * 100) : 0;
            return `<div style="font-weight:700;margin-bottom:3px">${esc(p0.axisValue)}</div>
              <div>分时价：<b class="${pctClass(chg)}">${fmtNum(p0.value, meta.digits)} (${fmtPct(chg)})</b></div>
              ${pAvg?.value != null ? `<div>分时均价：<b style="color:#d97706">${fmtNum(pAvg.value, meta.digits)}</b></div>` : ""}
              ${pVol?.value != null ? `<div>分钟量：<b>${Math.round(pVol.value).toLocaleString()}</b></div>` : ""}`;
          },
        },
        axisPointer: { link: [{ xAxisIndex: "all" }] },
        grid: [{ left: 54, right: 48, top: 14, height: "62%" }, { left: 54, right: 48, top: "80%", height: "16%" }],
        xAxis: [
          { type: "category", data: d.times, boundaryGap: false, axisLine: { lineStyle: { color: "#d8e0ec" } }, axisLabel: { fontSize: 10.5, color: "#64748b", interval: mode === "min1" ? 59 : Math.max(20, Math.floor(d.times.length / 5)) } },
          { type: "category", gridIndex: 1, data: d.times, boundaryGap: false, axisLabel: { show: false }, axisLine: { lineStyle: { color: "#d8e0ec" } } },
        ],
        yAxis: [
          { min: yMin, max: yMax, splitNumber: 4, axisLabel: { fontSize: 10.5, formatter: (v) => v.toFixed(meta.digits) }, splitLine: { lineStyle: { color: "#f1f4f9" } } },
          { min: yMin, max: yMax, splitNumber: 4, position: "right", splitLine: { show: false }, axisLabel: { fontSize: 10.5, color: (v) => (v > pre ? "#e84545" : v < pre ? "#16a34a" : "#64748b"), formatter: (v) => `${((v / pre - 1) * 100 >= 0 ? "+" : "")}${((v / pre - 1) * 100).toFixed(2)}%` } },
          { gridIndex: 1, scale: true, splitNumber: 2, axisLabel: { show: false }, splitLine: { lineStyle: { color: "#f1f4f9" } } },
        ],
        series: [
          {
            name: "分时价", type: "line", data: d.prices, showSymbol: false, connectNulls: false,
            lineStyle: { width: 1.7, color: "#2962ff" },
            areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: "rgba(41,98,255,0.18)" }, { offset: 1, color: "rgba(41,98,255,0.01)" }]) },
            markLine: { silent: true, symbol: "none", lineStyle: { color: "#94a3b8", type: "dashed", width: 1 }, label: { show: false }, data: [{ yAxis: pre }] },
          },
          { name: "均价", type: "line", data: d.avgs, showSymbol: false, connectNulls: false, lineStyle: { width: 1.2, color: "#f59e0b" } },
          { name: "成交量", type: "bar", xAxisIndex: 1, yAxisIndex: 2, data: volData, barMaxWidth: 4 },
        ],
      }, true);
      setTimeout(() => state.klineChart && state.klineChart.resize(), 40);
    } catch (e) {
      if (bar) bar.innerHTML = `<span class="cm-item text-warn">分时加载失败（${esc(e.message)}），可点击「日K」查看离线完整K线</span>`;
    }
  }

  function renderKlineChart() {
    if (!$("detail-kline-chart")) return;
    if (state.klinePeriod === "min1" || state.klinePeriod === "min5") {
      renderMinuteChart(state.klinePeriod);
      return;
    }
    const isIdx = state.detailMode === "index";
    const detail = isIdx ? state.currentIndexDetail : state.currentDetail;
    if (!detail) return;
    let bars = detail.daily_kline, isEtfMode = false, digits = 2;
    if (state.klinePeriod === "weekly") bars = detail.weekly_kline;
    else if (!isIdx && state.klinePeriod === "etf" && detail.primary_etf_kline?.length) { bars = detail.primary_etf_kline; isEtfMode = true; digits = 3; }
    if (!bars || !bars.length) return;
    const allBars = bars;
    const effectiveWin = state.klinePeriod === "weekly" && state.klineWin > 0 ? Math.max(8, Math.round(state.klineWin / 5)) : state.klineWin;
    bars = filterSeriesByRange(allBars, effectiveWin, state.klineStartDate, state.klineEndDate);
    const ks = $("kline-date-start"), ke = $("kline-date-end");
    if (ks && ke && allBars.length && bars.length) {
      ks.min = allBars[0].d; ks.max = allBars[allBars.length - 1].d;
      ke.min = allBars[0].d; ke.max = allBars[allBars.length - 1].d;
      if (state.klineWin !== -1) {
        ks.value = bars[0].d;
        ke.value = bars[bars.length - 1].d;
      }
    }
    if (!state.klineChart) {
      state.klineChart = echarts.init($("detail-kline-chart"));
      window.addEventListener("resize", () => state.klineChart && state.klineChart.resize());
    }

    const lastB = bars[bars.length - 1];
    const bar = $("chart-meta-bar");
    if (bar && lastB) {
      bar.innerHTML = `
        <span class="cm-item"><strong>${esc(lastB.d)}</strong></span>
        <span class="cm-item" style="color:#2962ff">MA5 <b>${fmtNum(lastB.m5, digits)}</b></span>
        <span class="cm-item" style="color:#f59e0b">MA10 <b>${fmtNum(lastB.m10, digits)}</b></span>
        <span class="cm-item" style="color:#9333ea">MA20 <b>${fmtNum(lastB.m20, digits)}</b></span>
        <span class="cm-item" style="color:#0d9488">MA60 <b>${fmtNum(lastB.m60, digits)}</b></span>
        <span class="cm-item muted-text">MACD ${fmtNum(lastB.dif, 2)}/${fmtNum(lastB.dea, 2)} · KDJ ${fmtNum(lastB.k, 0)}/${fmtNum(lastB.dv, 0)}/${fmtNum(lastB.j, 0)}</span>`;
    }

    const dates = bars.map((b) => b.d);
    const ohlc = bars.map((b) => [b.o, b.c, b.l, b.h]);
    const showMa = $("chk-ma")?.checked ?? true;
    const showEma = $("chk-ema")?.checked ?? false;
    const showBoll = $("chk-boll")?.checked ?? false;
    const showLevels = $("chk-levels")?.checked ?? true;
    const showMarkers = !isIdx && ($("chk-markers")?.checked ?? false) && state.klinePeriod === "daily";
    const series = [{ name: isEtfMode ? "主力ETF" : "指数", type: "candlestick", data: ohlc, itemStyle: { color: "#e84545", color0: "#16a34a", borderColor: "#e84545", borderColor0: "#16a34a" } }];

    if (showLevels) {
      if (isIdx) {
        const ind = detail.indicators || {};
        const ml = [];
        if (ind.resistance) ml.push({ yAxis: ind.resistance, lineStyle: { color: "#e84545", type: "dashed", width: 1.2 }, label: { formatter: `阻力 ${ind.resistance}`, color: "#e84545" } });
        if (ind.support) ml.push({ yAxis: ind.support, lineStyle: { color: "#16a34a", type: "dashed", width: 1.4 }, label: { formatter: `支撑 ${ind.support}`, color: "#16a34a" } });
        if (ml.length) series[0].markLine = { symbol: ["none", "none"], label: { position: "insideStartTop", fontSize: 10.5, backgroundColor: "rgba(255,255,255,0.88)", padding: [1, 4], borderRadius: 3 }, data: ml };
      } else if (isEtfMode) {
        const pe = detail.etfs?.items?.[0];
        if (pe?.atr_stop) series[0].markLine = { symbol: ["none", "none"], label: { position: "insideStartTop", fontSize: 10.5, backgroundColor: "rgba(255,255,255,0.88)", padding: [1, 4], borderRadius: 3 }, data: [{ yAxis: pe.atr_stop, lineStyle: { color: "#16a34a", type: "dashed", width: 1.4 }, label: { formatter: `ETF止损 ¥${pe.atr_stop}`, color: "#16a34a" } }] };
      } else {
        const rp = detail.risk_panel;
        series[0].markLine = { symbol: ["none", "none"], label: { position: "insideStartTop", fontSize: 10.5, backgroundColor: "rgba(255,255,255,0.88)", padding: [1, 4], borderRadius: 3 }, data: [{ yAxis: rp.resistance, lineStyle: { color: "#e84545", type: "dashed", width: 1.2 }, label: { formatter: `阻力 ${rp.resistance}`, color: "#e84545" } }, { yAxis: rp.ref_stop, lineStyle: { color: "#16a34a", type: "dashed", width: 1.4 }, label: { formatter: `止损 ${rp.ref_stop}`, color: "#16a34a" } }] };
      }
    }
    if (showMarkers) {
      const dateSet = new Set(dates);
      series[0].markPoint = { symbol: "pin", symbolSize: 24, label: { fontSize: 8.5, color: "#fff" }, data: (detail.backtest?.markers || []).filter((m) => dateSet.has(m.date)).map((m) => ({ name: m.signal, coord: [m.date, m.price], value: m.signal.slice(0, 2), itemStyle: { color: m.signal.includes("底") || m.signal.includes("超跌") ? "#16a34a" : "#2962ff" } })) };
    }
    if (showMa) {
      series.push(
        { name: "MA5", type: "line", data: bars.map((b) => b.m5), showSymbol: false, lineStyle: { width: 1.15, color: "#2962ff" } },
        { name: "MA10", type: "line", data: bars.map((b) => b.m10), showSymbol: false, lineStyle: { width: 1.15, color: "#f59e0b" } },
        { name: "MA20", type: "line", data: bars.map((b) => b.m20), showSymbol: false, lineStyle: { width: 1.25, color: "#9333ea" } },
        { name: "MA60", type: "line", data: bars.map((b) => b.m60), showSymbol: false, lineStyle: { width: 1.25, color: "#0d9488" } }
      );
    }
    if (showEma) {
      series.push({ name: "EMA20", type: "line", data: bars.map((b) => b.e20), showSymbol: false, lineStyle: { width: 1.4, type: "dashed", color: "#1d4ed8" } }, { name: "EMA60", type: "line", data: bars.map((b) => b.e60), showSymbol: false, lineStyle: { width: 1.4, type: "dashed", color: "#d97706" } });
    }
    if (showBoll) {
      series.push({ name: "BOLL上", type: "line", data: bars.map((b) => b.bu), showSymbol: false, lineStyle: { width: 1, type: "dotted", color: "#94a3b8" } }, { name: "BOLL下", type: "line", data: bars.map((b) => b.bl), showSymbol: false, lineStyle: { width: 1, type: "dotted", color: "#94a3b8" } });
    }

    const subType = state.subChartType;
    const indHints = {
      vol: ["成交量：突破须放量确认，上升趋势回踩宜缩量", "成交量用途：放量阳线突破阻力位更可靠；上升趋势回踩均线时缩量代表抛压轻；高位放巨量滞涨则警惕主力派发。"],
      macd: ["MACD：零轴上金叉主升强，底/顶背离提示动能拐点", "MACD用途：DIF/DEA在零轴上方代表中期多头，零上金叉顺势偏强；价格创新高但DIF走低为顶背离警示，反之底背离提示下跌减速。"],
      kdj: ["KDJ：震荡市低位(<30)金叉找低吸，强趋势防高位钝化", "KDJ用途：短线灵敏摆动指标，在震荡市或超跌反弹中D<30低位金叉胜率高；但在单边主升趋势中易高位>80钝化，忌单凭KDJ超买过早卖飞。"],
      rsi: ["RSI(14)：45-68健康偏强，>75过热防追高，<32超卖观察", "RSI强弱指标用途：50为多空分水岭，上升趋势45–68最稳健；>75叠加高乖离易短线回撤；<32拐头可配合超跌信号观察反弹。"],
      obv: ["OBV能量潮：量在价先，观察资金是否先于价格创新高", "OBV用途：累计涨跌成交量轨迹。若价格横盘但OBV率先创20日新高提示资金暗中吸筹；价格新高而OBV走低则警惕无量虚涨。"],
    };
    const ih = indHints[subType] || indHints.vol;
    setHintStrip("kline-ind-desc", ih[0], ih[1]);
    const yAxes = [{ scale: true, splitLine: { lineStyle: { color: "#f1f4f9" } } }, { gridIndex: 1, scale: true, splitNumber: 3, splitLine: { lineStyle: { color: "#f1f4f9" } } }];
    if (subType === "vol") {
      series.push({ name: isEtfMode ? "成交额(万)" : isIdx ? "成交量" : "成交额(亿)", type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: bars.map((b) => ({ value: b.v, itemStyle: { color: b.c >= b.o ? "rgba(232,69,69,0.62)" : "rgba(22,163,74,0.62)" } })) });
    } else if (subType === "obv") {
      series.push({ name: "OBV能量潮", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.obv), lineStyle: { width: 1.5, color: "#151922" } });
    } else if (subType === "macd") {
      series.push({ name: "MACD柱", type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: bars.map((b) => ({ value: b.hist, itemStyle: { color: (b.hist || 0) >= 0 ? "#e84545" : "#16a34a" } })) }, { name: "DIF", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dif), lineStyle: { width: 1.2, color: "#2962ff" } }, { name: "DEA", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dea), lineStyle: { width: 1.2, color: "#d97706" } });
    } else if (subType === "rsi") {
      series.push({ name: "RSI(14)", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.rsi), lineStyle: { width: 1.5, color: "#2962ff" }, markLine: { silent: true, symbol: "none", lineStyle: { type: "dashed", color: "#94a3b8" }, data: [{ yAxis: 70 }, { yAxis: 50 }, { yAxis: 30 }] } });
    } else if (subType === "kdj") {
      series.push({ name: "K", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.k), lineStyle: { width: 1.2, color: "#2962ff" } }, { name: "D", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dv), lineStyle: { width: 1.2, color: "#d97706" } }, { name: "J", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.j), lineStyle: { width: 1.1, color: "#9333ea" } });
    }

    state.klineChart.setOption({ animation: false, tooltip: { trigger: "axis", confine: true, extraCssText: "z-index: 95; pointer-events: none;", axisPointer: { type: "cross" } }, axisPointer: { link: [{ xAxisIndex: "all" }] }, grid: [{ left: 50, right: 14, top: 14, height: "57%" }, { left: 50, right: 14, top: "71%", height: "19%" }], xAxis: [{ type: "category", data: dates, boundaryGap: true, axisLine: { lineStyle: { color: "#d8e0ec" } } }, { type: "category", gridIndex: 1, data: dates, boundaryGap: true, axisLabel: { show: false }, axisLine: { lineStyle: { color: "#d8e0ec" } } }], yAxis: yAxes, dataZoom: [{ type: "inside", xAxisIndex: [0, 1], start: 0, end: 100 }, { type: "slider", xAxisIndex: [0, 1], top: "92%", height: 16, start: 0, end: 100 }], series }, true);
    setTimeout(() => state.klineChart && state.klineChart.resize(), 40);
  }

  // =========================================================================
  // 0.4 秒盘中直连腾讯实时刷新引擎
  // =========================================================================
  function loadQqBatchScript(symbols) {
    return new Promise((resolve) => {
      const sc = document.createElement("script");
      sc.charset = "gbk"; sc.async = true;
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
    return { symbol: sym, name: (p[1] || "").trim(), code: (p[2] || "").trim(), price, open: num(p[5], price), high: num(p[33], price), low: num(p[34], price), pct_chg: num(p[32], 0), amount_wan: num(p[37], 0), turnover: num(p[38], 0), date };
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
    Object.values(uni.sector_core_stocks || {}).forEach((arr) => arr.forEach((pair) => allCore.push(Array.isArray(pair) ? pair[0] : pair)));
    const uniqueSyms = Array.from(new Set([...(uni.benchmarks || []), ...(uni.etfs || []), ...(uni.broad_etfs || []), ...allCore]));
    const chunks = [];
    for (let i = 0; i < uniqueSyms.length; i += 140) chunks.push(uniqueSyms.slice(i, i + 140));
    await Promise.all(chunks.map((ch) => loadQqBatchScript(ch)));

    const indices = {}, etfs = {}, broadEtfs = {};
    let latestDate = "";
    (uni.benchmarks || []).forEach((sym) => { const q = parseQqVar(sym); if (q && q.price > 0) { indices[sym] = q; if (q.date > latestDate) latestDate = q.date; } });
    (uni.etfs || []).forEach((sym) => { const q = parseQqVar(sym); if (q && q.price > 0) etfs[sym] = q; });
    (uni.broad_etfs || []).forEach((sym) => { const q = parseQqVar(sym); if (q && q.price > 0) broadEtfs[sym] = q; });

    const swCurrent = {}, sectorBreadth = {};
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
        wSum += w; wPctSum += w * pct;
        if (pct > 0.01) up++; else if (pct < -0.01) down++;
        if (pct >= 5) bigUp++; if (pct <= -5) bigDown++;
        if (pct >= (q.code.startsWith("30") || q.code.startsWith("68") ? 19.5 : 9.5)) limitUp++;
        cands.push({ code: q.code, name: q.name, price: Number(q.price.toFixed(2)), pct_chg: Number(pct.toFixed(2)), amount_yi: Number(((q.amount_wan || 0) / 10000).toFixed(2)), turnover: Number((q.turnover || 0).toFixed(2)) });
        if (!seenCore.has(sym)) { seenCore.add(sym); mktValid++; if (pct > 0.01) mktUp++; else if (pct < -0.01) mktDown++; if (pct >= 5) mktBigUp++; if (pct <= -5) mktBigDown++; }
      });
      cands.sort((a, b) => (b.pct_chg - a.pct_chg) || (b.amount_yi - a.amount_yi));
      const estPct = wSum > 0 ? Number((wPctSum / wSum).toFixed(2)) : null;
      if (estPct !== null) swCurrent[secCode] = { code: secCode, source: "direct_qq_weighted", pct_chg: estPct, close: null };
      sectorBreadth[secCode] = { sample_size: valid, up_count: up, down_count: down, up_ratio_pct: valid > 0 ? Number(((up / valid) * 100).toFixed(1)) : null, big_up_count: bigUp, big_down_count: bigDown, limit_up_count: limitUp, top_gainers: cands.slice(0, 5) };
    });

    if (Object.keys(swCurrent).length < 20) throw new Error("实时行情拉取不完整");
    const now = new Date(), pad = (n) => String(n).padStart(2, "0");
    return {
      ok: true, mode: "direct_browser_live", trade_date: latestDate,
      updated_at: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
      elapsed_ms: Date.now() - t0, sw_ok: Object.keys(swCurrent).length, indices, etfs, broad_etfs: broadEtfs, sw_current: swCurrent, sector_breadth: sectorBreadth,
      market_breadth_core: { sample_size: mktValid, up_count: mktUp, down_count: mktDown, up_ratio_pct: mktValid > 0 ? Number(((mktUp / mktValid) * 100).toFixed(1)) : null, big_up_count: mktBigUp, big_down_count: mktBigDown, sw_total_amount_yi: indices.sh000985?.amount_wan ? Math.round(indices.sh000985.amount_wan / 10000) : null },
    };
  }

  function applyLiveToSingleDetail(code, det, live) {
    if (!det || !live) return;
    const fresh = (state.overview?.sectors || []).find((s) => s.code === code);
    const cur = (live.sw_current || {})[code];
    const sb = (live.sector_breadth || {})[code];
    const etfQuotes = live.etfs || {};
    if (fresh) Object.assign(det.summary, fresh);
    if (fresh && det.daily_kline?.length) {
      det.risk_panel.close = fresh.close;
      det.risk_panel.stop_loss_pct = fresh.stop_loss_pct;
      det.risk_panel.upside_pct = fresh.upside_pct;
      det.risk_panel.rr_ratio = fresh.rr_ratio;
      det.risk_panel.rr_grade = fresh.rr_grade;
      const lastBar = det.daily_kline[det.daily_kline.length - 1];
      const dt = live.trade_date || lastBar.d;
      if (dt === lastBar.d) {
        lastBar.c = fresh.close; lastBar.h = Math.max(lastBar.h, fresh.close); lastBar.l = Math.min(lastBar.l, fresh.close); lastBar.p = fresh.pct_chg ?? lastBar.p;
      } else if (dt > lastBar.d) {
        det.daily_kline.push({ ...lastBar, d: dt, o: cur?.open || fresh.close, h: cur?.high || fresh.close, l: cur?.low || fresh.close, c: fresh.close, p: fresh.pct_chg ?? 0 });
      }
    }
    if (sb && det.breadth) {
      det.breadth.up_ratio_pct = sb.up_ratio_pct; det.breadth.big_up_count = sb.big_up_count; det.breadth.limit_up_count = sb.limit_up_count;
      if (sb.top_gainers?.length) det.breadth.top_gainers = sb.top_gainers;
    }
    (det.etfs?.items || []).forEach((e) => {
      const eq = etfQuotes[e.symbol];
      if (eq && eq.price > 0) {
        e.price = Number(eq.price.toFixed(3)); e.pct_chg = Number((eq.pct_chg ?? e.pct_chg).toFixed(2));
        if (eq.amount_wan > 0) e.today_amount_wan = Number(eq.amount_wan.toFixed(1));
      }
    });
  }

  function applyLiveSnapshot(live, opts = {}) {
    const { persist = true, skipRender = false } = opts;
    const ov = state.overview;
    if (!ov || !live?.ok) return;
    if (ov.meta.is_live_mode && parseTs(live.updated_at) < parseTs(ov.meta.generated_at)) return;

    state.lastLive = live;
    if (persist) saveLiveToStorage(live);

    if (live.trade_date) ov.meta.trade_date = live.trade_date;
    ov.meta.generated_at = live.updated_at || ov.meta.generated_at;
    ov.meta.elapsed_sec = Number(((live.elapsed_ms || 0) / 1000).toFixed(2));
    ov.meta.is_live_mode = true;

    const idxMap = { "000001": "sh000001", "399001": "sz399001", "399006": "sz399006", "000688": "sh000688", "000985": "sh000985", "000300": "sh000300" };
    (ov.market_env?.indices || []).forEach((idx) => {
      const q = live.indices?.[idxMap[idx.code]];
      if (q && q.price > 0) { idx.close = Number(q.price.toFixed(2)); idx.pct_chg = Number((q.pct_chg ?? idx.pct_chg).toFixed(2)); if (q.date) idx.date = q.date; }
    });
    const mb = live.market_breadth_core;
    if (mb && mb.sample_size > 100 && ov.market_env?.breadth) {
      const b = ov.market_env.breadth;
      b.up_ratio_pct = mb.up_ratio_pct;
      b.up_count = Math.round((b.valid_stocks || mb.sample_size) * (mb.up_ratio_pct / 100));
      b.down_count = Math.max(0, (b.valid_stocks || mb.sample_size) - b.up_count);
      b.big_up_count = mb.big_up_count; b.big_down_count = mb.big_down_count;
      if (mb.sw_total_amount_yi && mb.sw_total_amount_yi > 500) b.total_amount_yi = mb.sw_total_amount_yi;
    }

    const swCur = live.sw_current || {}, sbMap = live.sector_breadth || {}, etfQuotes = live.etfs || {};
    // 同步刷新 10 只国家队核心宽基 ETF 实时成交额与盘中折算量比
    const broadQuotes = live.broad_etfs || {};
    const cf = ov.market_env?.capital_flow;
    if (cf && Array.isArray(cf.etfs) && Object.keys(broadQuotes).length >= 5) {
      const prog = calcIntradayProgressFactor();
      const tierSum = { big: 0, mid: 0, gem: 0 };
      const tierMa = { big: 0, mid: 0, gem: 0 };
      cf.etfs.forEach((e) => {
        const q = broadQuotes[e.symbol];
        if (q && q.price > 0) {
          e.price = Number(q.price.toFixed(3));
          e.pct_chg = Number((q.pct_chg ?? e.pct_chg).toFixed(2));
          if (q.amount_wan > 0) e.amount_yi = Number((q.amount_wan / 10000).toFixed(2));
        }
        const effMa = (e.ma20_amount_yi || 0) * prog;
        e.vol_ratio = effMa > 0.05 ? Number((e.amount_yi / effMa).toFixed(2)) : e.vol_ratio;
        if (tierSum[e.tier] != null) {
          tierSum[e.tier] += e.amount_yi || 0;
          tierMa[e.tier] += e.ma20_amount_yi || 0;
        }
      });
      let totAmt = 0, totMa = 0;
      ["big", "mid", "gem"].forEach((k) => {
        if (cf.tiers?.[k]) {
          cf.tiers[k].amount_yi = Number(tierSum[k].toFixed(1));
          const eff = tierMa[k] * prog;
          cf.tiers[k].vr = eff > 0.1 ? Number((tierSum[k] / eff).toFixed(2)) : cf.tiers[k].vr;
        }
        totAmt += tierSum[k]; totMa += tierMa[k];
      });
      cf.total_amount_yi = Number(totAmt.toFixed(1));
      cf.total_vr = totMa * prog > 0.1 ? Number((totAmt / (totMa * prog)).toFixed(2)) : cf.total_vr;
      cf._is_intraday_est = prog < 0.99;
      const vb = cf.tiers?.big?.vr || 1, vm = cf.tiers?.mid?.vr || 1;
      cf.blue_only = vb >= 1.6 && vm < 1.3;
      if (cf.blue_only && !cf.rescue_active) {
        cf.signal_label = "蓝筹单边护盘(防抽血)"; cf.signal_tone = "warn";
        cf.signal_note = `300/50蓝筹宽基放量(${vb.toFixed(2)}x)但500/1000缩量(${vm.toFixed(2)}x)，属护指数抽血中小创结构；短期(5–10日)宜偏红利/金融防御，忌盲抄小盘。`;
      }
    }
    (ov.sectors || []).forEach((s) => {
      if (!s._base_prev_close && s.close > 0) s._base_prev_close = s.pct_chg != null ? s.close / (1 + s.pct_chg / 100) : s.close;
      const cur = swCur[s.code];
      if (cur && (cur.close > 0 || cur.pct_chg !== null)) {
        if (cur.close > 0) { s.close = Number(cur.close.toFixed(2)); if (cur.pct_chg != null) s.pct_chg = cur.pct_chg; }
        else if (cur.pct_chg !== null && s._base_prev_close) { s.pct_chg = cur.pct_chg; s.close = Number((s._base_prev_close * (1 + cur.pct_chg / 100)).toFixed(2)); }
        if (live.trade_date) s.date = live.trade_date;
        if (s.ref_stop && s.ref_stop < s.close) s.stop_loss_pct = Number(((1 - s.ref_stop / s.close) * 100).toFixed(2));
        if (s.resistance && s.resistance > s.close && s.stop_loss_pct > 0) {
          s.upside_pct = Number(((s.resistance / s.close - 1) * 100).toFixed(2));
          s.rr_ratio = Number((s.upside_pct / s.stop_loss_pct).toFixed(2));
          s.rr_grade = s.rr_ratio >= 3 ? "优质(≥3:1)" : s.rr_ratio >= 2 ? "达标(≥2:1)" : "不足(<2:1)";
        }
      }
      const sb = sbMap[s.code];
      if (sb && sb.up_ratio_pct != null) { s.up_ratio_pct = sb.up_ratio_pct; s.big_up_count = sb.big_up_count; s.limit_up_count = sb.limit_up_count; }
      if (s.primary_etf?.code) {
        const eq = etfQuotes[(s.primary_etf.code.startsWith("5") ? "sh" : "sz") + s.primary_etf.code];
        if (eq && eq.price > 0) s.primary_etf.pct_chg = Number((eq.pct_chg ?? 0).toFixed(2));
      }
    });
    (ov.style_groups || []).forEach((g) => {
      const sub = (ov.sectors || []).filter((s) => s.group === g.group && s.pct_chg != null);
      if (sub.length) g.avg_pct = Number((sub.reduce((acc, x) => acc + x.pct_chg, 0) / sub.length).toFixed(2));
    });

    const byCode = Object.fromEntries((ov.sectors || []).map((s) => [s.code, s]));
    Object.values(ov.radar || {}).forEach((arr) => {
      (arr || []).forEach((item) => {
        const fresh = byCode[item.code];
        if (fresh) { item.pct_chg = fresh.pct_chg; item.rr_ratio = fresh.rr_ratio; item.stop_loss_pct = fresh.stop_loss_pct; }
      });
    });
    Object.entries(state.sectorCache).forEach(([code, det]) => {
      applyLiveToSingleDetail(code, det, live);
    });

    if (!skipRender) {
      renderAll();
      if (state.currentDetail && !$("detail-overlay").classList.contains("hidden")) renderDetail(state.currentDetail);
    }
  }

  // ---------------- 事件绑定 ----------------
  function openSettingsModal() {
    if (!$("settings-overlay")) return;
    $("set-capital").value = state.riskCfg.total_capital;
    $("set-risk-pct").value = state.riskCfg.max_risk_per_trade_pct;
    $("set-sector-cap").value = state.riskCfg.max_single_sector_pct;
    try { $("set-gh-token").value = localStorage.getItem(GH_TOKEN_KEY) || ""; } catch (_) {}
    $("settings-overlay").classList.remove("hidden");
  }

  async function copyTextWithFallback(txt) {
    if (window.AndroidBridge && typeof window.AndroidBridge.copyText === "function") {
      try { if (window.AndroidBridge.copyText(txt)) return true; } catch (_) {}
    }
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(txt); return true; } catch (_) {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = txt; ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:-9999px;left:-9999px";
      document.body.appendChild(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, txt.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return !!ok;
    } catch (_) { return false; }
  }

  function bindCommonEvents() {
    initCustomSelects();
    document.addEventListener("click", (e) => {
      const strip = e.target.closest(".hint-strip-line");
      if (!strip || !strip.dataset.full || strip.dataset.full === strip.dataset.short) return;
      strip.classList.toggle("expanded");
      setHintStrip(strip.id, strip.dataset.short, strip.dataset.full);
    });
    on("meta-health", "click", () => {
      const m = state.overview?.meta;
      if (!m) return;
      showToast(m.is_live_mode ? `已直连刷新实时行情（${m.generated_at}，耗时 ${m.elapsed_sec}s）` : `交易日 ${m.trade_date} · 31行业/49ETF 快照更新时间 ${m.generated_at}`, 4500);
    });

    on("d-star-btn", "click", () => { if (state.currentDetail) toggleStar(state.currentDetail.summary.code); });
    on("btn-prev-sector", "click", () => stepDetail(-1));
    on("btn-next-sector", "click", () => stepDetail(1));
    on("btn-close-detail", "click", closeDetail);
    on("btn-back-mobile", "click", closeDetail);
    on("detail-overlay", "click", (e) => { if (e.target === $("detail-overlay")) closeDetail(); });
    on("drawer-body", "scroll", () => { try { state.klineChart?.dispatchAction({ type: "hideTip" }); } catch (_) {} });
    window.addEventListener("scroll", hideAllChartTooltips, { passive: true });
    document.addEventListener("touchstart", (e) => {
      if (!e.target.closest("canvas")) hideAllChartTooltips();
    }, { passive: true });

    // 详情页 4 分段 Tab 切换
    on("detail-tabs-nav", "click", (e) => {
      const btn = e.target.closest(".detail-tab-btn");
      if (!btn) return;
      state.detailTab = btn.dataset.dtab;
      $("detail-tabs-nav").querySelectorAll(".detail-tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".detail-tab-pane").forEach((p) => p.classList.toggle("active", p.dataset.dpane === state.detailTab));
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeDetail();
        $("settings-overlay")?.classList.add("hidden");
      } else if ($("detail-overlay") && !$("detail-overlay").classList.contains("hidden")) {
        if (document.activeElement && ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
        if (e.key === "ArrowLeft") stepDetail(-1);
        if (e.key === "ArrowRight") stepDetail(1);
      }
    });

    window.__SW_HANDLE_BACK__ = function () {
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
    ["chk-ma", "chk-ema", "chk-boll", "chk-levels", "chk-markers"].forEach((id) => on(id, "change", renderKlineChart));
    on("kline-win-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("kline-win-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.klineWin = Number(btn.dataset.kwin);
      state.klineStartDate = ""; state.klineEndDate = "";
      renderKlineChart();
    });
    ["kline-date-start", "kline-date-end"].forEach((id) => {
      on(id, "change", () => {
        state.klineWin = -1;
        state.klineStartDate = $("kline-date-start")?.value || "";
        state.klineEndDate = $("kline-date-end")?.value || "";
        $("kline-win-group")?.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
        renderKlineChart();
      });
    });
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
        const el = $(id), v = Number(el.value);
        if (id === "calc-capital" && (!v || v < 1000)) el.value = state.riskCfg.total_capital;
        if (id === "calc-risk-pct" && (!v || v < 0.1 || v > 10)) el.value = state.riskCfg.max_risk_per_trade_pct;
        if (id === "calc-sector-cap" && (!v || v < 1 || v > 100)) el.value = state.riskCfg.max_single_sector_pct;
        if (id === "calc-stop-pct" && (!v || v < 0.5 || v > 30)) el.value = state.currentDetail?.risk_panel?.stop_loss_pct || 4.0;
        recalcPosition();
      });
    });

    on("btn-open-settings", "click", openSettingsModal);
    on("btn-mobile-settings", "click", openSettingsModal);
    on("btn-close-settings", "click", () => $("settings-overlay").classList.add("hidden"));
    on("settings-overlay", "click", (e) => { if (e.target === $("settings-overlay")) $("settings-overlay").classList.add("hidden"); });
    on("btn-clear-token", "click", () => { $("set-gh-token").value = ""; try { localStorage.removeItem(GH_TOKEN_KEY); } catch (_) {} showToast("已清除令牌"); });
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
      try { if (tk) localStorage.setItem(GH_TOKEN_KEY, tk); else localStorage.removeItem(GH_TOKEN_KEY); } catch (_) {}
      $("settings-overlay").classList.add("hidden");
      // 保存风控参数后立刻重绘整个主页面与详情抽屉，让你修改资金/风控比例瞬间可见！
      renderAll();
      if (state.currentDetail && !$("detail-overlay").classList.contains("hidden")) renderDetail(state.currentDetail);
      const b = calcSectorBudget(4.0, 1.0);
      showToast(`已生效：单行业上限 ${fmtMoney(b.sectorEnvCap)} · 单笔红线 ${fmtMoney(b.maxLossMoney)}`, 4000);
    });
  }

  function bindPageEvents() {
    // 盘中实时页
    on("live-filter-special", "change", renderLiveTable);
    on("live-search", "input", renderLiveTable);
    on("live-side-tabs", "click", (e) => {
      const btn = e.target.closest(".radar-tab-btn");
      if (!btn) return;
      $("live-side-tabs").querySelectorAll(".radar-tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.liveSideTab = btn.dataset.sideTab;
      renderLiveSideFeed();
    });
    on("btn-refresh-data", "click", () => runLiveRefresh({ silent: false }));
    on("btn-auto-refresh", "click", () => {
      const idx = AUTO_REFRESH_STEPS.indexOf(state.autoRefreshSec);
      state.autoRefreshSec = AUTO_REFRESH_STEPS[(idx + 1) % AUTO_REFRESH_STEPS.length];
      saveAutoRefreshSec(state.autoRefreshSec);
      updateAutoRefreshChip();
      restartAutoRefreshTimer();
      showToast(state.autoRefreshSec > 0 ? `已设为盘中每 ${state.autoRefreshSec} 秒自动静默刷新` : "已暂停自动刷新（仍可随时手动点更新）", 2600);
    });
    // 资金风向页事件绑定
    on("cf-window-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("cf-window-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.cfWindow = Number(btn.dataset.win);
      state.cfStartDate = ""; state.cfEndDate = "";
      renderCapitalBroadChart();
      renderCapitalMarginChart();
    });
    ["cf-date-start", "cf-date-end"].forEach((id) => {
      on(id, "change", () => {
        state.cfWindow = -1;
        state.cfStartDate = $("cf-date-start")?.value || "";
        state.cfEndDate = $("cf-date-end")?.value || "";
        $("cf-window-group")?.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
        renderCapitalBroadChart();
        renderCapitalMarginChart();
      });
    });
    on("cf-broad-mode-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("cf-broad-mode-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.cfBroadMode = btn.dataset.bmode;
      renderCapitalBroadChart();
    });
    on("cf-margin-mode-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("cf-margin-mode-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.cfMarginMode = btn.dataset.mmode;
      renderCapitalMarginChart();
    });
    on("cf-tier-filter", "change", (e) => {
      state.cfTierFilter = e.target.value;
      renderCapitalEtfTable();
    });

    // 盘后复盘页
    on("btn-copy-brief", "click", async () => {
      const txt = state.overview?.daily_brief?.copy_text || "";
      if (!txt) return;
      showToast((await copyTextWithFallback(txt)) ? "已复制今日30秒盘后快讯简报" : "复制失败，请手动选中复制");
    });
    on("radar-tabs", "click", (e) => {
      const btn = e.target.closest(".radar-tab-btn");
      if (!btn) return;
      $("radar-tabs").querySelectorAll(".radar-tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.radarTab = btn.dataset.rtab;
      renderRadarTabs();
    });
    on("rrg-freq-group", "click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("rrg-freq-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.rrgFreq = btn.dataset.freq;
      const inp = $("rrg-tail-len"), unit = $("rrg-tail-unit");
      if (inp) {
        inp.max = state.rrgFreq === "daily" ? "60" : "26";
        state.rrgTailLen = state.rrgFreq === "daily" ? 10 : 6;
        inp.value = String(state.rrgTailLen);
      }
      if (unit) unit.textContent = state.rrgFreq === "daily" ? "日" : "周";
      renderRRG();
      if (state.rrgFocusedCode) renderRRGFocus(state.rrgFocusedCode);
    });
    on("rrg-tail-len", "input", (e) => {
      const maxV = state.rrgFreq === "daily" ? 60 : 26;
      const v = Math.max(2, Math.min(maxV, Number(e.target.value) || 6));
      state.rrgTailLen = v;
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
      if (!(state.viewMode === "decision" ? decisionCols : matrixCols).has(state.sortKey)) {
        state.sortKey = state.viewMode === "decision" ? "total_score" : "pct_chg";
        state.sortDir = "desc";
      }
      renderReviewTable();
    });
    on("filter-regime", "change", renderReviewTable);
    on("filter-special", "change", renderReviewTable);
    on("search-sector", "input", renderReviewTable);

    // 基本面排雷页
    on("fund-filter-special", "change", renderFundTable);
    on("fund-filter-anchor", "change", renderFundTable);
    on("fund-search", "input", renderFundTable);
    on("fund-side-tabs", "click", (e) => {
      const btn = e.target.closest(".radar-tab-btn");
      if (!btn) return;
      $("fund-side-tabs").querySelectorAll(".radar-tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.fundSideTab = btn.dataset.ftab;
      renderFundSideFeed();
    });
  }

  document.addEventListener("DOMContentLoaded", init);

  // =========================================================================
  // v4.1 免手动 · 智能交易时段自动实时刷新引擎（默认 15s + 切后台休眠 + 分时心跳）
  // =========================================================================
  function loadAutoRefreshSec() {
    try {
      const raw = localStorage.getItem(AUTO_REFRESH_KEY);
      if (raw !== null) {
        const v = Number(raw);
        if (AUTO_REFRESH_STEPS.includes(v)) return v;
      }
    } catch (_) {}
    return 15;
  }
  function saveAutoRefreshSec(sec) {
    try { localStorage.setItem(AUTO_REFRESH_KEY, String(sec)); } catch (_) {}
  }
  function getBeijingClock() {
    const now = new Date();
    const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
    return new Date(utcMs + 8 * 3600000);
  }
  function isAshareTradingNow() {
    const bj = getBeijingClock();
    const wd = bj.getDay();
    if (wd === 0 || wd === 6) return false;
    const mins = bj.getHours() * 60 + bj.getMinutes();
    return (mins >= 9 * 60 + 25 && mins <= 11 * 60 + 32) || (mins >= 12 * 60 + 58 && mins <= 15 * 60 + 2);
  }
  function calcIntradayProgressFactor() {
    const bj = getBeijingClock();
    const wd = bj.getDay();
    if (wd === 0 || wd === 6) return 1.0;
    const m = bj.getHours() * 60 + bj.getMinutes();
    if (m < 9 * 60 + 30 || m >= 15 * 60) return 1.0;
    let elapsed = 0;
    if (m <= 11 * 60 + 30) elapsed = Math.max(5, m - (9 * 60 + 30));
    else if (m < 13 * 60) elapsed = 120;
    else elapsed = 120 + (m - 13 * 60);
    const linear = Math.min(1.0, Math.max(0.08, elapsed / 240));
    return Number(Math.min(1.0, Math.pow(linear, 0.85)).toFixed(3));
  }
  function updateAutoRefreshChip() {
    const btn = $("btn-auto-refresh");
    const lbl = $("auto-refresh-label");
    if (!btn || !lbl) return;
    const sec = state.autoRefreshSec;
    const trading = isAshareTradingNow();
    btn.classList.toggle("paused", sec === 0);
    btn.classList.toggle("idle", sec > 0 && !trading);
    if (sec === 0) lbl.textContent = "自动关";
    else lbl.textContent = trading ? `自动 ${sec}s` : `休眠 ${sec}s`;
  }
  async function runLiveRefresh({ silent = false } = {}) {
    if (state.isRefreshing) return;
    state.isRefreshing = true;
    const btn = $("btn-refresh-data");
    if (!silent && btn) { btn.disabled = true; btn.textContent = "秒刷中..."; }
    try {
      const host = window.location.hostname || "";
      const tryEdgeApi = !host.endsWith("github.io") && host !== "appassets.androidplatform.net";
      let live = null;
      if (tryEdgeApi) {
        try {
          const liveResp = await fetch("./api/live?t=" + Date.now(), { cache: "no-store" });
          const ctype = liveResp.headers.get("content-type") || "";
          if (liveResp.ok && ctype.includes("application/json")) {
            const j = await liveResp.json();
            if (j && j.ok) live = j;
          }
        } catch (_) {}
      }
      if (!live) live = await fetchDirectBrowserLive();
      if (live?.ok) {
        applyLiveSnapshot(live);
        if (!silent) showToast(`⚡ 国内直连实时行情已刷新（${((live.elapsed_ms || 0) / 1000).toFixed(1)}s）`, 3200);
      }
      if ($("detail-overlay") && !$("detail-overlay").classList.contains("hidden") && state.klinePeriod === "min1") {
        const meta = getMinuteTargetMeta();
        delete state.minuteCache[`${meta.sym}_min1`];
        renderMinuteChart("min1");
      }
    } catch (e) {
      if (!silent) showToast("实时刷新失败：" + e.message, 4500);
    } finally {
      state.isRefreshing = false;
      if (!silent && btn) { btn.disabled = false; btn.textContent = "↻ 立即更新"; }
      updateAutoRefreshChip();
    }
  }
  function restartAutoRefreshTimer() {
    if (state.autoTimerId) { clearInterval(state.autoTimerId); state.autoTimerId = null; }
    if (state.autoRefreshSec <= 0) return;
    state.autoTimerId = setInterval(() => {
      updateAutoRefreshChip();
      if (document.hidden) return;
      if (isAshareTradingNow()) runLiveRefresh({ silent: true });
    }, state.autoRefreshSec * 1000);
  }
  function setupAutoRefreshEngine() {
    updateAutoRefreshChip();
    restartAutoRefreshTimer();
    if (state.autoRefreshSec > 0 && state.page === "live") {
      setTimeout(() => { if (!document.hidden) runLiveRefresh({ silent: true }); }, 900);
    }
    document.addEventListener("visibilitychange", () => {
      updateAutoRefreshChip();
      if (!document.hidden && state.autoRefreshSec > 0 && state.page === "live") {
        runLiveRefresh({ silent: true });
      }
    });
  }
})();
