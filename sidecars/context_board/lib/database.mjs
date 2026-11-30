// Read-only SQLite conversation reader and local Antigravity appData discovery.
import { createRequire } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fields, first, nested, string, milliseconds } from './protobuf.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
    || (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
      ? createRequire(import.meta.url)('node:sqlite')
      : (typeof require === 'function' ? require('node:sqlite') : {})));
} catch {
  DatabaseSync = null;
}

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const MAX_DB_CACHE = 24;
const dbCache = new Map();

export const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini 4 Argon (High)'],
  [1418, 'Gemini 4 Argon (Medium)'],
  [1419, 'Gemini 4 Argon (Low)'],
  [1427, 'Gemini 4 Carbon (High)'],
  [1437, 'Gemini 4 Carbon (Medium)'],
  [1525, 'Gemini 4 Hydrogen (High)'],
  [1526, 'Gemini 4 Hydrogen (Medium)'],
  [1528, 'Gemini 4 Hydrogen (XHigh)'],
  [1530, 'Gemini 4 Hydrogen (High)'],
  [1532, 'Gemini 4 Neon (High)'],
  [1533, 'Gemini 4 Neon (Medium)'],
  [1535, 'Gemini 4 Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini 4 Hydrogen (Orchestrator)'],
]);

export function discoverAppDataDirs(env = process.env) {
  const candidates = [];
  const seen = new Set();

  const pushDir = (label, rawDir) => {
    if (typeof rawDir !== 'string' || !rawDir.trim()) return;
    const dataDir = resolve(rawDir.trim());
    const key = process.platform === 'win32' ? dataDir.toLowerCase() : dataDir;
    if (seen.has(key)) return;
    const brainDir = join(dataDir, 'brain');
    const conversationsDir = join(dataDir, 'conversations');
    if (!existsSync(brainDir) && !existsSync(conversationsDir)) return;
    seen.add(key);
    candidates.push({ label, dataDir, brainDir, conversationsDir });
  };

  const execDataDir = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        pushDir('Desktop', dirname(d));
        break;
      }
    }
  }

  if (env?.ANTIGRAVITY_APP_DATA_DIR) {
    pushDir('Desktop', env.ANTIGRAVITY_APP_DATA_DIR);
  }

  const geminiRoot = join(homedir(), '.gemini');
  pushDir('Desktop', join(geminiRoot, 'antigravity'));
  pushDir('CLI', join(geminiRoot, 'antigravity-cli'));

  return candidates;
}

export function decodeGeneration(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1);
  const plannerConfig = nested(generation, 3);
  const planExecute = nested(plannerConfig, 60);
  const usage = nested(chat, 4);
  const start = nested(chat, 9);
  const context = nested(start, 10);
  const breakdown = nested(context, 3);
  const modelEnum = first(chat, 3, 0) || null;
  const executionModelEnum = first(planExecute, 1, 0) || null;

  return {
    executionId: string(generation, 4),
    error: string(generation, 5),
    stepIndices: (generation.get(2) || []).flatMap((value) => {
      if (typeof value === 'number') return [value];
      const indices = [];
      let index = 0;
      let shift = 0;
      for (const byte of value) {
        index |= (byte & 127) << shift;
        if (byte & 128) shift += 7;
        else {
          indices.push(index);
          index = 0;
          shift = 0;
        }
      }
      return indices;
    }),
    modelName: string(chat, 21) || string(chat, 19),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    providerInputTokens: usage.has(2) || usage.has(5) ? first(usage, 2, 0) + first(usage, 5, 0) : null,
    inputTokens: first(usage, 2, 0),
    cacheReadTokens: first(usage, 5, 0),
    outputTokens: first(usage, 3, 0),
    thinkingTokens: first(usage, 9, 0),
    responseTokens: first(usage, 10, 0),
    requestId: (() => {
      for (const entryBytes of chat.get(20) || []) {
        const entry = fields(entryBytes);
        if (string(entry, 1) === 'request_id') return string(entry, 2);
      }
      return '';
    })(),
    retries: first(chat, 14, 0),
    retryErrors: (chat.get(17) || []).map((b) => string(fields(b), 3)).filter(Boolean),
    ttftMs: milliseconds(first(chat, 11)),
    streamingMs: milliseconds(first(chat, 12)),
    context: first(context, 4, 0) > 0
      ? {
          usedTokens: first(context, 1, 0),
          maxTokens: first(context, 4),
          categories: (breakdown.get(1) || []).map((b, index) => {
            const group = fields(b);
            const children = (group.get(5) || []).map((cb) => {
              const child = fields(cb);
              return { label: string(child, 1), tokens: first(child, 3, 0) };
            });
            return { key: `group-${index}`, label: string(group, 1), tokens: first(group, 4, 0), children, tone: 'active' };
          }),
        }
      : null,
  };
}

function estimateTextTokens(text = '') {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

export function decodeCheckpointTokens(stepPayload) {
  if (!stepPayload || !stepPayload.length) return 0;
  try {
    const payload = fields(stepPayload);
    const cp = nested(payload, 30);
    if (!cp || !cp.size) return 0;
    const summary = string(cp, 5);
    let tokens = estimateTextTokens(summary);
    for (const reqBuf of cp.get(30) || []) {
      if (typeof reqBuf === 'number') continue;
      tokens += estimateTextTokens(string(fields(reqBuf), 1));
    }
    const artifactCount = (cp.get(14) || []).length;
    tokens += Math.min(artifactCount, 200) * 35;
    return tokens > 0 ? Math.max(500, tokens) : 0;
  } catch {
    return 0;
  }
}

export function classifyCheckpoint(stepPayload, { status = null, hasStatus = false, hasPayload = true } = {}) {
  if (!hasPayload) {
    return { isCompaction: !hasStatus || status === 3 || status === 5, summaryTokens: 0 };
  }
  if (stepPayload && stepPayload.length) {
    try {
      const payload = fields(stepPayload);
      const cp = nested(payload, 30);
      if (cp && cp.size) {
        if (string(cp, 5)) {
          return { isCompaction: true, summaryTokens: decodeCheckpointTokens(stepPayload) };
        }
        return { isCompaction: false, summaryTokens: 0 };
      }
      if (hasStatus && status === 5) {
        return { isCompaction: true, summaryTokens: 0 };
      }
      return { isCompaction: false, summaryTokens: 0 };
    } catch {
      return { isCompaction: false, summaryTokens: 0 };
    }
  }
  if (hasStatus && status === 5) {
    return { isCompaction: true, summaryTokens: 0 };
  }
  return { isCompaction: false, summaryTokens: 0 };
}

function fieldString(map, number) {
  const val = first(map, number);
  return val && typeof val !== 'number' ? Buffer.from(val).toString('utf8') : '';
}

export function parseWorkspaceUri(uri = '') {
  const raw = String(uri || '').trim();
  if (!raw) return null;
  let path = raw;
  if (/^file:\/\//i.test(path)) {
    path = path.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(path)) path = path.slice('localhost'.length);
  } else if (/^vscode-remote:\/\//i.test(path)) {
    path = path.replace(/^vscode-remote:\/\/[^/]*/i, '');
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep raw path when percent-encoding is malformed.
  }
  path = path.replace(/\\/g, '/');
  if (/^\/[a-zA-Z]:(?:\/|$)/.test(path)) path = path.slice(1);
  if (path.length > 1) path = path.replace(/\/+$/, '');
  if (!path) return null;
  const segments = path.split('/').filter(Boolean);
  const name = segments.at(-1) || path;
  return { name, path };
}

export function decodeWorkspaceMetadata(bytes) {
  if (!bytes || !bytes.length) return null;
  try {
    const root = fields(bytes);
    for (const buf of root.get(1) || []) {
      if (!buf || typeof buf === 'number' || !buf.length) continue;
      try {
        const w = fields(buf);
        const parsed = parseWorkspaceUri(fieldString(w, 1) || fieldString(w, 2));
        if (parsed) return parsed;
      } catch {
        // Ignore malformed workspace entry.
      }
    }
  } catch {
    // Ignore malformed trajectory metadata blobs.
  }
  return null;
}

export function dbFileStamp(dbPath) {
  return [dbPath, `${dbPath}-wal`]
    .map((p) => {
      try {
        const s = statSync(p);
        return `${s.mtimeMs}:${s.size}`;
      } catch {
        return '';
      }
    })
    .join('|');
}

export function readDatabase(appDataDir, conversationId, { force = false } = {}) {
  if (!DatabaseSync || !appDataDir || typeof conversationId !== 'string' || !VALID_ID_RE.test(conversationId)) {
    return null;
  }
  const dbPath = join(appDataDir, 'conversations', `${conversationId}.db`);
  if (!existsSync(dbPath)) return null;

  const stamp = dbFileStamp(dbPath);
  const cached = dbCache.get(dbPath);
  if (!force && cached?.stamp === stamp) {
    dbCache.delete(dbPath);
    dbCache.set(dbPath, cached);
    return cached.value;
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');

    const generations = [];
    const enumToName = new Map(KNOWN_MODEL_ENUMS);
    const coveredSteps = new Set();
    const coveredRequestIds = new Set();

    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
      try {
        const g = { index: row.idx, ...decodeGeneration(row.data) };
        generations.push(g);
        if (g.modelEnum && g.modelName) enumToName.set(g.modelEnum, g.modelName);
        for (const si of g.stepIndices || []) coveredSteps.add(si);
        if (g.requestId) coveredRequestIds.add(g.requestId);
      } catch {
        // Skip incomplete generation row.
      }
    }

    const genModelsByStep = [];
    for (const g of generations) {
      const resolved = g.modelName || (g.modelEnum ? enumToName.get(g.modelEnum) || '' : '');
      if (!resolved) continue;
      const maxStep = Array.isArray(g.stepIndices) && g.stepIndices.length ? Math.max(...g.stepIndices) : -1;
      genModelsByStep.push({ step: maxStep, genIndex: g.index, modelName: resolved });
    }

    const resolvePrecedingModel = (stepIdx) => {
      let best = null;
      for (const item of genModelsByStep) {
        if (item.step >= 0 && item.step < stepIdx) {
          if (!best || item.step > best.step || (item.step === best.step && item.genIndex > best.genIndex)) {
            best = item;
          }
        }
      }
      return best?.modelName || genModelsByStep[0]?.modelName || '';
    };

    const times = new Map();
    const checkpointSteps = [];
    const checkpointRequests = [];
    const checkpointRows = [];

    const cols = db.prepare('PRAGMA table_info(steps)').all().map((col) => col.name);
    const hasStepType = cols.includes('step_type');
    const hasStatus = cols.includes('status');
    const hasPayload = cols.includes('step_payload');
    const stepQuery = hasStepType
      ? `SELECT idx, step_type${hasStatus ? ', status' : ''}, metadata FROM steps ORDER BY idx`
      : 'SELECT idx, metadata FROM steps ORDER BY idx';

    for (const row of db.prepare(stepQuery).all()) {
      try {
        const f = fields(row.metadata);
        const createdMs = milliseconds(first(f, 1));
        const viewableMs = milliseconds(first(f, 6));
        const finishedMs = milliseconds(first(f, 7));
        const completedMs = milliseconds(first(f, 8));
        const startedMs = milliseconds(first(f, 32));
        times.set(row.idx, { createdMs, viewableMs, finishedMs, completedMs, startedMs });
        if (hasStepType && row.step_type === 23) {
          checkpointRows.push({
            idx: row.idx,
            status: hasStatus ? row.status : null,
            metaFields: f,
            createdMs,
            finishedMs,
            completedMs,
            startedMs,
          });
        }
      } catch {
        if (hasStepType && row.step_type === 23) {
          checkpointRows.push({
            idx: row.idx,
            status: hasStatus ? row.status : null,
            metaFields: null,
            createdMs: null,
            finishedMs: null,
            completedMs: null,
            startedMs: null,
          });
        }
      }
    }

    let latestCheckpoint = null;
    const payloadStmt = hasPayload && checkpointRows.length
      ? db.prepare('SELECT step_payload FROM steps WHERE idx = ?')
      : null;

    for (const row of checkpointRows) {
      let stepPayload = null;
      if (payloadStmt) {
        try {
          stepPayload = payloadStmt.get(row.idx)?.step_payload ?? null;
        } catch {
          stepPayload = null;
        }
      }
      const { isCompaction, summaryTokens } = classifyCheckpoint(stepPayload, {
        status: row.status,
        hasStatus,
        hasPayload,
      });
      if (isCompaction) {
        checkpointSteps.push(row.idx);
        if (!hasStatus || row.status === 3) {
          latestCheckpoint = { stepIndex: row.idx, summaryTokens };
        }
      }
      const f = row.metaFields;
      if (f && !coveredSteps.has(row.idx)) {
        const usage9 = f.has(9) ? nested(f, 9) : null;
        const hasUsage9 = Boolean(
          usage9 && usage9.size
          && (first(usage9, 2, 0) > 0 || first(usage9, 3, 0) > 0 || first(usage9, 5, 0) > 0),
        );
        const usage = hasUsage9 ? usage9 : nested(nested(f, 28), 2);
        if (usage && usage.size) {
          const modelEnum = first(usage, 1, 0) || null;
          const inputTokens = first(usage, 2, 0);
          const outputTokens = first(usage, 3, 0);
          const cacheReadTokens = first(usage, 5, 0);
          const thinkingTokens = first(usage, 9, 0);
          const responseTokens = first(usage, 10, 0);
          const requestId = string(usage, 7) || string(usage, 11) || string(f, 35) || '';
          if ((inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0) && (!requestId || !coveredRequestIds.has(requestId))) {
            const endMs = row.completedMs ?? row.finishedMs;
            const startAnchorMs = Number.isFinite(row.createdMs) ? row.createdMs : row.startedMs;
            const durationMs = Number.isFinite(startAnchorMs) && Number.isFinite(endMs) && endMs >= startAnchorMs
              ? endMs - startAnchorMs
              : null;
            const modelName = (modelEnum && enumToName.get(modelEnum))
              || resolvePrecedingModel(row.idx)
              || (modelEnum ? `model-${modelEnum}` : '');
            checkpointRequests.push({
              stepIndex: row.idx,
              modelEnum,
              modelName,
              requestId,
              timestampMs: Number.isFinite(startAnchorMs) ? startAnchorMs : (Number.isFinite(endMs) ? endMs : null),
              durationMs,
              inputTokens,
              cacheReadTokens,
              outputTokens,
              thinkingTokens,
              responseTokens,
              isCompaction,
            });
          }
        }
      }
    }

    let workspace = null;
    try {
      const metaRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      if (metaRow?.data) workspace = decodeWorkspaceMetadata(metaRow.data);
    } catch {
      // Minimal conversation DBs may omit trajectory_metadata_blob.
    }

    const value = { generations, times, checkpointSteps, latestCheckpoint, checkpointRequests, workspace };
    dbCache.delete(dbPath);
    dbCache.set(dbPath, { stamp, value });
    if (dbCache.size > MAX_DB_CACHE) {
      dbCache.delete(dbCache.keys().next().value);
    }
    return value;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure.
    }
  }
}

export function findConversationDatabase(conversationId, dataDirs = discoverAppDataDirs()) {
  if (!conversationId || !VALID_ID_RE.test(conversationId)) return null;
  for (const dir of dataDirs) {
    const parsed = readDatabase(dir.dataDir, conversationId);
    if (parsed) return { source: dir.label, dataDir: dir.dataDir, database: parsed };
  }
  return null;
}
