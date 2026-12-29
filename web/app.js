/* A股申万一级行业技术分析与ETF择时看板 · 前端交互引擎 */
(function () {
  "use strict";

  const STORAGE_KEY = "sw_sector_radar_risk_cfg_v1";
  const state = {
    overview: null,
    sectorCache: {},
    viewMode: "decision", // decision | matrix
    sortKey: "total_score",
    sortDir: "desc",
    rrgFilter: "all", // all | strong | top10
    rrgShowAllTails: false,
    rrgFocusedCode: null,
    rrgChart: null,
    klineChart: null,
    currentDetail: null,
    klinePeriod: "daily", // daily | weekly
    subChartType: "vol", // vol | macd | rsi | kdj
    riskCfg: {
      total_capital: 500000,
      max_risk_per_trade_pct: 1.5,
      max_single_sector_pct: 20.0,
    },
  };

  // ---------------- 工具函数 ----------------
  const $ = (id) => document.getElementById(id);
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
      if (saved && typeof saved === "object") {
        return { ...base, ...saved };
      }
    } catch (_) {}
    return base;
  }

  function saveRiskCfg(cfg) {
    state.riskCfg = cfg;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch (_) {}
  }

  function signalBadgeClass(sig) {
    if (sig.includes("买点") || sig.includes("突破")) return "sig-buy";
    if (sig.includes("蓄势")) return "sig-squeeze";
    if (sig.includes("背离预警") || sig.includes("超跌")) return "sig-bottom";
    return "sig-warn";
  }

  function regimeTagClass(regime) {
    if (regime === "单边上升") return "tag-bull";
    if (regime === "缩量变盘前夕") return "tag-info";
    if (regime === "区间震荡") return "tag-warn";
    if (regime === "底部筑底预警") return "tag-neutral";
    return "tag-bear";
  }

  function scoreBarColor(score) {
    if (score >= 70) return "#d93025";
    if (score >= 52) return "#2563eb";
    if (score >= 38) return "#d97706";
    return "#0e9f6e";
  }

  function quadColor(q) {
    if (q === "领先") return "#d93025";
    if (q === "改善") return "#2563eb";
    if (q === "走弱") return "#d97706";
    return "#0e9f6e";
  }

  // ---------------- 数据初始化 ----------------
  async function init() {
    bindStaticEvents();
    try {
      const resp = await fetch("./data/overview.json?t=" + Date.now());
      if (!resp.ok) throw new Error("无法加载 overview.json，请先运行盘后数据更新脚本");
      const data = await resp.json();
      state.overview = data;
      state.riskCfg = loadRiskCfg(data.risk_defaults);
      renderAll();
    } catch (err) {
      showToast("数据加载失败：" + err.message, 6000);
      $("mkt-advice").textContent = "加载失败：" + err.message;
    }
  }

  function renderAll() {
    renderHeader();
    renderMarketEnv();
    renderRadar();
    renderRRG();
    renderTable();
  }

  // ---------------- 顶栏与页脚 ----------------
  function renderHeader() {
    const m = state.overview.meta;
    $("meta-trade-date").textContent = `交易日：${m.trade_date || "--"}`;
    $("meta-updated-at").textContent = `更新：${(m.generated_at || "").slice(5, 16)}`;
    const h = $("meta-health");
    if (m.degraded_count > 0) {
      h.textContent = `部分降级(${m.degraded_count})`;
      h.className = "meta-pill status-warn";
      h.title = (m.degraded_items || []).join("\n");
    } else {
      h.textContent = `31行业全绿 · ${m.elapsed_sec}s`;
      h.className = "meta-pill status-ok";
      h.title = "全部数据源采集正常";
    }
    $("footer-build-info").textContent = `快照生成：${m.generated_at}（版本 v${m.version}）`;
  }

  // ---------------- 区域 1：大盘环境温度计 ----------------
  function renderMarketEnv() {
    const env = state.overview.market_env;
    const box = $("market-regime-box");
    box.className =
      "market-regime-box " +
      (env.regime === "顺风区" ? "tone-tailwind" : env.regime === "震荡中性区" ? "tone-neutral" : "tone-headwind");

    $("mkt-regime-label").textContent = env.regime;
    $("mkt-temp-score").textContent = env.temperature_score;
    $("mkt-pos-factor").textContent = `${Math.round(env.position_factor * 100)}%（×${env.position_factor}）`;
    $("mkt-factor-desc").textContent =
      env.position_factor < 1 ? "已自动接入单行业仓位计算约束" : "可按标准单笔风控执行";
    $("mkt-advice").textContent = env.advice;

    // 流动性与恐慌告警条
    const alertBar = $("liquidity-alerts-bar");
    if (env.liquidity_alerts && env.liquidity_alerts.length > 0) {
      alertBar.innerHTML = "<strong>系统性/流动性预警：</strong>" + env.liquidity_alerts.map(esc).join(" ｜ ");
      alertBar.classList.remove("hidden");
    } else {
      alertBar.classList.add("hidden");
    }

    // 三大基准指数卡片
    $("bench-cards").innerHTML = (env.indices || [])
      .map((idx) => {
        const cls = idx.w_bull && idx.d_bull ? "tag-bull" : !idx.w_bull && !idx.d_bull ? "tag-bear" : "tag-warn";
        return `
          <div class="bench-card">
            <div class="bench-head">
              <span>${esc(idx.name)}</span>
              <span class="tag-mini ${cls}">${esc(idx.trend_label)}</span>
            </div>
            <div class="bench-price ${pctClass(idx.pct_chg)}">
              ${fmtNum(idx.close, 2)} <small style="font-size:12.5px">${fmtPct(idx.pct_chg)}</small>
            </div>
            <div class="bench-sub">
              <span>5日 ${fmtPct(idx.pct_5d, 1)}</span>
              <span>20日 ${fmtPct(idx.pct_20d, 1)}</span>
              <span>RSI ${fmtNum(idx.rsi, 0)}</span>
            </div>
          </div>`;
      })
      .join("");

    // 广度与宏观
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

  // ---------------- 区域 2：每日信号雷达 ----------------
  function renderRadar() {
    const r = state.overview.radar || {};
    const groups = [
      { key: "buy_signals", listId: "radar-list-buy", cntId: "radar-cnt-buy", empty: "今日暂无触发强右侧买点行业，保持耐心" },
      { key: "squeeze_watch", listId: "radar-list-squeeze", cntId: "radar-cnt-squeeze", empty: "暂无处于极低波动压缩区间的行业" },
      { key: "bottom_watch", listId: "radar-list-bottom", cntId: "radar-cnt-bottom", empty: "暂无新触发底部背离或极端超跌行业" },
      { key: "risk_alerts", listId: "radar-list-risk", cntId: "radar-cnt-risk", empty: "当前无显著高位钝化或基本面集中雷区" },
    ];

    groups.forEach((g) => {
      const arr = r[g.key] || [];
      $(g.cntId).textContent = arr.length;
      const box = $(g.listId);
      if (!arr.length) {
        box.innerHTML = `<div class="radar-empty">${g.empty}</div>`;
        return;
      }
      box.innerHTML = arr
        .map((item) => {
          const sigs = (item.signals || []).map((s) => `<span class="sig-pill ${signalBadgeClass(s)}">${esc(s)}</span>`).join("");
          const warnCnt = (item.warnings || []).length;
          const etfTxt = item.primary_etf?.code ? `${item.primary_etf.name}(${item.primary_etf.code})` : "无纯正ETF";
          return `
            <div class="radar-item" data-code="${item.code}">
              <div class="radar-item-top">
                <span>${esc(item.name)} <span class="tag-mini ${regimeTagClass(item.regime)}">${esc(item.regime)}</span></span>
                <span class="${pctClass(item.pct_chg)}">${fmtPct(item.pct_chg)}</span>
              </div>
              <div class="radar-item-mid">${sigs}</div>
              <div class="radar-item-bot">
                <span>分 ${item.total_score} · 体检 ${item.checklist_pass}/5 · 盈亏 ${fmtNum(item.rr_ratio, 1)}:1</span>
                <span>${warnCnt ? `⚠${warnCnt}` : ""} ${esc(etfTxt)}</span>
              </div>
            </div>`;
        })
        .join("");
      box.querySelectorAll(".radar-item").forEach((el) => {
        el.addEventListener("click", () => openDetail(el.dataset.code));
      });
    });
  }

  // ---------------- 区域 3：RRG 相对旋转轮动图 ----------------
  function renderRRG() {
    const sectors = state.overview.sectors || [];
    // 四象限清单汇总
    const quads = { 领先: [], 改善: [], 走弱: [], 滞后: [] };
    sectors.forEach((s) => {
      const q = s.rrg?.quadrant || "滞后";
      if (quads[q]) quads[q].push(s);
    });

    const quadMeta = [
      { key: "领先", desc: "强于大盘且加速", color: "#d93025" },
      { key: "改善", desc: "弱势转强酝酿轮动", color: "#2563eb" },
      { key: "走弱", desc: "高位强弩注意止盈", color: "#d97706" },
      { key: "滞后", desc: "跑输大盘暂宜观望", color: "#0e9f6e" },
    ];
    $("rrg-quad-summary").innerHTML = quadMeta
      .map((qm) => {
        const list = quads[qm.key];
        const names = list.slice(0, 6).map((x) => x.name).join("、") + (list.length > 6 ? ` 等${list.length}个` : "");
        return `
          <div class="quad-card" style="border-top:3px solid ${qm.color}">
            <div class="q-title">
              <span style="color:${qm.color}">${qm.key}象限（${list.length}）</span>
              <span class="muted-text">${qm.desc}</span>
            </div>
            <div class="q-names">${names || "暂无"}</div>
          </div>`;
      })
      .join("");

    // 过滤显示的行业
    let visible = sectors;
    if (state.rrgFilter === "strong") {
      visible = sectors.filter((s) => s.rrg?.quadrant === "领先" || s.rrg?.quadrant === "改善");
    } else if (state.rrgFilter === "top10") {
      visible = sectors.slice(0, 10);
    }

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

    // 计算坐标轴范围（围绕 100 对称美观）
    const xs = visible.map((s) => s.rrg?.rs_ratio ?? 100);
    const ys = visible.map((s) => s.rrg?.rs_momentum ?? 100);
    const spanX = Math.max(4.5, ...xs.map((x) => Math.abs(x - 100))) + 1.2;
    const spanY = Math.max(4.5, ...ys.map((y) => Math.abs(y - 100))) + 1.2;
    const minX = Math.floor(100 - spanX);
    const maxX = Math.ceil(100 + spanX);
    const minY = Math.floor(100 - spanY);
    const maxY = Math.ceil(100 + spanY);

    const series = [];

    // 1. 轨迹折线（显示全部或仅高亮当前聚焦行业）
    visible.forEach((s) => {
      const showTail = state.rrgShowAllTails || state.rrgFocusedCode === s.code;
      const tail = s.rrg?.tail || [];
      if (showTail && tail.length >= 2) {
        const isFocus = state.rrgFocusedCode === s.code;
        series.push({
          type: "line",
          name: s.name + "轨迹",
          data: tail.map((pt) => [pt.rs_ratio, pt.rs_momentum]),
          symbol: "circle",
          symbolSize: isFocus ? 6 : 4,
          smooth: 0.25,
          lineStyle: {
            width: isFocus ? 2.6 : 1.3,
            color: quadColor(s.rrg.quadrant),
            opacity: isFocus ? 0.95 : 0.45,
          },
          itemStyle: { color: quadColor(s.rrg.quadrant), opacity: isFocus ? 0.9 : 0.5 },
          silent: true,
          z: isFocus ? 6 : 2,
        });
      }
    });

    // 2. 行业散点
    series.push({
      type: "scatter",
      name: "申万一级行业",
      z: 10,
      data: visible.map((s) => {
        const isFocus = state.rrgFocusedCode === s.code;
        return {
          value: [s.rrg.rs_ratio, s.rrg.rs_momentum],
          code: s.code,
          name: s.name,
          sector: s,
          symbolSize: isFocus ? 18 : Math.max(9, Math.min(16, 8 + (s.total_score || 50) / 14)),
          itemStyle: {
            color: quadColor(s.rrg.quadrant),
            borderColor: isFocus ? "#0f172a" : "#ffffff",
            borderWidth: isFocus ? 2.5 : 1.5,
            shadowBlur: isFocus ? 10 : 0,
            shadowColor: "rgba(15,23,42,0.28)",
          },
        };
      }),
      label: {
        show: true,
        formatter: (p) => p.data.name,
        position: "right",
        distance: 4,
        fontSize: 11,
        color: "#1e293b",
      },
      markArea: {
        silent: true,
        itemStyle: { opacity: 0.45 },
        data: [
          [{ xAxis: 100, yAxis: 100, itemStyle: { color: "#fff1f2" } }, { xAxis: maxX, yAxis: maxY }],
          [{ xAxis: minX, yAxis: 100, itemStyle: { color: "#eff6ff" } }, { xAxis: 100, yAxis: maxY }],
          [{ xAxis: 100, yAxis: minY, itemStyle: { color: "#fffbeb" } }, { xAxis: maxX, yAxis: 100 }],
          [{ xAxis: minX, yAxis: minY, itemStyle: { color: "#ecfdf5" } }, { xAxis: 100, yAxis: 100 }],
        ],
      },
      markLine: {
        silent: true,
        symbol: "none",
        lineStyle: { type: "dashed", color: "#94a3b8", width: 1.2 },
        data: [{ xAxis: 100 }, { yAxis: 100 }],
      },
    });

    state.rrgChart.setOption(
      {
        grid: { left: 48, right: 24, top: 24, bottom: 38 },
        tooltip: {
          trigger: "item",
          formatter: (p) => {
            const s = p.data?.sector;
            if (!s) return "";
            return `
              <div style="font-weight:700;margin-bottom:4px">${esc(s.name)}（${s.code}） · ${esc(s.rrg.quadrant)}象限</div>
              <div>RS-Ratio(强弱): <b>${s.rrg.rs_ratio}</b> ｜ RS-Momentum(动量): <b>${s.rrg.rs_momentum}</b></div>
              <div>综合评分: <b>${s.total_score}</b> ｜ 行情: ${esc(s.regime)}</div>
              <div>当日: ${fmtPct(s.pct_chg)} ｜ 20日: ${fmtPct(s.pct_20d)}</div>
              <div style="color:#64748b;margin-top:3px">点击高亮近6周轮动轨迹</div>`;
          },
        },
        xAxis: {
          name: "RS-Ratio 相对强弱（>100强于沪深300）",
          nameLocation: "middle",
          nameGap: 23,
          min: minX,
          max: maxX,
          splitLine: { lineStyle: { color: "#e2e8f0", type: "dotted" } },
        },
        yAxis: {
          name: "RS-Momentum 动量",
          min: minY,
          max: maxY,
          splitLine: { lineStyle: { color: "#e2e8f0", type: "dotted" } },
        },
        series,
      },
      true
    );
  }

  function renderRRGFocus(code) {
    const s = (state.overview.sectors || []).find((x) => x.code === code);
    if (!s) return;
    const tail = s.rrg?.tail || [];
    const rows = tail
      .map((pt, idx) => {
        const q =
          pt.rs_ratio >= 100 && pt.rs_momentum >= 100
            ? "领先"
            : pt.rs_ratio >= 100
            ? "走弱"
            : pt.rs_momentum >= 100
            ? "改善"
            : "滞后";
        return `<li><span>${pt.date}${idx === tail.length - 1 ? " (最新)" : ""}</span><span>${pt.rs_ratio} / ${pt.rs_momentum} <b style="color:${quadColor(q)}">${q}</b></span></li>`;
      })
      .join("");
    $("rrg-focus-content").innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px">
        <strong>${esc(s.name)}（${s.code}）</strong>
        <button class="btn btn-primary" style="padding:3px 9px;font-size:11.5px" id="btn-rrg-open-detail">打开五步体检 ↗</button>
      </div>
      <ul class="rrg-trail-list">${rows}</ul>`;
    $("btn-rrg-open-detail").addEventListener("click", () => openDetail(code));
  }

  // ---------------- 区域 4：31行业双视图表格 ----------------
  function getFilteredSortedSectors() {
    const regimeF = $("filter-regime").value;
    const specialF = $("filter-special").value;
    const kw = ($("search-sector").value || "").trim().toLowerCase();

    let rows = [...(state.overview.sectors || [])];
    if (regimeF !== "all") rows = rows.filter((r) => r.regime === regimeF);
    if (specialF === "has_buy") {
      rows = rows.filter((r) =>
        (r.signals || []).some((s) => ["主升回踩买点", "放量突破买点", "缩量变盘突破", "缩量变盘蓄势"].includes(s))
      );
    } else if (specialF === "rr_ok") {
      rows = rows.filter((r) => (r.rr_ratio || 0) >= 2.0);
    } else if (specialF === "low_val") {
      rows = rows.filter((r) => r.pe_pctile_5y !== null && r.pe_pctile_5y <= 25.0);
    } else if (specialF === "pure_etf") {
      rows = rows.filter((r) => r.primary_etf?.has_pure_etf);
    } else if (specialF === "fund_ok") {
      rows = rows.filter((r) => r.fund_status !== "fail");
    }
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
    const getVal = (r, key) => {
      if (key === "name") return r.name;
      if (key === "rps20") return r.rps20 ?? -999;
      if (key === "adx") return r.matrix?.adx?.val ?? -999;
      if (key === "vol_ratio") return r.matrix?.vol_ratio?.val ?? -999;
      if (key === "rsi") return r.matrix?.rsi?.val ?? -999;
      if (key === "bbw_pctile") return r.matrix?.bbw_pctile?.val ?? 999;
      return r[key] ?? -999999;
    };
    rows.sort((a, b) => {
      const va = getVal(a, state.sortKey);
      const vb = getVal(b, state.sortKey);
      if (typeof va === "string") return va.localeCompare(vb, "zh-CN") * dir;
      return (va - vb) * dir;
    });
    return rows;
  }

  function renderTable() {
    const rows = getFilteredSortedSectors();
    const thead = $("sectors-thead");
    const tbody = $("sectors-tbody");

    const arrow = (k) => (state.sortKey === k ? (state.sortDir === "asc" ? " ▲" : " ▼") : "");

    if (state.viewMode === "decision") {
      thead.innerHTML = `
        <tr>
          <th data-sort="name">申万一级行业${arrow("name")}</th>
          <th data-sort="regime">行情状态${arrow("regime")}</th>
          <th data-sort="total_score">四维综合分${arrow("total_score")}</th>
          <th data-sort="checklist_pass">五步体检${arrow("checklist_pass")}</th>
          <th data-sort="pct_chg">当日${arrow("pct_chg")}</th>
          <th data-sort="pct_5d">5日${arrow("pct_5d")}</th>
          <th data-sort="pct_20d">20日${arrow("pct_20d")}</th>
          <th data-sort="up_ratio_pct">内部上涨占比${arrow("up_ratio_pct")}</th>
          <th data-sort="rr_ratio">盈亏比/止损${arrow("rr_ratio")}</th>
          <th data-sort="pe_pctile_5y">PE(5年分位)/排雷${arrow("pe_pctile_5y")}</th>
          <th>信号与防误用警示</th>
          <th>代表ETF</th>
        </tr>`;

      tbody.innerHTML = rows
        .map((r) => {
          const sigHtml = (r.signals || [])
            .map((s) => `<span class="sig-pill ${signalBadgeClass(s)}">${esc(s)}</span>`)
            .join("");
          const warnHtml = (r.warnings || [])
            .slice(0, 2)
            .map((w) => `<span class="sig-pill ${w.level === "danger" ? "sig-danger" : "sig-warn"}" title="${esc(w.detail)}">⚠${esc(w.label)}</span>`)
            .join("");
          const rrCls = r.rr_ratio >= 3 ? "text-up" : r.rr_ratio >= 2 ? "text-info" : "muted-text";
          const fundCls = r.fund_status === "fail" ? "tag-bear" : r.fund_status === "warn" ? "tag-warn" : "tag-info";
          const etf = r.primary_etf || {};
          return `
            <tr data-code="${r.code}">
              <td>
                <div class="sector-cell">
                  <span class="sector-name">${esc(r.name)}</span>
                  <span class="sector-code">${r.code} · ${esc(r.resonance)}</span>
                </div>
              </td>
              <td><span class="tag-mini ${regimeTagClass(r.regime)}">${esc(r.regime)}</span></td>
              <td>
                <div class="score-bar-cell">
                  <div class="score-track"><div class="score-fill" style="width:${r.total_score}%;background:${scoreBarColor(r.total_score)}"></div></div>
                  <span class="score-val">${r.total_score}</span>
                </div>
              </td>
              <td><span class="tag-mini ${r.checklist_pass >= 4 ? "tag-bull" : r.checklist_pass >= 3 ? "tag-warn" : "tag-neutral"}">${r.checklist_pass}/5 通过</span></td>
              <td class="${pctClass(r.pct_chg)}" style="font-weight:700">${fmtPct(r.pct_chg)}</td>
              <td class="${pctClass(r.pct_5d)}">${fmtPct(r.pct_5d, 1)}</td>
              <td class="${pctClass(r.pct_20d)}">${fmtPct(r.pct_20d, 1)}</td>
              <td>${r.up_ratio_pct !== null ? `<strong>${r.up_ratio_pct}%</strong> <span class="muted-text">(大涨${r.big_up_count})</span>` : "--"}</td>
              <td><strong class="${rrCls}">${fmtNum(r.rr_ratio, 2)}:1</strong><div class="muted-text">止损 -${fmtNum(r.stop_loss_pct, 1)}%</div></td>
              <td>
                <div>${fmtNum(r.pe, 1)} <span class="muted-text">(${r.pe_pctile_5y !== null ? r.pe_pctile_5y + "%" : "--"})</span></div>
                <span class="tag-mini ${fundCls}">${esc(r.fund_label)}</span>
              </td>
              <td><div class="pill-list">${sigHtml}${warnHtml || (!sigHtml ? '<span class="muted-text">—</span>' : "")}</div></td>
              <td>
                <div style="font-weight:600">${esc(etf.name || "无纯正ETF")}</div>
                <div class="muted-text">${etf.code ? `${etf.code} · 流动:${etf.liquidity_grade}` : "建议看龙头"}</div>
              </td>
            </tr>`;
        })
        .join("");
    } else {
      // 客观原始红绿灯矩阵视图
      thead.innerHTML = `
        <tr>
          <th data-sort="name">申万一级行业${arrow("name")}</th>
          <th data-sort="pct_chg">当日${arrow("pct_chg")}</th>
          <th>周线趋势</th>
          <th>日EMA排列</th>
          <th data-sort="adx">ADX强度${arrow("adx")}</th>
          <th>MACD状态</th>
          <th data-sort="rps20">20日RPS${arrow("rps20")}</th>
          <th>RRG象限</th>
          <th data-sort="vol_ratio">量比${arrow("vol_ratio")}</th>
          <th>OBV状态</th>
          <th data-sort="rsi">RSI(14)${arrow("rsi")}</th>
          <th>KDJ(K/D)</th>
          <th data-sort="bbw_pctile">BBW分位${arrow("bbw_pctile")}</th>
          <th data-sort="stop_loss_pct">止损幅度${arrow("stop_loss_pct")}</th>
        </tr>`;

      const toneCls = (t) =>
        t === "bull" ? "tag-bull" : t === "bear" ? "tag-bear" : t === "warn" ? "tag-warn" : t === "safe" ? "tag-info" : "tag-neutral";

      tbody.innerHTML = rows
        .map((r) => {
          const m = r.matrix || {};
          return `
            <tr data-code="${r.code}">
              <td><span class="sector-name">${esc(r.name)}</span> <span class="sector-code">${r.code}</span></td>
              <td class="${pctClass(r.pct_chg)}" style="font-weight:700">${fmtPct(r.pct_chg)}</td>
              <td><span class="tag-mini ${toneCls(m.w_trend?.tone)}">${esc(m.w_trend?.text)}</span></td>
              <td><span class="tag-mini ${toneCls(m.ema_align?.tone)}">${esc(m.ema_align?.text)}</span></td>
              <td><span class="tag-mini ${toneCls(m.adx?.tone)}">${esc(m.adx?.text)}</span></td>
              <td><span class="tag-mini ${toneCls(m.macd?.tone)}">${esc(m.macd?.text)}</span></td>
              <td><span class="tag-mini ${toneCls(m.rps20?.tone)}">${fmtNum(m.rps20?.val, 0)}</span></td>
              <td><span class="tag-mini" style="background:#fff;border:1px solid ${quadColor(r.rrg.quadrant)};color:${quadColor(r.rrg.quadrant)}">${esc(r.rrg.quadrant)}</span></td>
              <td><span class="tag-mini ${toneCls(m.vol_ratio?.tone)}">${fmtNum(m.vol_ratio?.val, 2)}x</span></td>
              <td><span class="tag-mini ${toneCls(m.obv?.tone)}">${esc(m.obv?.text)}</span></td>
              <td><span class="tag-mini ${toneCls(m.rsi?.tone)}">${fmtNum(m.rsi?.val, 1)}</span></td>
              <td><span class="tag-mini ${toneCls(m.kdj?.tone)}">${esc(m.kdj?.val)}</span></td>
              <td><span class="tag-mini ${toneCls(m.bbw_pctile?.tone)}">${esc(m.bbw_pctile?.text)}</span></td>
              <td><span class="tag-mini ${toneCls(m.atr_stop_pct?.tone)}">-${fmtNum(r.stop_loss_pct, 1)}%</span></td>
            </tr>`;
        })
        .join("");
    }

    // 绑定排序与行点击
    thead.querySelectorAll("th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const k = th.dataset.sort;
        if (state.sortKey === k) {
          state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
        } else {
          state.sortKey = k;
          state.sortDir = k === "name" ? "asc" : "desc";
        }
        renderTable();
      });
    });
    tbody.querySelectorAll("tr[data-code]").forEach((tr) => {
      tr.addEventListener("click", () => openDetail(tr.dataset.code));
    });
  }

  // ---------------- 区域 5：单行业深度下钻抽屉 ----------------
  async function openDetail(code) {
    $("detail-overlay").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    try {
      let detail = state.sectorCache[code];
      if (!detail) {
        const resp = await fetch(`./data/sectors/${code}.json?t=${Date.now()}`);
        if (!resp.ok) throw new Error("行业详情文件读取失败");
        detail = await resp.json();
        state.sectorCache[code] = detail;
      }
      state.currentDetail = detail;
      renderDetail(detail);
    } catch (e) {
      showToast("加载行业详情失败：" + e.message);
    }
  }

  function closeDetail() {
    $("detail-overlay").classList.add("hidden");
    document.body.style.overflow = "";
  }

  function renderDetail(detail) {
    const s = detail.summary;
    $("d-code").textContent = s.code;
    $("d-name").textContent = s.name;
    $("d-regime").textContent = s.regime;
    $("d-score").textContent = `四维综合分 ${s.total_score} (趋${s.dim_scores.trend}/动${s.dim_scores.momentum}/量${s.dim_scores.volume}/摆${s.dim_scores.osc})`;
    const pctEl = $("d-pct");
    pctEl.textContent = `${fmtNum(s.close, 2)} (${fmtPct(s.pct_chg)})`;
    pctEl.className = "pct-big " + pctClass(s.pct_chg);

    // 防误用警示条
    const warnRow = $("d-warnings-row");
    const warns = detail.risk_panel.warnings || [];
    if (warns.length) {
      warnRow.innerHTML = warns
        .map((w) => `<span class="warn-chip ${w.level}" title="${esc(w.detail)}">⚠ ${esc(w.label)}：${esc(w.detail)}</span>`)
        .join("");
      warnRow.classList.remove("hidden");
    } else {
      warnRow.classList.add("hidden");
    }

    // 五步全维体检条
    const re = detail.regime_explain;
    $("d-regime-mask-hint").textContent = `当前行情已启用：${(re.active_indicators || []).slice(0, 2).join("、")} ｜ 自动屏蔽：${(re.masked_indicators || [])[0] || "无"}`;
    const stIcon = { pass: "✓ 通过", warn: "△ 谨慎", fail: "✕ 未过" };
    $("d-checklist-grid").innerHTML = (detail.checklist || [])
      .map(
        (c) => `
        <div class="chk-card st-${c.status}">
          <div class="chk-card-top">
            <span>STEP ${c.step} · ${esc(c.name)}</span>
            <span>${stIcon[c.status] || ""}</span>
          </div>
          <div class="chk-card-sum">${esc(c.summary)}</div>
          <div class="chk-card-dtl">${esc(c.detail)}</div>
        </div>`
      )
      .join("");

    // 止损护栏卡片 + 仓位反推计算器初始化
    const rp = detail.risk_panel;
    const rrEl = $("d-rr-pill");
    rrEl.textContent = `盈亏比 ${fmtNum(rp.rr_ratio, 2)}:1 · ${rp.rr_grade}`;
    rrEl.className = "rr-pill " + (rp.rr_ratio >= 3 ? "tag-bull" : rp.rr_ratio >= 2 ? "tag-info" : "tag-warn");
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

  // ---------------- 账户级反推仓位计算器 ----------------
  function setupPositionCalculator(detail) {
    const sel = $("calc-target-select");
    const opts = [];
    const etfs = detail.etfs?.items || [];
    etfs.forEach((e, idx) => {
      if (e.price) {
        opts.push({
          val: `etf_${idx}`,
          label: `${e.alias || e.name}(${e.code}) · 现价¥${e.price} · ATR止损-${e.atr_stop_pct}%`,
          price: e.price,
          stopPct: e.atr_stop_pct,
          isEtf: true,
        });
      }
    });
    opts.push({
      val: "index",
      label: `${detail.summary.name}指数口径 · 参考止损-${detail.risk_panel.stop_loss_pct}%`,
      price: null,
      stopPct: detail.risk_panel.stop_loss_pct,
      isEtf: false,
    });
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

    // 1. 单笔最大亏损反推仓位
    const maxLossMoney = cap * (riskPct / 100.0);
    const byRiskStop = maxLossMoney / (stopPct / 100.0);
    // 2. 单行业硬上限
    const bySectorCap = cap * (secCapPct / 100.0);
    // 3. 大盘环境系数调整后的行业上限
    const byMarketFactor = bySectorCap * mktFactor;

    const finalMoney = Math.min(byRiskStop, bySectorCap, byMarketFactor);
    const finalPct = (finalMoney / cap) * 100.0;

    let binding = "单笔止损风险约束生效";
    if (finalMoney === byMarketFactor && mktFactor < 1.0 && byMarketFactor < byRiskStop) {
      binding = `大盘环境系数(×${mktFactor})约束生效`;
    } else if (finalMoney === bySectorCap && bySectorCap < byRiskStop) {
      binding = `单行业上限(${secCapPct}%)约束生效`;
    }

    let sharesHtml = "";
    if (chosen.isEtf && chosen.price > 0) {
      const shares = Math.floor(finalMoney / chosen.price / 100) * 100;
      const actualMoney = shares * chosen.price;
      sharesHtml = `<div>对应 ETF 建议上限：<strong>${shares.toLocaleString()} 份</strong>（约 ${fmtMoney(actualMoney)}，按100份整数倍）</div>`;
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

  // ---------------- ETF / 基本面 / 宽度 / 历史胜率 渲染 ----------------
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
          const liqCls = e.liquidity_grade === "高" ? "tag-bull" : e.liquidity_grade === "中" ? "tag-info" : "tag-warn";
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
                <span>20日较指数偏离：<strong>${fmtPct(e.tracking_diff_20d, 2)}</strong> ｜ 1.5ATR止损 ¥${fmtNum(e.atr_stop, 3)}</span>
                <a href="javascript:void(0)" class="text-info" data-pick-etf="etf_${idx}" style="font-weight:600;text-decoration:none">带入计算器 ↑</a>
              </div>
            </div>`;
        })
        .join("");

    $("d-etf-list")
      .querySelectorAll("[data-pick-etf]")
      .forEach((a) => {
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
    badge.textContent = f.label;
    badge.className = "fund-pill " + (f.status === "fail" ? "tag-bear" : f.status === "warn" ? "tag-warn" : "tag-info");

    const pctColor = (p) => (p === null ? "#94a3b8" : p >= 85 ? "#d93025" : p <= 25 ? "#2563eb" : "#64748b");
    const flagsHtml = (f.flags || [])
      .map((fl) => `<div class="flag-item flag-${fl.type}">${esc(fl.text)}</div>`)
      .join("");

    $("d-fund-body").innerHTML = `
      <div class="fund-kv-grid">
        <div class="fund-kv">
          <div class="rl-label">市盈率 PE（5年分位 ${f.pe_pctile_5y !== null ? f.pe_pctile_5y + "%" : "--"}）</div>
          <div class="rl-val">${fmtNum(f.pe, 1)} <small class="muted-text">股息率 ${fmtNum(f.dividend_yield_pct, 2)}%</small></div>
          <div class="pct-bar-mini"><div class="pct-bar-fill" style="width:${f.pe_pctile_5y || 0}%;background:${pctColor(f.pe_pctile_5y)}"></div></div>
        </div>
        <div class="fund-kv">
          <div class="rl-label">市净率 PB（5年分位 ${f.pb_pctile_5y !== null ? f.pb_pctile_5y + "%" : "--"}）</div>
          <div class="rl-val">${fmtNum(f.pb, 2)} <small class="muted-text">亏损股 ${f.loss_ratio_pct !== null ? f.loss_ratio_pct + "%" : "--"}</small></div>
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
      <div class="flag-list">${flagsHtml || '<div class="muted-text">各项估值与排雷指标均处于中性正常区间。</div>'}</div>`;
  }

  function renderBreadthCard(detail) {
    const b = detail.breadth;
    $("d-breadth-meta").textContent = `有效 ${b.valid_non_st}家（已剔除 ${b.st_count}家ST）`;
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
        <span class="muted-text">大涨≥5%: ${b.big_up_count} ｜ 涨停: ${b.limit_up_count}</span>
      </div>
      <div class="muted-text">成交额 ${fmtNum(b.amount_yi, 1)}亿 ｜ 占全市场 ${fmtNum(b.amount_share_pct, 2)}%（较20日均 ${b.amount_share_chg !== null ? (b.amount_share_chg >= 0 ? "+" : "") + b.amount_share_chg + "%" : "--"}）</div>
      <table class="top-stocks-table">
        <thead><tr><th>当日领涨代表股(Top5)</th><th>涨跌幅</th><th>成交额</th><th>换手</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="muted-text">暂无成交活跃成分股数据</td></tr>'}</tbody>
      </table>`;
  }

  function setupBacktestPanel(detail) {
    const sel = $("bt-signal-select");
    const sigKeys = Object.keys(detail.backtest?.market_benchmark || {});
    sel.innerHTML = sigKeys.map((k) => `<option value="${esc(k)}">${esc(k)}</option>`).join("");
    // 优先默认选中当前行业今日触发的标准化信号
    const activeMatch = (detail.summary.signals || []).find((s) => sigKeys.includes(s));
    if (activeMatch) sel.value = activeMatch;
    renderBacktestTable();
  }

  function renderBacktestTable() {
    const detail = state.currentDetail;
    if (!detail) return;
    const sig = $("bt-signal-select").value;
    const secStat = detail.backtest?.sector?.[sig] || { count: 0, horizons: {} };
    const mktStat = detail.backtest?.market_benchmark?.[sig] || { count: 0, horizons: {} };

    const rowHtml = (label, stat) => {
      const h5 = stat.horizons?.["5"] || {};
      const h10 = stat.horizons?.["10"] || {};
      const h20 = stat.horizons?.["20"] || {};
      const cell = (h) =>
        h.win_rate === null || h.win_rate === undefined
          ? `<span class="muted-text">--</span>`
          : `<div><strong>${h.win_rate}%</strong></div><div class="${pctClass(h.avg_ret)}" style="font-size:11px">均${fmtPct(h.avg_ret, 1)} / 撤${fmtNum(h.median_mdd, 1)}%</div>`;
      return `
        <tr>
          <td><strong>${label}</strong> <span class="muted-text">(n=${stat.count})</span></td>
          <td>${cell(h5)}</td>
          <td>${cell(h10)}</td>
          <td>${cell(h20)}</td>
        </tr>`;
    };

    $("bt-table-wrap").innerHTML = `
      <table class="bt-table">
        <thead>
          <tr>
            <th>样本范围（${esc(sig)}）</th>
            <th>未来5日（胜率 / 均益·中位回撤）</th>
            <th>未来10日（胜率 / 均益·中位回撤）</th>
            <th>未来20日（胜率 / 均益·中位回撤）</th>
          </tr>
        </thead>
        <tbody>
          ${rowHtml(detail.summary.name + "本行业", secStat)}
          ${rowHtml("全31行业大样本基准", mktStat)}
        </tbody>
      </table>
      <div class="muted-text" style="margin-top:6px">
        口径：近 ${detail.backtest.lookback_days} 交易日内触发信号（同信号 ${detail.backtest.cooldown_days} 日去重，以触发日收盘价计，严格无未来函数）。单行业样本过少(n&lt;5)时请以全31行业大样本为参考。
      </div>`;
  }

  // ---------------- 专业联动 K 线图 ----------------
  function renderKlineChart() {
    const detail = state.currentDetail;
    if (!detail) return;
    const bars = state.klinePeriod === "weekly" ? detail.weekly_kline : detail.daily_kline;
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
        name: "K线",
        type: "candlestick",
        data: ohlc,
        itemStyle: {
          color: "#d93025",
          color0: "#0e9f6e",
          borderColor: "#d93025",
          borderColor0: "#0e9f6e",
        },
      },
    ];

    if (showLevels) {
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

    if (showMarkers) {
      const dateSet = new Set(dates);
      const pts = (detail.backtest?.markers || [])
        .filter((m) => dateSet.has(m.date))
        .map((m) => ({
          name: m.signal,
          coord: [m.date, m.price],
          value: m.signal.slice(0, 2),
          itemStyle: { color: m.signal.includes("底") || m.signal.includes("超跌") ? "#0e9f6e" : "#1d4ed8" },
        }));
      series[0].markPoint = {
        symbol: "pin",
        symbolSize: 30,
        label: { fontSize: 9.5, color: "#fff" },
        data: pts,
      };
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

    // 副图配置
    const subType = state.subChartType;
    const yAxes = [
      { scale: true, splitArea: { show: false }, splitLine: { lineStyle: { color: "#f1f5f9" } } },
      { gridIndex: 1, scale: true, splitNumber: 3, splitLine: { lineStyle: { color: "#f1f5f9" } } },
    ];

    if (subType === "vol") {
      yAxes.push({ gridIndex: 1, scale: true, show: false });
      series.push(
        {
          name: "成交额(亿)",
          type: "bar",
          xAxisIndex: 1,
          yAxisIndex: 1,
          data: bars.map((b) => ({
            value: b.v,
            itemStyle: { color: b.c >= b.o ? "rgba(217,48,37,0.55)" : "rgba(14,159,110,0.55)" },
          })),
        },
        {
          name: "OBV",
          type: "line",
          xAxisIndex: 1,
          yAxisIndex: 2,
          showSymbol: false,
          data: bars.map((b) => b.obv),
          lineStyle: { width: 1.4, color: "#0f2942" },
        }
      );
    } else if (subType === "macd") {
      series.push(
        {
          name: "MACD柱",
          type: "bar",
          xAxisIndex: 1,
          yAxisIndex: 1,
          data: bars.map((b) => ({
            value: b.hist,
            itemStyle: { color: (b.hist || 0) >= 0 ? "#d93025" : "#0e9f6e" },
          })),
        },
        { name: "DIF", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dif), lineStyle: { width: 1.3, color: "#1d4ed8" } },
        { name: "DEA", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dea), lineStyle: { width: 1.3, color: "#d97706" } }
      );
    } else if (subType === "rsi") {
      series.push({
        name: "RSI(14)",
        type: "line",
        xAxisIndex: 1,
        yAxisIndex: 1,
        showSymbol: false,
        data: bars.map((b) => b.rsi),
        lineStyle: { width: 1.6, color: "#1d4ed8" },
        markLine: {
          silent: true,
          symbol: "none",
          lineStyle: { type: "dashed", color: "#94a3b8" },
          data: [{ yAxis: 70 }, { yAxis: 50 }, { yAxis: 30 }],
        },
      });
    } else if (subType === "kdj") {
      series.push(
        { name: "K", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.k), lineStyle: { width: 1.3, color: "#1d4ed8" } },
        { name: "D", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.dv), lineStyle: { width: 1.3, color: "#d97706" } },
        { name: "J", type: "line", xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, data: bars.map((b) => b.j), lineStyle: { width: 1.1, color: "#9333ea" } }
      );
    }

    const startPct = bars.length > 110 ? Math.round(((bars.length - 110) / bars.length) * 100) : 0;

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

  // ---------------- 事件绑定 ----------------
  function bindStaticEvents() {
    // RRG 过滤
    $("rrg-filter-group").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("rrg-filter-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.rrgFilter = btn.dataset.rrg;
      renderRRG();
    });
    $("rrg-show-all-tails").addEventListener("change", (e) => {
      state.rrgShowAllTails = e.target.checked;
      renderRRG();
    });

    // 表格双视图切换与筛选
    $("view-mode-group").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("view-mode-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.viewMode = btn.dataset.view;
      renderTable();
    });
    $("filter-regime").addEventListener("change", renderTable);
    $("filter-special").addEventListener("change", renderTable);
    $("search-sector").addEventListener("input", renderTable);

    // 详情抽屉开关
    $("btn-close-detail").addEventListener("click", closeDetail);
    $("detail-overlay").addEventListener("click", (e) => {
      if (e.target === $("detail-overlay")) closeDetail();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeDetail();
        $("settings-overlay").classList.add("hidden");
      }
    });

    // K线工具栏
    $("kline-period-group").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("kline-period-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.klinePeriod = btn.dataset.period;
      renderKlineChart();
    });
    $("subchart-group").addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      $("subchart-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.subChartType = btn.dataset.sub;
      renderKlineChart();
    });
    ["chk-ema", "chk-boll", "chk-levels", "chk-markers"].forEach((id) => {
      $(id).addEventListener("change", renderKlineChart);
    });
    $("bt-signal-select").addEventListener("change", renderBacktestTable);

    // 仓位计算器实时重算
    $("calc-target-select").addEventListener("change", () => {
      const sel = $("calc-target-select");
      const chosen = (sel._opts || []).find((o) => o.val === sel.value);
      if (chosen) $("calc-stop-pct").value = chosen.stopPct;
      recalcPosition();
    });
    ["calc-capital", "calc-risk-pct", "calc-sector-cap", "calc-stop-pct"].forEach((id) => {
      $(id).addEventListener("input", recalcPosition);
    });

    // 账户风控设置弹窗
    $("btn-open-settings").addEventListener("click", () => {
      $("set-capital").value = state.riskCfg.total_capital;
      $("set-risk-pct").value = state.riskCfg.max_risk_per_trade_pct;
      $("set-sector-cap").value = state.riskCfg.max_single_sector_pct;
      $("settings-overlay").classList.remove("hidden");
    });
    $("btn-close-settings").addEventListener("click", () => $("settings-overlay").classList.add("hidden"));
    $("btn-reset-settings").addEventListener("click", () => {
      const d = state.overview?.risk_defaults || {};
      $("set-capital").value = d.total_capital ?? 500000;
      $("set-risk-pct").value = d.max_risk_per_trade_pct ?? 1.5;
      $("set-sector-cap").value = d.max_single_sector_pct ?? 20.0;
    });
    $("btn-save-settings").addEventListener("click", () => {
      saveRiskCfg({
        total_capital: Math.max(10000, Number($("set-capital").value) || 500000),
        max_risk_per_trade_pct: Math.max(0.2, Number($("set-risk-pct").value) || 1.5),
        max_single_sector_pct: Math.max(5, Number($("set-sector-cap").value) || 20),
      });
      $("settings-overlay").classList.add("hidden");
      if (state.currentDetail) setupPositionCalculator(state.currentDetail);
      showToast("账户级风控参数已保存（本地生效）");
    });

    // 本地刷新数据接口（静态托管环境自动给出友好引导）
    $("btn-refresh-data").addEventListener("click", async () => {
      const host = window.location.hostname || "";
      const isLocal = host === "127.0.0.1" || host === "localhost" || host === "";
      if (!isLocal) {
        showToast("当前为云端静态网页：每个交易日盘后（16:30 / 18:30）由 GitHub Actions 自动更新，也可在仓库 Actions 页面点击 Run workflow 手动刷新。", 6000);
        return;
      }
      const btn = $("btn-refresh-data");
      btn.disabled = true;
      btn.textContent = "更新中(约20秒)...";
      showToast("正在后台拉取最新申万行业、ETF与全市场快照...", 12000);
      try {
        const res = await fetch("/api/refresh", { method: "POST" });
        if (!res.ok) throw new Error("静态托管模式不支持在线触发，请在本地运行「立即更新数据.bat」");
        const j = await res.json();
        if (!j.ok) throw new Error(j.error || "更新失败");
        state.sectorCache = {};
        const ovResp = await fetch("./data/overview.json?t=" + Date.now());
        state.overview = await ovResp.json();
        renderAll();
        showToast(`更新成功！交易日 ${state.overview.meta.trade_date}（耗时 ${j.elapsed_sec}s）`, 4500);
      } catch (err) {
        showToast(err.message, 5000);
      } finally {
        btn.disabled = false;
        btn.textContent = "↻ 立即更新数据";
      }
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
