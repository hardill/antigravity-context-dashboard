// 只读扫描本地 Desktop 与 CLI 的 conversations/*.db 与 brain/*/transcript.jsonl，生成 53 周热力图、USD 费用、缓存异常与项目/模型统计。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dbFileStamp, discoverAppDataDirs, readDatabase } from './database.mjs';
import { annotateCacheAnomalies, resolveRequestSpeed, robustPeakTps, summarizeProjects } from './metrics.mjs';
import { estimateCost, modelIdentity, shortModelName } from './pricing.mjs';

const DB_FILE_RE = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\.db$/;
const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

const dbEventsCache = new Map();
const transcriptEventsCache = new Map();

function localDayKey(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function resolveRangeBounds(range = 'all', now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (range === 'today') return { startMs: +start, endMs: now };
  if (range === '24h') return { startMs: now - 86_400_000, endMs: now };
  if (range === 'week') {
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    return { startMs: +start, endMs: now };
  }
  if (range === 'month') {
    start.setDate(1);
    return { startMs: +start, endMs: now };
  }
  if (range === '30d') {
    start.setDate(start.getDate() - 29);
    return { startMs: +start, endMs: now };
  }
  return { startMs: 0, endMs: now + 86_400_000 };
}

function buildHeatmapGrid(dailyMap, weeks = 53) {
  const safeWeeks = weeks === 12 ? 12 : 53;
  const daysCount = safeWeeks * 7;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const grid = [];
  let maxTokens = 0;

  for (let offset = daysCount - 1; offset >= 0; offset--) {
    const d = new Date(today);
    d.setDate(today.getDate() - offset);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const key = `${y}-${m}-${day}`;
    const entry = dailyMap.get(key) || {
      date: key,
      freshInput: 0,
      cacheRead: 0,
      output: 0,
      totalTokens: 0,
      turns: 0,
      costUsd: 0,
      anomalies: 0,
    };
    if (entry.totalTokens > maxTokens) maxTokens = entry.totalTokens;
    grid.push(entry);
  }

  return { weeks: safeWeeks, days: grid, maxTokens };
}

function extractDbEvents(database, conversationId, sourceLabel) {
  const projectName = database?.workspace?.name || '';
  const projectPath = database?.workspace?.path || '';
  const generations = (database?.generations || []).filter((g) => g.modelName || g.error || g.outputTokens);
  const knownExecutionEnum = generations.find((g) => g.executionModelEnum)?.executionModelEnum || null;

  const genEvents = generations.map((g) => {
    const times = (g.stepIndices || []).map((idx) => database.times.get(idx)).filter(Boolean);
    const created = times.map((t) => t.createdMs).filter(Number.isFinite);
    const timestampMs = created.length ? Math.min(...created) : null;
    const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : '');
    const speed = resolveRequestSpeed({
      outputTokens: g.outputTokens,
      ttftMs: g.ttftMs,
      streamingMs: g.streamingMs,
    });
    const stepIndex = (g.stepIndices || []).reduce(
      (first, idx) => (Number.isInteger(idx) && (first == null || idx < first) ? idx : first),
      null,
    );
    const inputTokens = g.inputTokens || 0;
    const cacheReadTokens = g.cacheReadTokens || 0;
    const outputTokens = g.outputTokens || 0;
    const totalIn = inputTokens + cacheReadTokens;

    return {
      stepIndex,
      id: g.requestId || `${g.executionId}:${g.index}:${timestampMs}:${g.modelName}`,
      conversationId,
      source: sourceLabel,
      projectName,
      projectPath,
      timestampMs,
      model: g.modelName || 'Unknown',
      role,
      kind: 'generation',
      inputTokens,
      cacheReadTokens,
      cacheCreationTokens: 0,
      outputTokens,
      cacheHitPercent: totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
      ttftMs: g.ttftMs,
      streamingMs: g.streamingMs,
      durationMs: speed.durationMs,
      tpsDurationMs: speed.tpsDurationMs,
      tps: speed.tps,
      wholeTps: speed.wholeTps,
      tpsMode: speed.tpsMode,
      error: g.error || '',
      status: g.error ? 'error' : outputTokens > 0 ? 'success' : 'recorded',
    };
  });

  const checkpointEvents = (database?.checkpointRequests || []).map((cp) => {
    const isCompaction = cp.isCompaction !== false;
    const speed = resolveRequestSpeed({
      outputTokens: cp.outputTokens,
      ttftMs: null,
      streamingMs: null,
      durationMs: cp.durationMs,
    });
    const inputTokens = cp.inputTokens || 0;
    const cacheReadTokens = cp.cacheReadTokens || 0;
    const outputTokens = cp.outputTokens || 0;
    const totalIn = inputTokens + cacheReadTokens;

    return {
      stepIndex: cp.stepIndex,
      id: cp.requestId || `checkpoint:${conversationId}:${cp.stepIndex}:${cp.timestampMs || 0}`,
      conversationId,
      source: sourceLabel,
      projectName,
      projectPath,
      timestampMs: cp.timestampMs ?? null,
      model: cp.modelName || 'Unknown',
      role: isCompaction ? 'compaction' : 'checkpoint',
      kind: isCompaction ? 'compaction' : 'checkpoint',
      inputTokens,
      cacheReadTokens,
      cacheCreationTokens: 0,
      outputTokens,
      cacheHitPercent: totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
      ttftMs: null,
      streamingMs: null,
      durationMs: speed.durationMs,
      tpsDurationMs: speed.tpsDurationMs,
      tps: speed.tps,
      wholeTps: speed.wholeTps,
      tpsMode: speed.tpsMode,
      error: '',
      status: outputTokens > 0 ? 'success' : 'recorded',
    };
  });

  return checkpointEvents.length
    ? genEvents.concat(checkpointEvents).sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0) || (a.stepIndex ?? 0) - (b.stepIndex ?? 0))
    : genEvents;
}

function extractTranscriptEvents(logPath, conversationId, sourceLabel) {
  let raw = '';
  try {
    raw = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  let activeModel = 'Unknown';
  const lines = raw.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      const m = /Model Selection`\s+from\s+.+?\s+to\s+(.+?)\./.exec(obj.content);
      if (m && m[1]) activeModel = m[1].trim();
    }
    if (obj.model) activeModel = String(obj.model).trim();

    const fresh = Number(obj.input_tokens);
    const cache = Number(obj.cache_read_tokens);
    const out = Number(obj.output_tokens);
    if (!Number.isFinite(fresh) && !Number.isFinite(cache) && !Number.isFinite(out)) continue;

    const inputTokens = Number.isFinite(fresh) && fresh >= 0 ? fresh : 0;
    const cacheReadTokens = Number.isFinite(cache) && cache >= 0 ? cache : 0;
    const outputTokens = Number.isFinite(out) && out >= 0 ? out : 0;
    const totalIn = inputTokens + cacheReadTokens;
    const tsMs = obj.created_at ? Date.parse(obj.created_at) : null;
    const model = obj.model ? String(obj.model).trim() : activeModel;
    const stepIndex = Number.isInteger(obj.step_index) ? obj.step_index : i;

    events.push({
      stepIndex,
      id: `transcript:${conversationId}:${stepIndex}:${i}`,
      conversationId,
      source: sourceLabel,
      projectName: '',
      projectPath: '',
      timestampMs: Number.isFinite(tsMs) ? tsMs : null,
      model,
      role: '',
      kind: 'transcript',
      inputTokens,
      cacheReadTokens,
      cacheCreationTokens: 0,
      outputTokens,
      cacheHitPercent: totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
      ttftMs: null,
      streamingMs: null,
      durationMs: null,
      tpsDurationMs: null,
      tps: null,
      wholeTps: null,
      tpsMode: null,
      error: '',
      status: outputTokens > 0 ? 'success' : 'recorded',
    });
  }

  return events;
}

export function scanLocalTokenHistory({
  force = false,
  range = 'all',
  heatmapWeeks = 53,
  pricingMode = 'promo',
} = {}) {
  const dirs = discoverAppDataDirs();
  const uniqueRequests = new Map();
  const conversationsAll = new Set();
  const conversationsWithTokens = new Set();
  const dbConversationIds = new Set();
  const bySourceConversations = {};

  for (const dir of dirs) {
    if (!bySourceConversations[dir.label]) {
      bySourceConversations[dir.label] = { conversations: new Set(), withTokens: new Set() };
    }
    const srcTrack = bySourceConversations[dir.label];

    if (existsSync(dir.conversationsDir)) {
      let dbFiles = [];
      try {
        dbFiles = readdirSync(dir.conversationsDir).filter((name) => DB_FILE_RE.test(name));
      } catch {
        dbFiles = [];
      }

      for (const file of dbFiles) {
        const id = file.slice(0, -3);
        const dbPath = join(dir.conversationsDir, file);
        const stamp = dbFileStamp(dbPath);
        let cached = dbEventsCache.get(dbPath);
        if (force || !cached || cached.stamp !== stamp) {
          const db = readDatabase(dir.dataDir, id, { force });
          if (!db) continue;
          cached = { stamp, events: extractDbEvents(db, id, dir.label) };
          dbEventsCache.set(dbPath, cached);
        }
        dbConversationIds.add(id);
        conversationsAll.add(id);
        srcTrack.conversations.add(id);
        if (cached.events.length > 0) {
          conversationsWithTokens.add(id);
          srcTrack.withTokens.add(id);
          for (const ev of cached.events) {
            if (!uniqueRequests.has(ev.id)) uniqueRequests.set(ev.id, ev);
          }
        }
      }
    }
  }

  for (const dir of dirs) {
    if (!existsSync(dir.brainDir)) continue;
    const srcTrack = bySourceConversations[dir.label];
    let convDirs = [];
    try {
      convDirs = readdirSync(dir.brainDir, { withFileTypes: true }).filter((e) => e.isDirectory() && VALID_ID_RE.test(e.name));
    } catch {
      continue;
    }

    for (const conv of convDirs) {
      const id = conv.name;
      conversationsAll.add(id);
      srcTrack.conversations.add(id);
      if (dbConversationIds.has(id)) continue;

      const logPath = join(dir.brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(logPath)) continue;

      let stamp = '';
      try {
        const st = statSync(logPath);
        if (st.size === 0) continue;
        stamp = `${st.mtimeMs}:${st.size}`;
      } catch {
        continue;
      }

      let cached = transcriptEventsCache.get(logPath);
      if (force || !cached || cached.stamp !== stamp) {
        cached = { stamp, events: extractTranscriptEvents(logPath, id, dir.label) };
        transcriptEventsCache.set(logPath, cached);
      }
      if (cached.events.length > 0) {
        conversationsWithTokens.add(id);
        srcTrack.withTokens.add(id);
        for (const ev of cached.events) {
          if (!uniqueRequests.has(ev.id)) uniqueRequests.set(ev.id, ev);
        }
      }
    }
  }

  const allRequestsRaw = [...uniqueRequests.values()];
  const anomaliesMap = annotateCacheAnomalies(allRequestsRaw);

  const dailyMap = new Map();
  const pricedAllRequests = allRequestsRaw.map((r) => {
    const cost = estimateCost(r, { pricingMode });
    const cacheAnomaly = anomaliesMap.get(r.id) || null;
    const enriched = {
      ...r,
      shortModel: shortModelName(r.model),
      costUsd: cost.costUsd,
      cacheSavedUsd: cost.cacheSavedUsd,
      priced: cost.priced,
      cacheAnomaly,
    };

    const day = localDayKey(enriched.timestampMs);
    if (day) {
      const cur = dailyMap.get(day) || {
        date: day,
        freshInput: 0,
        cacheRead: 0,
        output: 0,
        totalTokens: 0,
        turns: 0,
        costUsd: 0,
        anomalies: 0,
      };
      cur.freshInput += enriched.inputTokens;
      cur.cacheRead += enriched.cacheReadTokens;
      cur.output += enriched.outputTokens;
      cur.totalTokens += enriched.inputTokens + enriched.cacheReadTokens + enriched.outputTokens;
      cur.turns += 1;
      if (Number.isFinite(enriched.costUsd)) cur.costUsd += enriched.costUsd;
      if (cacheAnomaly) cur.anomalies += 1;
      dailyMap.set(day, cur);
    }

    return enriched;
  });

  const { startMs, endMs } = resolveRangeBounds(range);
  const filtered = pricedAllRequests.filter((r) => {
    if (range === 'all') return true;
    return Number.isFinite(r.timestampMs) && r.timestampMs >= startMs && r.timestampMs < endMs;
  });
  filtered.sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0) || (b.stepIndex ?? 0) - (a.stepIndex ?? 0));

  let totalFreshInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  let pricedCalls = 0;
  let totalAnomalies = 0;
  let totalErrors = 0;
  const filteredConvs = new Set();

  const bySource = {};
  for (const label of ['Desktop', 'CLI']) {
    const track = bySourceConversations[label];
    bySource[label] = {
      conversations: track ? track.conversations.size : 0,
      conversationsWithTokens: track ? track.withTokens.size : 0,
      freshInput: 0,
      cacheRead: 0,
      output: 0,
      totalTokens: 0,
      turns: 0,
      costUsd: 0,
    };
  }

  const modelMap = new Map();
  const modelRowsMap = new Map();

  for (const r of filtered) {
    const f = r.inputTokens;
    const c = r.cacheReadTokens;
    const o = r.outputTokens;
    const all = f + c + o;

    totalFreshInput += f;
    totalCacheRead += c;
    totalOutput += o;
    if (r.conversationId) filteredConvs.add(r.conversationId);
    if (r.status === 'error') totalErrors++;
    if (r.cacheAnomaly) totalAnomalies++;
    if (r.priced && Number.isFinite(r.costUsd)) {
      totalCostUsd += r.costUsd;
      totalCacheSavedUsd += r.cacheSavedUsd || 0;
      pricedCalls++;
    }

    const src = bySource[r.source] || (bySource[r.source] = {
      conversations: 0,
      conversationsWithTokens: 0,
      freshInput: 0,
      cacheRead: 0,
      output: 0,
      totalTokens: 0,
      turns: 0,
      costUsd: 0,
    });
    src.freshInput += f;
    src.cacheRead += c;
    src.output += o;
    src.totalTokens += all;
    src.turns += 1;
    if (Number.isFinite(r.costUsd)) src.costUsd += r.costUsd;

    const mId = modelIdentity(r.model).id || 'unknown';
    let mEntry = modelMap.get(mId);
    if (!mEntry) {
      mEntry = {
        model: mId,
        displayName: r.shortModel || r.model,
        requests: 0,
        errors: 0,
        freshInput: 0,
        cacheRead: 0,
        output: 0,
        totalTokens: 0,
        costUsd: 0,
        cacheSavedUsd: 0,
        priced: 0,
        anomalies: 0,
        _speedOut: 0,
        _speedDur: 0,
      };
      modelMap.set(mId, mEntry);
    }
    mEntry.requests += 1;
    if (r.status === 'error') mEntry.errors += 1;
    if (r.cacheAnomaly) mEntry.anomalies += 1;
    mEntry.freshInput += f;
    mEntry.cacheRead += c;
    mEntry.output += o;
    mEntry.totalTokens += all;
    if (r.priced && Number.isFinite(r.costUsd)) {
      mEntry.costUsd += r.costUsd;
      mEntry.cacheSavedUsd += r.cacheSavedUsd || 0;
      mEntry.priced += 1;
    }
    if (r.kind !== 'compaction' && r.kind !== 'checkpoint' && o > 0) {
      const dur = r.tpsDurationMs > 0 ? r.tpsDurationMs : r.durationMs;
      if (dur > 0) {
        mEntry._speedOut += o;
        mEntry._speedDur += dur;
      }
      if (!modelRowsMap.has(mId)) modelRowsMap.set(mId, []);
      modelRowsMap.get(mId).push(r);
    }
  }

  const byModel = [...modelMap.values()]
    .map((m) => {
      const prompt = m.freshInput + m.cacheRead;
      const rows = modelRowsMap.get(m.model);
      return {
        model: m.displayName || m.model,
        modelId: m.model,
        requests: m.requests,
        errors: m.errors,
        freshInput: m.freshInput,
        cacheRead: m.cacheRead,
        output: m.output,
        totalTokens: m.totalTokens,
        turns: m.requests,
        cacheHitRate: prompt > 0 ? Number((m.cacheRead / prompt).toFixed(4)) : 0,
        costUsd: m.priced > 0 ? m.costUsd : null,
        cacheSavedUsd: m.priced > 0 ? m.cacheSavedUsd : null,
        avgTps: m._speedDur > 0 ? Number(((m._speedOut * 1000) / m._speedDur).toFixed(1)) : null,
        peakTps: rows ? robustPeakTps(rows) : null,
        anomalies: m.anomalies,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

  const byProject = summarizeProjects(filtered);
  const allPrompt = totalFreshInput + totalCacheRead;
  const heatmap = buildHeatmapGrid(dailyMap, Number(heatmapWeeks) === 12 ? 12 : 53);

  const recentRequests = filtered.slice(0, 300).map((r) => ({
    id: r.id,
    conversationId: r.conversationId,
    projectName: r.projectName,
    model: r.model,
    shortModel: r.shortModel,
    timestampMs: r.timestampMs,
    inputTokens: r.inputTokens,
    cacheReadTokens: r.cacheReadTokens,
    outputTokens: r.outputTokens,
    cacheHitRate: r.cacheHitPercent != null ? Number((r.cacheHitPercent / 100).toFixed(4)) : 0,
    costUsd: r.costUsd,
    durationMs: r.durationMs,
    ttftMs: r.ttftMs,
    tps: r.tps,
    status: r.status,
    error: r.error,
    kind: r.kind,
    cacheAnomaly: r.cacheAnomaly,
    source: r.source,
  }));

  return {
    generatedAt: new Date().toISOString(),
    range,
    pricingMode: pricingMode === 'standard' ? 'standard' : 'promo',
    totals: {
      conversationsTotal: conversationsAll.size,
      conversationsWithTokens: range === 'all' ? conversationsWithTokens.size : filteredConvs.size,
      turns: filtered.length,
      requests: filtered.length,
      freshInput: totalFreshInput,
      cacheRead: totalCacheRead,
      output: totalOutput,
      allTokens: totalFreshInput + totalCacheRead + totalOutput,
      cacheHitRate: allPrompt > 0 ? Number((totalCacheRead / allPrompt).toFixed(4)) : 0,
      costUsd: pricedCalls > 0 ? totalCostUsd : null,
      cacheSavedUsd: pricedCalls > 0 ? totalCacheSavedUsd : null,
      pricedCalls,
      anomalies: totalAnomalies,
      errors: totalErrors,
    },
    bySource,
    byModel,
    byProject,
    heatmap,
    recentRequests,
  };
}
