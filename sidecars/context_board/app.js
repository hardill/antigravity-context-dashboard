function syncColorScheme() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
  const m = /^#([0-9a-f]{6})$/i.exec(bg) || /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/i.exec(bg);
  let isDark = true;
  if (m && m.length === 2) {
    const n = parseInt(m[1], 16);
    const lum = (((n >> 16) & 255) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000;
    isDark = lum < 128;
  } else if (m && m.length === 4) {
    const lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
    isDark = lum < 128;
  }
  document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
}

window.addEventListener('message', (e) => {
  if (e.data?.type === 'theme-change') {
    queueMicrotask(syncColorScheme);
  }
});
syncColorScheme();

const BREAKDOWN_COLORS = ['#38bdf8', '#818cf8', '#34d399', '#fbbf24', '#f472b6', '#a78bfa'];

const state = {
  followActive: true,
  selectedConvId: '',
  activeSnapshotConvId: '',
  activeTab: 'context',
  turnsLimit: 20,
  collapsed: localStorage.getItem('cd_collapsed') !== 'false',
  pricingMode: localStorage.getItem('cd_pricing_mode') === 'standard' ? 'standard' : 'promo',
  historyRange: localStorage.getItem('cd_history_range') || 'all',
  heatmapWeeks: localStorage.getItem('cd_heatmap_weeks') === '12' ? 12 : 53,
  historySubtab: 'models',
  historyLoaded: false,
  lastHistoryData: null,
  lastCacheWindow: null,
  searchScope: 'all',
  timer: null,
};

function applyCollapseState() {
  const shell = document.querySelector('.shell');
  const btn = document.getElementById('collapse-btn');
  if (!shell || !btn) return;
  shell.classList.toggle('is-collapsed', state.collapsed);
  btn.textContent = state.collapsed ? '▾ 展开' : '▴ 精简';
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(2)}K`;
  return String(v);
}

function fmtUsd(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  if (v === 0) return '$0.00';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

function fmtDuration(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function fmtDateTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

function fmtReset(iso) {
  if (!iso) return '未知';
  const diff = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return '即将重置';
  const mins = Math.floor(diff / 60000);
  const hrs = Math.floor(mins / 60);
  const days = Math.floor(hrs / 24);
  if (days > 0) return `${days}天${hrs % 24}小时后`;
  if (hrs > 0) return `${hrs}小时${mins % 60}分后`;
  return `${mins}分钟后`;
}

function pctClass(pct) {
  if (pct >= 80) return 'danger';
  if (pct >= 50) return 'warn';
  return '';
}

function anomalyText(a) {
  if (!a) return '';
  const gapSec = Math.round((a.gapMs || 0) / 1000);
  const label = a.kind === 'cleared'
    ? '⚠ 缓存归零'
    : a.kind === 'dropped'
      ? '⚠ 缓存骤降'
      : '⚠ 持续未命中';
  return `${label} (${gapSec}s内 ${a.prevHit}% → ${a.curHit}%)`;
}

function apiFetch(url, options = {}) {
  const fetcher = window.sidecar?.fetch || fetch;
  return fetcher(url, options).then(async (res) => {
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.error) msg = body.error;
      } catch {
        // Keep HTTP status message.
      }
      throw new Error(msg);
    }
    return res.json();
  });
}

function switchTab(target) {
  state.activeTab = target;
  document.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.tab === target;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${target}`);
  });
  if (target === 'history' && !state.historyLoaded) {
    loadHistory(false);
  }
}

function jumpToConversation(convId) {
  if (!convId) return;
  state.followActive = false;
  state.selectedConvId = convId;
  state.turnsLimit = 20;
  switchTab('context');
  loadOverview();
}

function updateCacheWindowBadge() {
  const badge = document.getElementById('cache-window-badge');
  if (!badge) return;
  const cw = state.lastCacheWindow;
  if (!cw || cw.assumedWindowMs == null || !cw.lastRequestAtMs) {
    badge.classList.add('hidden');
    return;
  }
  const elapsed = Math.max(0, Date.now() - cw.lastRequestAtMs);
  const rem = Math.max(0, cw.assumedWindowMs - elapsed);
  if (rem <= 0) {
    badge.textContent = '缓存观察窗已过期 · 本地估算';
    badge.className = 'badge badge-warn';
  } else {
    const sec = Math.ceil(rem / 1000);
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, '0');
    badge.textContent = `缓存观察窗 ~${m}:${s} · 本地估算`;
    badge.className = 'badge badge-info';
  }
}

function renderConversations(conversations, currentId, hostId) {
  const select = document.getElementById('conv-select');
  select.innerHTML = '';

  const autoOpt = document.createElement('option');
  autoOpt.value = '__auto__';
  autoOpt.textContent = '⚡ 自动跟随当前活跃会话';
  select.appendChild(autoOpt);

  for (const c of conversations) {
    const opt = document.createElement('option');
    opt.value = c.id;
    const tag = c.id === hostId ? '★ ' : '';
    const running = c.status === 'CASCADE_RUN_STATUS_RUNNING' ? '[运行中] ' : '';
    opt.textContent = `${tag}${running}${c.summary}`;
    select.appendChild(opt);
  }

  if (state.followActive) {
    select.value = '__auto__';
  } else if (state.selectedConvId && [...select.options].some((o) => o.value === state.selectedConvId)) {
    select.value = state.selectedConvId;
  } else if (currentId && [...select.options].some((o) => o.value === currentId)) {
    select.value = currentId;
  }
}

function renderCompactBar(snapshot) {
  const el = document.getElementById('compact-text');
  if (!el) return;
  if (!snapshot || snapshot.empty) {
    el.textContent = '暂无活跃会话';
    return;
  }
  const model = snapshot.activeModel?.label || 'Unknown';
  const ctx = snapshot.context || {};
  const tot = snapshot.totals || {};
  const spd = snapshot.speed || {};
  const hit = `${((tot.avgCacheHitRate || 0) * 100).toFixed(0)}%`;
  const speedPart = spd.lastTokensPerSec != null
    ? `${spd.lastTokensPerSec} tok/s`
    : fmtDuration(spd.lastDurationMs);
  const compFlag = ctx.compressionEvents > 0 ? ' · 🗜' : '';
  const costPart = typeof tot.costUsd === 'number' ? ` · ${fmtUsd(tot.costUsd)}` : '';
  const warnPart = tot.cacheAnomalies > 0 ? ` · ⚠${tot.cacheAnomalies}` : '';
  el.textContent = `${model} · ${fmtNum(ctx.currentTokens)}/${fmtNum(ctx.compressionLimit)} (${ctx.compressionPct}%)${compFlag} · 缓${hit} · ${speedPart}${costPart}${warnPart}`;
}

function renderBreakdown(breakdown) {
  const sec = document.getElementById('breakdown-section');
  const bar = document.getElementById('breakdown-bar');
  const legend = document.getElementById('breakdown-legend');
  const totalEl = document.getElementById('breakdown-total');

  const cats = (breakdown?.categories || []).filter((c) => c.tone !== 'free' && c.tokens > 0);
  if (!cats.length) {
    sec.classList.add('hidden');
    return;
  }

  sec.classList.remove('hidden');
  totalEl.textContent = `${fmtNum(breakdown.usedTokens)} tokens`;
  bar.innerHTML = '';
  legend.innerHTML = '';

  const sum = cats.reduce((a, b) => a + b.tokens, 0) || 1;
  cats.forEach((cat, idx) => {
    const color = BREAKDOWN_COLORS[idx % BREAKDOWN_COLORS.length];
    const pct = Math.max(2, Number(((cat.tokens / sum) * 100).toFixed(1)));
    const seg = document.createElement('div');
    seg.className = 'stacked-seg';
    seg.style.width = `${pct}%`;
    seg.style.background = color;
    seg.title = `${cat.label}: ${fmtNum(cat.tokens)} (${cat.percent ?? pct}%)`;
    bar.appendChild(seg);

    const item = document.createElement('span');
    item.className = 'legend-item';
    item.innerHTML = `<span class="legend-dot" style="background:${color}"></span>${esc(cat.label)} <span class="mono">${fmtNum(cat.tokens)}</span>`;
    legend.appendChild(item);
  });
}

function renderSparkline(trend = [], peakTps = null) {
  const card = document.getElementById('sparkline-card');
  const wrap = document.getElementById('sparkline-wrap');
  const meta = document.getElementById('sparkline-meta');
  const valid = (trend || []).filter((p) => typeof p.tps === 'number' && Number.isFinite(p.tps) && p.tps > 0);
  if (valid.length < 2) {
    card.classList.add('hidden');
    return;
  }

  card.classList.remove('hidden');
  const latest = valid.at(-1).tps;
  meta.textContent = peakTps != null ? `最新 ${latest} · 峰值 ${peakTps} tok/s` : `最新 ${latest} tok/s`;

  const w = 300;
  const h = 44;
  const pad = 5;
  const vals = valid.map((p) => p.tps);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = Math.max(1, maxV - minV);

  const coords = valid.map((p, idx) => {
    const x = pad + (idx / (valid.length - 1)) * (w - pad * 2);
    const y = h - pad - ((p.tps - minV) / span) * (h - pad * 2);
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), ...p };
  });

  const pointsAttr = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const dots = coords
    .map((c) => {
      const fill = c.anomaly ? 'var(--cd-danger)' : 'var(--cd-accent)';
      const r = c.anomaly ? 3.2 : 2.2;
      return `<circle cx="${c.x}" cy="${c.y}" r="${r}" fill="${fill}"><title>#${c.stepIndex}: ${c.tps} tok/s · TTFT ${fmtDuration(c.ttftMs)}</title></circle>`;
    })
    .join('');

  wrap.innerHTML = `
    <svg class="sparkline-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <polyline fill="none" stroke="var(--cd-accent)" stroke-width="1.6" points="${pointsAttr}"></polyline>
      ${dots}
    </svg>
  `;
}

function renderSubagents(subagents) {
  const card = document.getElementById('subagents-card');
  const summary = document.getElementById('subagents-summary');
  const list = document.getElementById('subagents-list');

  if (!subagents || !subagents.count) {
    card.classList.add('hidden');
    return;
  }

  card.classList.remove('hidden');
  const hitText = subagents.cacheHitRate != null ? ` · 缓${(subagents.cacheHitRate * 100).toFixed(0)}%` : '';
  const costText = typeof subagents.costUsd === 'number' ? ` · ${fmtUsd(subagents.costUsd)}` : '';
  summary.textContent = `${subagents.count} 个 · ${fmtNum(subagents.totalTokens)}${hitText}${costText}`;

  list.innerHTML = '';
  for (const item of subagents.items) {
    const row = document.createElement('div');
    row.className = 'turn-row clickable';
    row.title = `点击查看子智能体会话 ${item.conversationId}`;
    const hit = item.cacheHitRate != null ? `${(item.cacheHitRate * 100).toFixed(0)}%` : '—';
    row.innerHTML = `
      <div class="row-top">
        <span><strong>${esc(item.role || item.typeName || 'Subagent')}</strong> · ${esc(item.modelLabel)}</span>
        <span class="mono">${fmtNum(item.totalTokens)} · ${fmtUsd(item.costUsd)}</span>
      </div>
      <div class="row-sub mono">
        <span>${item.turns} 轮</span>
        <span>缓存命中 ${hit}</span>
        <span>${esc(item.conversationId.slice(0, 8))}</span>
      </div>
    `;
    row.addEventListener('click', () => jumpToConversation(item.conversationId));
    list.appendChild(row);
  }
}

function renderSnapshotTurnSelect(userTurns = []) {
  const row = document.getElementById('snapshot-export-row');
  const select = document.getElementById('snapshot-turn-select');
  if (!Array.isArray(userTurns) || !userTurns.length) {
    row.classList.add('hidden');
    return;
  }
  const prevVal = select.value;
  row.classList.remove('hidden');
  select.innerHTML = '';
  for (const t of userTurns) {
    const opt = document.createElement('option');
    opt.value = String(t.turnNumber);
    opt.textContent = `截至第 ${t.turnNumber} 轮: ${t.preview}`;
    select.appendChild(opt);
  }
  if (prevVal && [...select.options].some((o) => o.value === prevVal)) {
    select.value = prevVal;
  } else {
    select.value = String(userTurns.at(-1).turnNumber);
  }
}

function renderContext(snapshot) {
  const emptyEl = document.getElementById('context-empty');
  const bodyEl = document.getElementById('context-body');
  const modelPill = document.getElementById('model-pill');

  if (!snapshot || snapshot.empty) {
    emptyEl.classList.remove('hidden');
    bodyEl.classList.add('hidden');
    modelPill.textContent = '无会话';
    state.lastCacheWindow = null;
    updateCacheWindowBadge();
    return;
  }

  emptyEl.classList.add('hidden');
  bodyEl.classList.remove('hidden');

  modelPill.textContent = snapshot.activeModel?.label || 'Unknown';
  state.lastCacheWindow = snapshot.cacheWindow || null;
  updateCacheWindowBadge();

  const ctx = snapshot.context;
  const compPct = Math.min(100, ctx.compressionPct || 0);
  const modelPct = Math.min(100, ctx.modelPct || 0);

  document.getElementById('comp-text').textContent =
    `${fmtNum(ctx.currentTokens)} / ${fmtNum(ctx.compressionLimit)} (${ctx.compressionPct}%)`;
  const compBar = document.getElementById('comp-bar');
  compBar.style.width = `${compPct}%`;
  compBar.className = `progress-fill ${pctClass(ctx.compressionPct)}`;

  document.getElementById('model-ctx-text').textContent =
    `${fmtNum(ctx.currentTokens)} / ${fmtNum(ctx.modelContextLimit)} (${ctx.modelPct}%)`;
  document.getElementById('model-ctx-bar').style.width = `${modelPct}%`;

  const compressBadge = document.getElementById('compress-badge');
  if (ctx.compressionEvents > 0) {
    compressBadge.textContent = `🗜 已压缩 ${ctx.compressionEvents} 次`;
    compressBadge.classList.remove('hidden');
  } else {
    compressBadge.classList.add('hidden');
  }

  renderBreakdown(ctx.breakdown);
  renderSnapshotTurnSelect(snapshot.userTurns);

  const tot = snapshot.totals;
  const spd = snapshot.speed;
  document.getElementById('kpi-input').textContent = `${fmtNum(ctx.freshInput)} / ${fmtNum(ctx.cacheRead)}`;
  document.getElementById('kpi-cache-rate').textContent =
    `累计命中 ${(tot.avgCacheHitRate * 100).toFixed(1)}%`;

  const anomalyBadge = document.getElementById('kpi-anomaly-badge');
  if (tot.cacheAnomalies > 0) {
    anomalyBadge.textContent = `⚠ 掉缓存 ${tot.cacheAnomalies}`;
    anomalyBadge.classList.remove('hidden');
  } else {
    anomalyBadge.classList.add('hidden');
  }

  document.getElementById('kpi-speed').textContent =
    spd.lastTokensPerSec != null ? `${spd.lastTokensPerSec} tok/s` : fmtDuration(spd.lastDurationMs);
  const peakPart = spd.peakTokensPerSec != null ? ` · 峰 ${spd.peakTokensPerSec}` : '';
  document.getElementById('kpi-ttft').textContent =
    `TTFT ${fmtDuration(spd.lastTtftMs)} · 总 ${fmtDuration(spd.lastDurationMs)}${peakPart}`;

  document.getElementById('kpi-total').textContent = fmtNum(tot.allTokens);
  document.getElementById('kpi-calls').textContent =
    `${tot.apiCalls} 次 · 思 ${fmtNum(tot.thinking)} / 答 ${fmtNum(tot.response)}`;

  document.getElementById('kpi-cost').textContent = fmtUsd(tot.costUsd);
  document.getElementById('kpi-cost-saved').textContent =
    tot.cacheSavedUsd != null ? `缓存节省 ${fmtUsd(tot.cacheSavedUsd)}` : '当前模型暂无定价';

  renderSparkline(spd.trend, spd.peakTokensPerSec);
  renderSubagents(snapshot.subagents);

  const pag = snapshot.turnsPagination || {
    showing: snapshot.recentTurns.length,
    total: snapshot.recentTurns.length,
    hasMore: false,
  };
  document.getElementById('turns-count').textContent = `显示 ${pag.showing} / ${pag.total} 条`;
  const listEl = document.getElementById('turns-list');
  listEl.innerHTML = '';

  for (const t of snapshot.recentTurns) {
    const row = document.createElement('div');
    row.className = t.cacheAnomaly ? 'turn-row is-anomaly' : 'turn-row';
    const compressTag = t.compressed ? ' · 🗜压缩' : '';
    const speedTxt = t.tokensPerSec != null ? `${t.tokensPerSec} tok/s` : '—';
    const costTxt = typeof t.costUsd === 'number' ? ` · ${fmtUsd(t.costUsd)}` : '';
    let deltaHtml = '';
    if (typeof t.deltaTokens === 'number' && t.deltaTokens !== 0) {
      const sign = t.deltaTokens > 0 ? '+' : '-';
      const cls = t.compressed ? 'delta-badge compress' : 'delta-badge';
      deltaHtml = `<span class="${cls}">(${sign}${fmtNum(Math.abs(t.deltaTokens))})</span>`;
    }
    const actionHtml = t.actionSummary
      ? `<div class="turn-action" title="${esc(t.actionSummary)}">${esc(t.actionSummary)}</div>`
      : '';
    const anomalyHtml = t.cacheAnomaly
      ? `<div class="anomaly-note">${esc(anomalyText(t.cacheAnomaly))}</div>`
      : '';

    row.innerHTML = `
      <div class="row-top">
        <span><strong>#${t.stepIndex}</strong> ${esc(t.modelLabel)}${compressTag}</span>
        <span class="mono">${fmtNum(t.contextTokens)} ctx${deltaHtml}${costTxt}</span>
      </div>
      ${actionHtml}
      <div class="row-sub mono">
        <span>新:${fmtNum(t.freshInput)}</span>
        <span>缓:${fmtNum(t.cacheRead)} (${(t.cacheHitRate * 100).toFixed(0)}%)</span>
        <span>出:${fmtNum(t.output)} (思:${fmtNum(t.thinking)})</span>
        <span>耗时:${fmtDuration(t.durationMs)} · TTFT:${fmtDuration(t.ttftMs)} · ${speedTxt}</span>
      </div>
      ${anomalyHtml}
    `;
    listEl.appendChild(row);
  }

  const pagerEl = document.getElementById('turns-pager');
  const moreBtn = document.getElementById('turns-more-btn');
  const resetBtn = document.getElementById('turns-reset-btn');
  const remaining = Math.max(0, pag.total - pag.showing);
  if (pag.hasMore || state.turnsLimit > 20) {
    pagerEl.classList.remove('hidden');
    moreBtn.classList.toggle('hidden', !pag.hasMore);
    if (pag.hasMore) {
      const nextStep = Math.min(20, remaining);
      moreBtn.textContent = `查看更多 (+${nextStep}，还剩 ${remaining} 条)`;
    }
    resetBtn.classList.toggle('hidden', state.turnsLimit <= 20);
  } else {
    pagerEl.classList.add('hidden');
  }
}

function renderQuotas(models) {
  const container = document.getElementById('quotas-list');
  container.innerHTML = '';
  if (!models || !models.length) {
    container.innerHTML = '<div class="empty-state">暂无模型配额数据</div>';
    return;
  }

  for (const m of models) {
    const row = document.createElement('div');
    row.className = 'quota-row';
    const hasQuota = typeof m.remainingFraction === 'number';
    const pct = hasQuota ? Number((m.remainingFraction * 100).toFixed(1)) : null;
    const fillClass = pct == null ? 'fill-subtle' : pct <= 20 ? 'danger' : pct <= 50 ? 'warn' : '';
    row.innerHTML = `
      <div class="row-top">
        <span><strong>${esc(m.label)}</strong></span>
        <span class="mono">${pct != null ? `${pct}%` : '不可用'}</span>
      </div>
      <div class="progress-track progress-thin" style="margin:5px 0">
        <div class="progress-fill ${fillClass}" style="width:${pct ?? 0}%"></div>
      </div>
      <div class="row-sub">
        <span>窗口 ${fmtNum(m.contextLimit)} (压缩 ${fmtNum(m.compressionLimit)})</span>
        <span>重置: ${fmtReset(m.resetTime)}</span>
      </div>
    `;
    container.appendChild(row);
  }
}

function renderHistoryRequests(hist) {
  const listEl = document.getElementById('requests-list');
  const modelFilter = document.getElementById('req-model-filter');
  const statusFilter = document.getElementById('req-status-filter');
  const anomalyOnly = document.getElementById('req-anomaly-only').checked;

  const allReqs = hist?.recentRequests || [];
  const prevModel = modelFilter.value;
  const modelNames = [...new Set(allReqs.map((r) => r.shortModel || r.model).filter(Boolean))];
  modelFilter.innerHTML = '<option value="">全部模型</option>';
  for (const name of modelNames) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    modelFilter.appendChild(opt);
  }
  if (prevModel && modelNames.includes(prevModel)) modelFilter.value = prevModel;

  const mVal = modelFilter.value;
  const sVal = statusFilter.value;
  const filtered = allReqs.filter((r) => {
    if (mVal && (r.shortModel || r.model) !== mVal) return false;
    if (sVal && r.status !== sVal) return false;
    if (anomalyOnly && !r.cacheAnomaly) return false;
    return true;
  });

  if (state.historySubtab === 'requests') {
    document.getElementById('hist-subtab-meta').textContent = `显示 ${filtered.length} / ${allReqs.length} 条`;
  }

  listEl.innerHTML = '';
  if (!filtered.length) {
    listEl.innerHTML = '<div class="empty-state">当前筛选条件下无请求记录</div>';
    return;
  }

  for (const r of filtered.slice(0, 120)) {
    const row = document.createElement('div');
    row.className = r.cacheAnomaly ? 'breakdown-row is-anomaly clickable' : 'breakdown-row clickable';
    row.title = '点击跳转到该会话';
    const hitPct = `${((r.cacheHitRate || 0) * 100).toFixed(0)}%`;
    const speedPart = r.tps != null ? `${r.tps} tok/s` : fmtDuration(r.durationMs);
    const projPart = r.projectName ? ` · ${r.projectName}` : '';
    const errPart = r.error ? `<div class="anomaly-note">${esc(r.error.slice(0, 140))}</div>` : '';
    const anomPart = r.cacheAnomaly ? `<div class="anomaly-note">${esc(anomalyText(r.cacheAnomaly))}</div>` : '';

    row.innerHTML = `
      <div class="row-top">
        <span><strong>${esc(r.shortModel || r.model)}</strong>${esc(projPart)}</span>
        <span class="mono">${fmtDateTime(r.timestampMs)} · ${fmtUsd(r.costUsd)}</span>
      </div>
      <div class="row-sub mono">
        <span>${esc(r.source || 'Desktop')}</span>
        <span>新:${fmtNum(r.inputTokens)}</span>
        <span>缓:${fmtNum(r.cacheReadTokens)} (${hitPct})</span>
        <span>出:${fmtNum(r.outputTokens)}</span>
        <span>${speedPart}</span>
      </div>
      ${anomPart}
      ${errPart}
    `;
    row.addEventListener('click', () => jumpToConversation(r.conversationId));
    listEl.appendChild(row);
  }
}

function renderHistory(hist) {
  state.lastHistoryData = hist;
  const tot = hist.totals;

  document.getElementById('hist-total').textContent = fmtNum(tot.allTokens);
  document.getElementById('hist-convs').textContent =
    `${tot.requests} 次请求 · ${tot.conversationsWithTokens} / ${tot.conversationsTotal} 会话`;

  document.getElementById('hist-cost').textContent = fmtUsd(tot.costUsd);
  document.getElementById('hist-cost-saved').textContent =
    tot.cacheSavedUsd != null ? `缓存节省 ${fmtUsd(tot.cacheSavedUsd)}` : '暂无已定价调用';

  document.getElementById('hist-cache').textContent = `${(tot.cacheHitRate * 100).toFixed(1)}%`;
  const dStats = hist.bySource?.Desktop;
  const cStats = hist.bySource?.CLI;
  document.getElementById('hist-sources').textContent =
    `Desktop ${fmtNum(dStats?.totalTokens || 0)} · CLI ${fmtNum(cStats?.totalTokens || 0)}`;

  document.getElementById('hist-anomalies').textContent = String(tot.anomalies || 0);
  document.getElementById('hist-errors').textContent = `${tot.errors || 0} 次错误`;

  const weeks = hist.heatmap?.weeks || state.heatmapWeeks;
  document.getElementById('heatmap-title').textContent = `近 ${weeks} 周 Token 活跃热力图`;
  const grid = document.getElementById('heatmap-grid');
  const scrollBox = document.getElementById('heatmap-scroll');
  const tip = document.getElementById('heatmap-tip');
  grid.className = weeks === 12 ? 'heatmap-grid weeks-12' : 'heatmap-grid';
  grid.innerHTML = '';
  const max = hist.heatmap?.maxTokens || 0;

  for (const day of hist.heatmap?.days || []) {
    const cell = document.createElement('div');
    cell.className = day.anomalies > 0 ? 'heat-cell has-anomaly' : 'heat-cell';
    let level = 0;
    if (day.totalTokens > 0 && max > 0) {
      const ratio = day.totalTokens / max;
      level = ratio > 0.75 ? 4 : ratio > 0.45 ? 3 : ratio > 0.18 ? 2 : 1;
    }
    cell.dataset.level = String(level);
    const anomSuffix = day.anomalies > 0 ? ` · ⚠${day.anomalies}` : '';
    cell.title = `${day.date}: ${fmtNum(day.totalTokens)} tokens (${day.turns} 次 · ${fmtUsd(day.costUsd)}${anomSuffix})`;
    cell.addEventListener('mouseenter', () => {
      tip.textContent = `${day.date} · 总 ${fmtNum(day.totalTokens)}（新 ${fmtNum(day.freshInput)} / 缓 ${fmtNum(day.cacheRead)} / 出 ${fmtNum(day.output)} · ${day.turns} 次 · ${fmtUsd(day.costUsd)}${anomSuffix}）`;
    });
    grid.appendChild(cell);
  }
  if (weeks === 53) {
    scrollBox.scrollLeft = scrollBox.scrollWidth;
  }

  const bd = document.getElementById('history-breakdown');
  bd.innerHTML = '';
  const totalCostSum = (hist.byModel || []).reduce((sum, m) => sum + (Number.isFinite(m.costUsd) ? m.costUsd : 0), 0);
  if (!(hist.byModel || []).length) {
    bd.innerHTML = '<div class="empty-state">所选时间范围内无模型用量记录</div>';
  } else {
    for (const m of hist.byModel.slice(0, 20)) {
      const row = document.createElement('div');
      row.className = 'breakdown-row';
      const hit = `${((m.cacheHitRate || 0) * 100).toFixed(1)}%`;
      const share = totalCostSum > 0 && Number.isFinite(m.costUsd)
        ? ` (${((m.costUsd / totalCostSum) * 100).toFixed(0)}%)`
        : '';
      const spdPart = m.avgTps != null
        ? `均${m.avgTps}${m.peakTps != null ? `/峰${m.peakTps}` : ''} tok/s`
        : '—';
      const errPart = m.errors > 0 ? ` · 错${m.errors}` : '';
      const anomPart = m.anomalies > 0 ? ` · ⚠${m.anomalies}` : '';
      row.innerHTML = `
        <div class="row-top">
          <span><strong>${esc(m.model)}</strong></span>
          <span class="mono">${fmtNum(m.totalTokens)} · ${fmtUsd(m.costUsd)}${share}</span>
        </div>
        <div class="row-sub mono">
          <span>${m.requests} 次${errPart}${anomPart}</span>
          <span>新:${fmtNum(m.freshInput)}</span>
          <span>缓:${fmtNum(m.cacheRead)} (${hit})</span>
          <span>${spdPart}</span>
        </div>
      `;
      bd.appendChild(row);
    }
  }

  const projEl = document.getElementById('projects-breakdown');
  projEl.innerHTML = '';
  if (!(hist.byProject || []).length) {
    projEl.innerHTML = '<div class="empty-state">所选时间范围内无项目记录</div>';
  } else {
    for (const p of hist.byProject.slice(0, 20)) {
      const row = document.createElement('div');
      row.className = 'breakdown-row';
      const hit = p.cacheHitPercent != null ? `${p.cacheHitPercent}%` : '—';
      row.innerHTML = `
        <div class="row-top">
          <span title="${esc(p.path || '')}"><strong>${esc(p.displayName)}</strong></span>
          <span class="mono">${fmtNum(p.tokens)} · ${fmtUsd(p.costUsd)}</span>
        </div>
        <div class="row-sub mono">
          <span>${p.conversations} 会话 · ${p.activeDays} 活跃天</span>
          <span>${p.requests} 请求</span>
          <span>缓 ${hit}</span>
        </div>
      `;
      projEl.appendChild(row);
    }
  }

  if (state.historySubtab === 'models') {
    document.getElementById('hist-subtab-meta').textContent = `${(hist.byModel || []).length} 个模型`;
  } else if (state.historySubtab === 'projects') {
    document.getElementById('hist-subtab-meta').textContent = `${(hist.byProject || []).length} 个项目`;
  }

  renderHistoryRequests(hist);
}

function buildHighlightedSnippetHtml(snippet = '', matchIndex = -1, matchLength = 0) {
  if (!snippet || matchIndex < 0 || matchLength <= 0 || matchIndex + matchLength > snippet.length) {
    return esc(snippet);
  }
  const before = snippet.slice(0, matchIndex);
  const match = snippet.slice(matchIndex, matchIndex + matchLength);
  const after = snippet.slice(matchIndex + matchLength);
  return `${esc(before)}<mark>${esc(match)}</mark>${esc(after)}`;
}

async function runSearch() {
  const input = document.getElementById('search-input');
  const meta = document.getElementById('search-meta');
  const container = document.getElementById('search-results');
  const q = input.value.trim();

  if (q.length < 2) {
    meta.textContent = '';
    container.innerHTML = '<div class="empty-state">请输入至少 2 个字符进行检索</div>';
    return;
  }

  meta.textContent = '检索中...';
  try {
    const params = new URLSearchParams({ q, scope: state.searchScope, limit: '40' });
    const data = await apiFetch(`/api/search?${params.toString()}`);
    meta.textContent = `${data.results.length} 条匹配 · 扫描 ${data.scannedConversations} 个会话${data.truncated ? ' (已截断)' : ''}`;
    container.innerHTML = '';

    if (!data.results.length) {
      container.innerHTML = '<div class="empty-state">未找到匹配内容</div>';
      return;
    }

    const kindLabel = {
      prompt: '提问',
      response: '回复',
      code: '代码块',
      command: '命令',
      output: '输出',
    };

    for (const item of data.results) {
      const row = document.createElement('div');
      row.className = 'breakdown-row';
      const snippetHtml = buildHighlightedSnippetHtml(item.snippet, item.matchIndex, item.matchLength);
      const copyVal = item.copyText || item.snippet || '';
      row.innerHTML = `
        <div class="row-top">
          <span><strong>${esc(item.title || item.fallbackTitle)}</strong></span>
          <span class="mono">${fmtDateTime(item.timestampMs)}</span>
        </div>
        <div class="row-sub">
          <span class="badge">${esc(item.source || 'Desktop')}</span>
          <span class="badge">${esc(kindLabel[item.kind] || item.kind)}</span>
          <span class="mono">第 ${item.turnNumber} 轮</span>
        </div>
        <div class="search-snippet">${snippetHtml}</div>
        <div class="search-actions">
          <button class="icon-btn js-copy-btn" type="button">复制片段</button>
          <button class="icon-btn js-open-conv" type="button">查看会话</button>
        </div>
      `;
      row.querySelector('.js-copy-btn').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        try {
          await navigator.clipboard.writeText(copyVal);
          btn.textContent = '已复制';
        } catch {
          btn.textContent = '复制失败';
        }
        setTimeout(() => { btn.textContent = '复制片段'; }, 1500);
      });
      row.querySelector('.js-open-conv').addEventListener('click', () => {
        jumpToConversation(item.conversationId);
      });
      container.appendChild(row);
    }
  } catch (err) {
    meta.textContent = '';
    container.innerHTML = `<div class="error-banner">检索失败: ${esc(err.message)}</div>`;
  }
}

async function loadOverview() {
  const errEl = document.getElementById('error-banner');
  const dotEl = document.getElementById('live-dot');
  try {
    const params = new URLSearchParams();
    if (state.followActive) {
      params.set('follow', '1');
    } else if (state.selectedConvId) {
      params.set('conversationId', state.selectedConvId);
    }
    params.set('turnsLimit', String(state.turnsLimit));
    params.set('pricingMode', state.pricingMode);

    const data = await apiFetch(`/api/overview?${params.toString()}`);
    errEl.classList.add('hidden');
    dotEl.classList.remove('error');

    state.activeSnapshotConvId = data.snapshot?.conversationId || '';

    const planBadge = document.getElementById('plan-badge');
    if (data.planName) {
      planBadge.textContent = data.planName;
      planBadge.classList.remove('hidden');
    }

    renderConversations(data.conversations || [], data.snapshot?.conversationId, data.hostConversationId);
    renderCompactBar(data.snapshot);
    renderContext(data.snapshot);
    renderQuotas(data.models);
  } catch (err) {
    dotEl.classList.add('error');
    errEl.textContent = `数据加载失败: ${err.message}`;
    errEl.classList.remove('hidden');
  }
}

async function loadHistory(force = false) {
  try {
    const params = new URLSearchParams({
      range: state.historyRange,
      heatmapWeeks: String(state.heatmapWeeks),
      pricingMode: state.pricingMode,
    });
    if (force) params.set('force', '1');
    const data = await apiFetch(`/api/history?${params.toString()}`);
    state.historyLoaded = true;
    renderHistory(data);
  } catch (err) {
    const errEl = document.getElementById('error-banner');
    errEl.textContent = `历史扫描失败: ${err.message}`;
    errEl.classList.remove('hidden');
  }
}

function syncToolbarState() {
  document.getElementById('hist-range-select').value = state.historyRange;
  document.getElementById('price-mode-promo').classList.toggle('active', state.pricingMode === 'promo');
  document.getElementById('price-mode-standard').classList.toggle('active', state.pricingMode === 'standard');
  document.getElementById('heatmap-12w-btn').classList.toggle('active', state.heatmapWeeks === 12);
  document.getElementById('heatmap-53w-btn').classList.toggle('active', state.heatmapWeeks === 53);
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

document.getElementById('conv-select').addEventListener('change', (e) => {
  if (e.target.value === '__auto__') {
    state.followActive = true;
    state.selectedConvId = '';
  } else {
    state.followActive = false;
    state.selectedConvId = e.target.value;
  }
  state.turnsLimit = 20;
  document.getElementById('snapshot-export-status').classList.add('hidden');
  loadOverview();
});

document.getElementById('collapse-btn').addEventListener('click', () => {
  state.collapsed = !state.collapsed;
  localStorage.setItem('cd_collapsed', String(state.collapsed));
  applyCollapseState();
});

document.getElementById('turns-more-btn').addEventListener('click', () => {
  state.turnsLimit = Math.min(200, state.turnsLimit + 20);
  loadOverview();
});

document.getElementById('turns-reset-btn').addEventListener('click', () => {
  state.turnsLimit = 20;
  loadOverview();
});

document.getElementById('refresh-btn').addEventListener('click', () => {
  const link = document.querySelector('link[rel="stylesheet"]');
  if (link) link.href = `/styles.css?v=${Date.now()}`;
  loadOverview();
  if (state.activeTab === 'history') loadHistory(true);
});

document.getElementById('snapshot-export-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('snapshot-export-status');
  const turnNum = Number(document.getElementById('snapshot-turn-select').value);
  const targetId = state.activeSnapshotConvId || state.selectedConvId || window.sidecar?.conversationId || '';
  if (!targetId) return;

  statusEl.className = 'snapshot-status';
  statusEl.textContent = '正在导出快照...';
  statusEl.classList.remove('hidden');

  try {
    const res = await apiFetch('/api/export-snapshot', {
      method: 'POST',
      body: JSON.stringify({ conversationId: targetId, turnNumber: turnNum || null }),
    });
    statusEl.innerHTML = `已导出第 ${res.turnNumber}/${res.totalTurns} 轮快照 (${res.stepCount} 步): <span class="mono">${esc(res.snapshotPath)}</span>`;
  } catch (err) {
    statusEl.className = 'snapshot-status is-error';
    statusEl.textContent = `导出失败: ${err.message}`;
  }
});

document.getElementById('hist-range-select').addEventListener('change', (e) => {
  state.historyRange = e.target.value;
  localStorage.setItem('cd_history_range', state.historyRange);
  loadHistory(false);
});

document.querySelectorAll('[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.pricingMode = btn.dataset.mode === 'standard' ? 'standard' : 'promo';
    localStorage.setItem('cd_pricing_mode', state.pricingMode);
    syncToolbarState();
    loadOverview();
    if (state.historyLoaded) loadHistory(false);
  });
});

document.querySelectorAll('[data-weeks]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.heatmapWeeks = Number(btn.dataset.weeks) === 12 ? 12 : 53;
    localStorage.setItem('cd_heatmap_weeks', String(state.heatmapWeeks));
    syncToolbarState();
    loadHistory(false);
  });
});

document.querySelectorAll('[data-hist-subtab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.histSubtab;
    state.historySubtab = target;
    document.querySelectorAll('[data-hist-subtab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.histSubtab === target);
    });
    document.querySelectorAll('.hist-subpanel').forEach((p) => {
      p.classList.toggle('active', p.id === `hist-sub-${target}`);
    });
    if (state.lastHistoryData) renderHistory(state.lastHistoryData);
  });
});

document.getElementById('hist-anomaly-card').addEventListener('click', () => {
  document.getElementById('req-anomaly-only').checked = true;
  const reqBtn = document.querySelector('[data-hist-subtab="requests"]');
  reqBtn?.click();
});

document.getElementById('req-model-filter').addEventListener('change', () => {
  if (state.lastHistoryData) renderHistoryRequests(state.lastHistoryData);
});
document.getElementById('req-status-filter').addEventListener('change', () => {
  if (state.lastHistoryData) renderHistoryRequests(state.lastHistoryData);
});
document.getElementById('req-anomaly-only').addEventListener('change', () => {
  if (state.lastHistoryData) renderHistoryRequests(state.lastHistoryData);
});

document.getElementById('hist-refresh-btn').addEventListener('click', () => loadHistory(true));

document.querySelectorAll('[data-search-scope]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.searchScope = btn.dataset.searchScope || 'all';
    document.querySelectorAll('[data-search-scope]').forEach((b) => {
      b.classList.toggle('active', b.dataset.searchScope === state.searchScope);
    });
    if (document.getElementById('search-input').value.trim().length >= 2) {
      runSearch();
    }
  });
});

document.getElementById('search-btn').addEventListener('click', runSearch);
document.getElementById('search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runSearch();
});

applyCollapseState();
syncToolbarState();
loadOverview();
state.timer = setInterval(loadOverview, 5000);
setInterval(updateCacheWindowBadge, 1000);
