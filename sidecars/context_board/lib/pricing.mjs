// Pure offline USD reference pricing (USD per 1M tokens, output includes thinking).

const OFFLINE_RATES = [
  { model: 'gemini-4-carbon', input: 2, cache: 0.1, output: 10, until: '2026-12-01', next: { input: 4, cache: 0.2, output: 20 } },
  { model: 'gemini-4-argon', input: 2, cache: 0.1, output: 10, until: '2026-12-01', next: { input: 4, cache: 0.2, output: 20 } },
  { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
  { model: 'gemini-4-hydrogen', input: 1.5, cache: 0.075, output: 7.5 },
  { model: 'claude-opus-5-5', input: 4, cache: 0.2, output: 20, cacheWrite: 5 },
  { model: 'claude-sonnet-5-5', input: 2, cache: 0.1, output: 10, cacheWrite: 2.5 },
];

const GENERIC_GEMINI_TIERS = new Set(['flash', 'pro', 'ultra', 'nano', 'lite', 'mini', 'exp', 'thinking']);

export function modelKey(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
}

export function modelIdentity(label = '') {
  const raw = String(label || '').trim();
  const effort = raw.match(/\((low|medium|high|xhigh|extra\s+high|max|minimal|thinking)\)|[-_\s](low|medium|high|xhigh|extra\s+high|max|minimal)$/i);
  const depth = (effort?.[1] || effort?.[2] || '').toLowerCase().replace(/^extra\s+high$/, 'xhigh');
  const orch = raw.match(/^orchestrator(?:\s*\(([^)]+)\)|\s+(.+))?$/i);
  if (orch) {
    const tail = (orch[1] || orch[2] || '')
      .replace(/\([^)]*\)/g, '')
      .replace(/\s+(low|medium|high|xhigh|extra\s+high|max|minimal|thinking)$/i, '')
      .trim()
      .toLowerCase();
    if (/claude/i.test(tail)) {
      const norm = tail.replace(/\s+/g, '-').replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
      return { id: `orchestrator-${norm}`, effort: depth };
    }
    const g4 = tail.match(/(?:gemini[\s-]*4[\s-]*)?(neon|carbon|argon|hydrogen)$/);
    const variant = g4 ? g4[1] : tail.replace(/\s+/g, '-');
    const id = !variant || variant === 'carbon' ? 'gemini-pro-orchestrator' : `gemini-pro-orchestrator-${variant}`;
    return { id, effort: depth };
  }
  let id = raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-(low|medium|high|xhigh|extra-high|max|minimal)$/, '');
  id = id.replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
  return { id, effort: depth };
}

export function shortModelName(name = '') {
  const clean = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  if (!clean) return 'Unknown';
  if (/orchestrator/i.test(clean)) {
    return clean.replace(/^gemini[-\s]*pro[-\s]*/i, '').trim() || 'Orchestrator';
  }
  const g4 = clean.match(/^gemini[\s-]+4[\s-]+([a-z0-9]+)/i);
  if (g4) return g4[1].charAt(0).toUpperCase() + g4[1].slice(1).toLowerCase();
  const gVer = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+([a-z0-9]+)/i);
  if (gVer) {
    const tier = gVer[2].toLowerCase();
    const cap = tier.charAt(0).toUpperCase() + tier.slice(1);
    return GENERIC_GEMINI_TIERS.has(tier) ? `${gVer[1]} ${cap}` : cap;
  }
  const claude = clean.match(/claude[\s-]+(opus|sonnet|haiku)(?:[\s-]+([\d.]+))?/i);
  if (claude) {
    const family = claude[1].charAt(0).toUpperCase() + claude[1].slice(1).toLowerCase();
    return claude[2] ? `Claude ${family} ${claude[2]}` : `Claude ${family}`;
  }
  return clean.replace(/-(?:high|xhigh|medium|low|trial|n)$/i, '');
}

function pricingKey(request) {
  const raw = String(request?.model || '').trim();
  if (/orchestrator/i.test(raw)) {
    if (request?.role === 'execution' && /^orchestrator\b/i.test(raw)) return 'gemini-4-hydrogen';
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash`;
    if (/hydrogen/i.test(raw)) return 'gemini-4-hydrogen';
    if (/neon/i.test(raw)) return 'gemini-4-neon';
    if (/argon/i.test(raw)) return 'gemini-4-argon';
    if (/carbon/i.test(raw)) return 'gemini-4-carbon';
    if (request?.role === 'execution') return 'gemini-4-hydrogen';
    return 'gemini-4-carbon';
  }
  return modelKey(raw);
}

export function resolveRate(rate, { pricingMode = 'promo', date } = {}) {
  if (!rate) return null;
  const day = date || new Date().toISOString().slice(0, 10);
  const hasScheduled = Boolean(rate.until && rate.next);
  const standard = hasScheduled ? { ...rate, ...rate.next } : rate;
  const active = pricingMode === 'standard'
    ? standard
    : (hasScheduled && day >= rate.until ? { ...rate, ...rate.next } : rate);
  return { active, standard, until: rate.until || null };
}

export function estimateCost(request, { pricingMode = 'promo' } = {}) {
  const key = pricingKey(request);
  const rate = OFFLINE_RATES.find((r) => key === r.model || key.startsWith(`${r.model}-`));
  if (!rate) return { costUsd: null, cacheSavedUsd: null, priced: false };

  const tsMs = Number(request?.timestampMs);
  const date = Number.isFinite(tsMs) && tsMs > 0
    ? new Date(tsMs).toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const mode = pricingMode === 'standard' ? 'standard' : 'promo';
  const resolved = resolveRate(rate, { pricingMode: mode, date });
  const active = resolved?.active;
  if (!active) return { costUsd: null, cacheSavedUsd: null, priced: false };

  const inputTokens = Math.max(0, Number(request?.inputTokens) || 0);
  const cacheReadTokens = Math.max(0, Number(request?.cacheReadTokens) || 0);
  const cacheCreationTokens = Math.max(0, Number(request?.cacheCreationTokens) || 0);
  const outputTokens = Math.max(0, Number(request?.outputTokens) || 0);

  const cacheWriteRate = active.cacheWrite ?? active.input;
  const cacheWriteCost = cacheCreationTokens * cacheWriteRate;
  const costUsd = (
    inputTokens * active.input
    + cacheReadTokens * active.cache
    + cacheWriteCost
    + outputTokens * active.output
  ) / 1e6;
  const cacheSavedUsd = cacheReadTokens * Math.max(0, active.input - active.cache) / 1e6;

  return { costUsd, cacheSavedUsd, priced: true };
}
