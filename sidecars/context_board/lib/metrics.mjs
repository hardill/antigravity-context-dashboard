// Pure analytical helpers: speed, cache anomalies, cache observation window, context breakdown, projects, subagents.
import { modelIdentity } from './pricing.mjs';

export function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    durationMs > 0
    && streamingMs != null
    && streamingMs < 1500
    && (streamingMs / durationMs) < 0.06
    && outputTokens >= 500,
  );
}

export function resolveRequestSpeed({ outputTokens, ttftMs, streamingMs, durationMs } = {}) {
  const outTok = Number.isFinite(outputTokens) ? outputTokens : 0;
  const resolvedDurationMs = durationMs != null
    ? durationMs
    : (ttftMs != null && streamingMs != null ? ttftMs + streamingMs : null);
  const bufferedTail = isBufferedTailFlush(outTok, streamingMs, resolvedDurationMs);
  const isStreamed = Boolean(
    streamingMs != null
    && streamingMs >= 500
    && outTok >= 20
    && !bufferedTail,
  );
  const tpsDurationMs = isStreamed ? streamingMs : resolvedDurationMs;
  const tps = tpsDurationMs != null && tpsDurationMs > 0
    ? Number((outTok * 1000 / tpsDurationMs).toFixed(1))
    : null;
  const wholeTps = resolvedDurationMs != null && resolvedDurationMs > 0
    ? Number((outTok * 1000 / resolvedDurationMs).toFixed(1))
    : null;
  const tpsMode = tps == null ? null : (isStreamed ? 'stream' : 'whole');
  return { durationMs: resolvedDurationMs, tpsDurationMs, tps, wholeTps, tpsMode, isStreamed };
}

function isAuxiliaryRequest(r) {
  return Boolean(r && (
    r.kind === 'compaction'
    || r.role === 'compaction'
    || r.kind === 'checkpoint'
    || r.role === 'checkpoint'
  ));
}

export function robustPeakTps(
  rows,
  { minStreamMs = 3000, minOutputTokens = 100, iqrFactor = 1.5, minSamplesForFence = 5 } = {},
) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const valid = [];
  for (const r of rows) {
    if (!r || isAuxiliaryRequest(r)) continue;
    const outTok = Number(r.outputTokens);
    if (!(outTok > 0)) continue;
    const fullDur = Number.isFinite(r.durationMs) && r.durationMs > 0
      ? r.durationMs
      : (r.ttftMs != null && r.streamingMs != null && (r.ttftMs + r.streamingMs) > 0 ? r.ttftMs + r.streamingMs : null);
    const bufferedTail = (r.tpsMode === 'stream' || (r.tpsMode == null && r.tpsDurationMs != null && r.streamingMs != null && r.tpsDurationMs === r.streamingMs))
      && isBufferedTailFlush(outTok, r.streamingMs, fullDur);
    const tpsMode = bufferedTail ? 'whole' : r.tpsMode;
    const speedDur = bufferedTail ? fullDur : (r.tpsDurationMs > 0 ? r.tpsDurationMs : fullDur);
    if (!(speedDur > 0)) continue;
    const wholeTps = Number.isFinite(r.wholeTps) && r.wholeTps > 0
      ? r.wholeTps
      : (fullDur > 0 ? Number((outTok * 1000 / fullDur).toFixed(1)) : null);
    const tps = bufferedTail
      ? wholeTps
      : (Number.isFinite(r.tps) ? r.tps : outTok * 1000 / speedDur);
    if (!(tps > 0) || !Number.isFinite(tps)) continue;
    valid.push({ outputTokens: outTok, streamingMs: r.streamingMs, tpsMode, tps, wholeTps });
  }
  if (!valid.length) return null;
  const sustained = valid.filter((r) =>
    r.streamingMs != null
    && r.streamingMs >= minStreamMs
    && r.outputTokens >= minOutputTokens
    && r.tpsMode !== 'whole',
  );
  const pool = sustained.length ? sustained : valid;
  const maxOf = (list) => {
    let peak = -Infinity;
    for (const item of list) if (item.tps > peak) peak = item.tps;
    return Number.isFinite(peak) ? peak : null;
  };
  if (pool.length < minSamplesForFence) return maxOf(pool);
  const sorted = pool.map((r) => r.tps).sort((a, b) => a - b);
  const quantile = (p) => {
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const q1 = quantile(0.25);
  const q3 = quantile(0.75);
  const fence = Math.max(q3 + iqrFactor * (q3 - q1), q3 * 1.25);
  const accepted = pool.filter((r) => r.tps <= fence || (r.wholeTps != null && r.wholeTps >= r.tps * 0.5));
  return accepted.length ? maxOf(accepted) : sorted.at(-1);
}

export function annotateCacheAnomalies(
  requests = [],
  {
    maxGapMs = 180_000,
    minPrevCache = 4_000,
    minPrevHit = 50,
    minCurInput = 4_000,
    minMissedInput = 16_000,
    minKeepRatio = 0.6,
  } = {},
) {
  const anomalies = new Map();
  if (!Array.isArray(requests) || !requests.length) return anomalies;

  const ordered = requests
    .filter((r) => r && r.conversationId && Number.isFinite(r.timestampMs) && r.status !== 'error')
    .slice()
    .sort((a, b) => a.timestampMs - b.timestampMs || String(a.id || '').localeCompare(String(b.id || '')));

  const cachedModels = new Set();
  for (const r of ordered) {
    if ((r.cacheReadTokens || 0) > 0) cachedModels.add(modelIdentity(r.model).id);
  }

  const lastByKey = new Map();
  for (const r of ordered) {
    const devicePrefix = `${r.deviceId || 'local'}::`;
    if (r.kind === 'compaction' || r.role === 'compaction' || r.compressed === true) {
      const convPrefix = `${devicePrefix}${r.conversationId}::`;
      for (const k of [...lastByKey.keys()]) {
        if (k.startsWith(convPrefix)) lastByKey.delete(k);
      }
      continue;
    }
    if (r.kind === 'checkpoint' || r.role === 'checkpoint') continue;

    const modelId = modelIdentity(r.model).id;
    const key = `${devicePrefix}${r.conversationId}::${modelId}`;
    const curIn = r.inputTokens || 0;
    const curCache = r.cacheReadTokens || 0;
    const curTotalIn = curIn + curCache;
    const curHit = curTotalIn > 0 ? Number(((curCache / curTotalIn) * 100).toFixed(1)) : null;
    const prev = lastByKey.get(key);
    let anomalous = false;

    if (prev && curHit != null && curTotalIn >= minCurInput && curTotalIn >= prev.totalIn * minKeepRatio) {
      const gapMs = r.timestampMs - prev.timestampMs;
      if (gapMs >= 0 && gapMs <= maxGapMs) {
        if (prev.cache >= minPrevCache && prev.hit >= minPrevHit) {
          if (curCache === 0) {
            anomalies.set(r.id, {
              kind: 'cleared',
              gapMs,
              prevHit: prev.hit,
              curHit: 0,
              prevCache: prev.cache,
              curCache: 0,
              prevTotalIn: prev.totalIn,
            });
            anomalous = true;
          } else if (prev.hit - curHit >= 40 && curHit < 20 && curCache < prev.cache * 0.5) {
            anomalies.set(r.id, {
              kind: 'dropped',
              gapMs,
              prevHit: prev.hit,
              curHit,
              prevCache: prev.cache,
              curCache,
              prevTotalIn: prev.totalIn,
            });
            anomalous = true;
          }
        } else if (curCache === 0 && cachedModels.has(modelId) && (prev.anomalous || prev.totalIn >= minMissedInput)) {
          anomalies.set(r.id, {
            kind: 'missed',
            gapMs,
            prevHit: prev.hit,
            curHit: 0,
            prevCache: prev.cache,
            curCache: 0,
            prevTotalIn: prev.totalIn,
          });
          anomalous = true;
        }
      }
    }

    if (curTotalIn >= 2000 && curHit != null) {
      lastByKey.set(key, { timestampMs: r.timestampMs, cache: curCache, hit: curHit, totalIn: curTotalIn, anomalous });
    }
  }

  return anomalies;
}

export function cacheObservation(requests = [], now = Date.now()) {
  const latest = (Array.isArray(requests) ? requests : [])
    .filter((r) => r && Number.isFinite(r.timestampMs) && r.timestampMs > 0 && (r.inputTokens + r.cacheReadTokens) > 0 && !r.error && r.status !== 'error')
    .reduce((last, r) => (!last || r.timestampMs > last.timestampMs ? r : last), null);
  if (!latest) return null;
  const ageMs = now - latest.timestampMs;
  if (ageMs < 0) return null;
  const total = latest.inputTokens + latest.cacheReadTokens;
  const windowMs = /gemini|claude|orchestrator|argon|carbon|neon|hydrogen/i.test(latest.model || '') ? 300_000 : null;
  return {
    model: latest.model,
    lastRequestAtMs: latest.timestampMs,
    ageMs,
    hitPercent: Math.round((latest.cacheReadTokens / total) * 1000) / 10,
    assumedWindowMs: windowMs,
    remainingMs: windowMs == null ? null : Math.max(0, windowMs - ageMs),
    estimated: true,
  };
}

export function contextSnapshot(generation, fallbackTokens = 0, latestCheckpoint = null) {
  const metadata = generation?.context;
  const reportedMaxTokens = metadata?.maxTokens > 0 ? metadata.maxTokens : null;
  const actual = generation?.providerInputTokens;
  const hasActual = Number.isFinite(actual) && actual > 0;
  const estimatedUsedTokens = metadata?.usedTokens ?? null;
  const baseUsedTokens = hasActual ? actual : Math.max(0, estimatedUsedTokens ?? fallbackTokens);

  const rawGroups = (metadata?.categories || [])
    .flatMap((group) => {
      const skills = group.label === 'System Prompt' && group.children?.find((child) => child.label === 'skills');
      return skills
        ? [
            { ...group, tokens: Math.max(0, group.tokens - skills.tokens) },
            { key: 'skills', label: 'Skills', tokens: skills.tokens, tone: 'active' },
          ]
        : [group];
    })
    .filter((group) => Number.isFinite(group.tokens) && group.tokens > 0);

  const genMaxStep = Array.isArray(generation?.stepIndices) && generation.stepIndices.length
    ? Math.max(...generation.stepIndices)
    : -1;
  const isPostCompact = Boolean(
    latestCheckpoint
    && Number.isFinite(latestCheckpoint.stepIndex)
    && latestCheckpoint.stepIndex > genMaxStep
    && genMaxStep >= 0
    && baseUsedTokens > 0,
  );

  let usedTokens = baseUsedTokens;
  let groups = rawGroups;
  let compactedPending = false;
  let preCompactUsedTokens = null;
  let preCompactPercent = null;

  if (isPostCompact) {
    const summaryEst = Number(latestCheckpoint.summaryTokens) > 0
      ? Number(latestCheckpoint.summaryTokens)
      : Math.min(Math.round(baseUsedTokens * 0.12), 12000);
    const nonMessages = rawGroups.filter((g) => !/^(?:chat\s+)?messages$/i.test(String(g.label || '')));
    const fixedTokens = nonMessages.length
      ? nonMessages.reduce((sum, g) => sum + Math.max(0, g.tokens), 0)
      : Math.min(Math.round(baseUsedTokens * 0.12), 18000);
    const estTotal = fixedTokens + summaryEst;
    if (estTotal < baseUsedTokens) {
      compactedPending = true;
      preCompactUsedTokens = baseUsedTokens;
      const baseMax = reportedMaxTokens != null && baseUsedTokens <= reportedMaxTokens ? reportedMaxTokens : null;
      preCompactPercent = baseMax ? Number(((baseUsedTokens / baseMax) * 100).toFixed(1)) : null;
      usedTokens = estTotal;
      groups = nonMessages.length
        ? [...nonMessages, { key: 'messages-compacted', label: 'Chat Messages', tokens: summaryEst, tone: 'active' }]
        : [];
    }
  }

  const maxTokens = reportedMaxTokens != null && usedTokens <= reportedMaxTokens ? reportedMaxTokens : null;
  const percent = (tokens) => (maxTokens ? Number(((tokens / maxTokens) * 100).toFixed(1)) : null);
  const total = groups.reduce((sum, group) => sum + Math.max(0, group.tokens), 0);
  const apportioned = groups.map((group) => (total ? (usedTokens * Math.max(0, group.tokens)) / total : 0));
  const counts = apportioned.map(Math.floor);
  const order = apportioned
    .map((value, index) => ({ index, remainder: value - counts[index] }))
    .sort((a, b) => b.remainder - a.remainder);

  if (total) {
    for (let i = 0, remaining = usedTokens - counts.reduce((a, b) => a + b, 0); i < remaining; i++) {
      counts[order[i % order.length].index]++;
    }
  }

  const categories = groups.map((group, index) => ({
    ...group,
    reportedTokens: group.tokens,
    tokens: total ? counts[index] : group.tokens,
    estimated: true,
    percent: percent(total ? counts[index] : group.tokens),
  }));

  if (!categories.length && usedTokens > 0) {
    categories.push({
      key: 'input',
      label: '输入上下文',
      tokens: usedTokens,
      estimated: !hasActual || compactedPending,
      percent: percent(usedTokens),
      tone: 'active',
    });
  }

  const freeTokens = maxTokens == null ? null : maxTokens - usedTokens;
  if (freeTokens != null) {
    categories.push({
      key: 'free',
      label: '剩余空间',
      tokens: freeTokens,
      percent: percent(freeTokens),
      tone: 'free',
    });
  }

  return {
    usedTokens,
    maxTokens,
    reportedMaxTokens,
    estimatedUsedTokens,
    usedPercent: percent(usedTokens),
    freePercent: freeTokens == null ? null : percent(freeTokens),
    categories,
    compactedPending,
    preCompactUsedTokens,
    preCompactPercent,
    source: compactedPending
      ? 'post-compact-estimate'
      : hasActual
        ? 'provider-usage'
        : metadata
          ? 'client-estimate'
          : 'transcript',
  };
}

export function projectIdentity(request = {}) {
  const rawPath = String(request?.projectPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const rawName = String(request?.projectName || '').trim();
  if (!rawPath && !rawName) {
    return { id: '__unassigned__', name: '未归属项目', path: '', unassigned: true };
  }
  const segments = rawPath ? rawPath.split('/').filter(Boolean) : [];
  const name = rawName || segments.at(-1) || rawPath;
  const id = rawPath ? (process.platform === 'win32' ? rawPath.toLowerCase() : rawPath) : `name:${name.toLowerCase()}`;
  return { id, name, path: rawPath, unassigned: false };
}

export function summarizeProjects(requests = []) {
  const byProject = new Map();
  for (const r of Array.isArray(requests) ? requests : []) {
    if (!r) continue;
    const ident = projectIdentity(r);
    let entry = byProject.get(ident.id);
    if (!entry) {
      entry = {
        id: ident.id,
        name: ident.name,
        displayName: ident.name,
        path: ident.path,
        unassigned: ident.unassigned,
        requests: 0,
        _convIds: new Set(),
        _activeDays: new Set(),
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        priced: 0,
        lastActiveMs: null,
      };
      byProject.set(ident.id, entry);
    }
    const inTok = r.inputTokens || 0;
    const cacheTok = r.cacheReadTokens || 0;
    const outTok = r.outputTokens || 0;
    entry.requests += 1;
    entry.inputTokens += inTok;
    entry.cacheReadTokens += cacheTok;
    entry.outputTokens += outTok;
    entry.tokens += inTok + cacheTok + outTok;
    if (Number.isFinite(r.costUsd)) {
      entry.costUsd += r.costUsd;
      entry.priced += 1;
    }
    const convId = String(r.conversationId || '').trim();
    if (convId) entry._convIds.add(convId);
    if (Number.isFinite(r.timestampMs)) {
      if (entry.lastActiveMs == null || r.timestampMs > entry.lastActiveMs) entry.lastActiveMs = r.timestampMs;
      const d = new Date(r.timestampMs);
      const dayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      entry._activeDays.add(dayKey);
    }
  }

  const list = [...byProject.values()];
  const nameCounts = new Map();
  for (const entry of list) {
    if (entry.unassigned || !entry.name) continue;
    nameCounts.set(entry.name, (nameCounts.get(entry.name) || 0) + 1);
  }

  return list
    .map((entry) => {
      const totalIn = entry.inputTokens + entry.cacheReadTokens;
      let displayName = entry.name;
      if (!entry.unassigned && (nameCounts.get(entry.name) || 0) > 1 && entry.path) {
        const segs = entry.path.split('/').filter(Boolean);
        if (segs.length >= 2) displayName = `${segs[segs.length - 2]}/${entry.name}`;
      }
      return {
        id: entry.id,
        name: entry.name,
        displayName,
        path: entry.path,
        unassigned: entry.unassigned,
        requests: entry.requests,
        conversations: entry._convIds.size,
        activeDays: entry._activeDays.size,
        tokens: entry.tokens,
        inputTokens: entry.inputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        outputTokens: entry.outputTokens,
        costUsd: entry.priced ? entry.costUsd : null,
        priced: entry.priced,
        cacheHitPercent: totalIn > 0 ? Number(((entry.cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
        lastActiveMs: entry.lastActiveMs,
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || (b.costUsd || 0) - (a.costUsd || 0));
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function extractSubagentsFromSteps(steps = []) {
  const byId = new Map();
  if (!Array.isArray(steps) || !steps.length) return [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const calls = s?.plannerResponse?.toolCalls;
    if (!Array.isArray(calls)) continue;

    for (const tc of calls) {
      if (tc?.name !== 'invoke_subagent') continue;
      let args = {};
      if (typeof tc.argumentsJson === 'string') {
        try {
          args = JSON.parse(tc.argumentsJson);
        } catch {
          args = {};
        }
      } else if (tc.args && typeof tc.args === 'object') {
        args = tc.args;
      }
      const role = String(args.Role || args.role || '').trim();
      const typeName = String(args.TypeName || args.typeName || '').trim();

      let childId = '';
      for (let j = i + 1; j < Math.min(steps.length, i + 12); j++) {
        const next = steps[j];
        if (next?.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && j > i + 1) break;
        const text = JSON.stringify(next || {});
        const m = UUID_RE.exec(text);
        if (m) {
          childId = m[0].toLowerCase();
          break;
        }
      }

      if (childId && !byId.has(childId)) {
        byId.set(childId, { conversationId: childId, role, typeName });
      }
    }
  }

  return [...byId.values()];
}
