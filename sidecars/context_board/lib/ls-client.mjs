// 只读 Language Server Connect-RPC 客户端与当前会话上下文/耗时/费用/子智能体分析器。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverAppDataDirs, findConversationDatabase, parseWorkspaceUri } from './database.mjs';
import {
  annotateCacheAnomalies,
  cacheObservation,
  contextSnapshot,
  extractSubagentsFromSteps,
  resolveRequestSpeed,
  robustPeakTps,
} from './metrics.mjs';
import { estimateCost, shortModelName } from './pricing.mjs';
import { listConversationTurns } from './snapshot-export.mjs';

const DEFAULT_MODEL_META = {
  // 来自 IDE 模型配置口径：物理上下文上限与平台压缩阈值分别展示
  M532: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Neon' },
  M533: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Neon' },
  M534: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Neon' },
  M535: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Neon' },
  M537: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Orchestrator (Neon)' },
  M525: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Hydrogen' },
  M526: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Hydrogen' },
  M527: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Hydrogen' },
  M528: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Hydrogen' },
  M438: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Carbon' },
  M437: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Carbon' },
  M427: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Carbon' },
  M670: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4 Carbon' },
  M419: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 65_536, family: 'Gemini 4 Argon' },
  M418: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 65_536, family: 'Gemini 4 Argon' },
  M417: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 65_536, family: 'Gemini 4 Argon' },
  M320: { contextLimit: 1_048_576, compressionLimit: 256_000, maxOutput: 65_536, family: 'Gemini 3.8 Flash' },
  M319: { contextLimit: 1_048_576, compressionLimit: 256_000, maxOutput: 65_536, family: 'Gemini 3.8 Flash' },
  M318: { contextLimit: 1_048_576, compressionLimit: 256_000, maxOutput: 65_536, family: 'Gemini 3.8 Flash' },
  M667: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Orchestrator' },
  M668: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Orchestrator' },
  M669: { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 65_536, family: 'Worker' },
  M400: { contextLimit: 1_000_000, compressionLimit: 256_000, maxOutput: 128_000, family: 'Claude Opus 5.5' },
  M401: { contextLimit: 1_000_000, compressionLimit: 256_000, maxOutput: 128_000, family: 'Claude Opus 5.5' },
  M402: { contextLimit: 1_000_000, compressionLimit: 256_000, maxOutput: 128_000, family: 'Claude Opus 5.5' },
  M403: { contextLimit: 1_000_000, compressionLimit: 256_000, maxOutput: 128_000, family: 'Claude Sonnet 5.5' },
  M404: { contextLimit: 1_000_000, compressionLimit: 256_000, maxOutput: 128_000, family: 'Claude Sonnet 5.5' },
  M405: { contextLimit: 1_000_000, compressionLimit: 256_000, maxOutput: 128_000, family: 'Claude Sonnet 5.5' },
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: {
    contextLimit: 131_072,
    compressionLimit: 80_000,
    maxOutput: 32_768,
    family: 'GPT-OSS 120B',
  },
};

function shortModelCode(rawId = '') {
  const m = /MODEL_PLACEHOLDER_(M\d+)/.exec(rawId);
  return m ? m[1] : rawId;
}

function pickPositiveNumber(...values) {
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function resolveBaseLimits(rawId = '', label = '') {
  const code = shortModelCode(rawId);
  if (DEFAULT_MODEL_META[code]) return DEFAULT_MODEL_META[code];
  if (DEFAULT_MODEL_META[rawId]) return DEFAULT_MODEL_META[rawId];
  if (/gpt-?oss/i.test(label) || /gpt_oss/i.test(rawId)) {
    return { contextLimit: 131_072, compressionLimit: 80_000, maxOutput: 32_768, family: 'GPT-OSS' };
  }
  if (/claude/i.test(label)) {
    return { contextLimit: 1_000_000, compressionLimit: 256_000, maxOutput: 128_000, family: 'Claude' };
  }
  if (/gemini\s*4|neon|hydrogen|carbon|argon|orchestrator|worker/i.test(label)) {
    return { contextLimit: 1_048_576, compressionLimit: 512_000, maxOutput: 262_144, family: 'Gemini 4' };
  }
  return { contextLimit: 1_048_576, compressionLimit: 256_000, maxOutput: 65_536, family: 'Gemini' };
}

function resolveModelLimits(rawId = '', label = '', cfg = null) {
  const base = resolveBaseLimits(rawId, label);
  const serverContextLimit = pickPositiveNumber(
    cfg?.contextLimit,
    cfg?.maxInputTokens,
    cfg?.maxContextTokens,
    cfg?.contextWindow,
    cfg?.maxTokens,
  );
  const serverCompressionLimit = pickPositiveNumber(
    cfg?.compressionLimit,
    cfg?.autocompactThreshold,
    cfg?.compactionLimit,
    cfg?.checkpointCompressionLimit,
  );
  const serverMaxOutput = pickPositiveNumber(cfg?.maxOutputTokens, cfg?.maxOutput);

  return {
    family: base.family,
    contextLimit: serverContextLimit ?? base.contextLimit,
    compressionLimit: serverCompressionLimit ?? base.compressionLimit,
    maxOutput: serverMaxOutput ?? base.maxOutput,
    limitSource: serverCompressionLimit ? 'server' : 'preset',
  };
}

function summarizePlannerAction(plannerResponse) {
  if (!plannerResponse || typeof plannerResponse !== 'object') return '';
  const calls = Array.isArray(plannerResponse.toolCalls) ? plannerResponse.toolCalls : [];
  const counts = new Map();
  for (const tc of calls) {
    const name = tc?.name || 'tool';
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const toolPart = counts.size > 0
    ? '工具: ' + [...counts.entries()].map(([n, c]) => (c > 1 ? `${n}×${c}` : n)).join(', ')
    : '';

  const rawText = plannerResponse.response || plannerResponse.modifiedResponse || '';
  const cleanText = String(rawText).replace(/\s+/g, ' ').trim();
  const textPart = cleanText
    ? `回复: ${cleanText.length > 64 ? `${cleanText.slice(0, 64)}…` : cleanText}`
    : '';

  if (toolPart && textPart) return `${toolPart} · ${textPart}`;
  return toolPart || textPart;
}

function parseIntSafe(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parseTimeMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function summarizeChildSubagent(sub, dataDirs, pricingMode) {
  const dbMatch = findConversationDatabase(sub.conversationId, dataDirs);
  let modelLabel = '';
  let turns = 0;
  let freshInput = 0;
  let cacheRead = 0;
  let output = 0;
  let costUsd = 0;
  let pricedCount = 0;

  if (dbMatch?.database?.generations?.length) {
    const gens = dbMatch.database.generations;
    turns = gens.length;
    for (const g of gens) {
      if (g.modelName) modelLabel = g.modelName;
      const f = parseIntSafe(g.inputTokens);
      const c = parseIntSafe(g.cacheReadTokens);
      const o = parseIntSafe(g.outputTokens);
      freshInput += f;
      cacheRead += c;
      output += o;
      const times = (g.stepIndices || []).map((idx) => dbMatch.database.times.get(idx)).filter(Boolean);
      const created = times.map((t) => t.createdMs).filter(Number.isFinite);
      const tsMs = created.length ? Math.min(...created) : null;
      const cost = estimateCost(
        { model: g.modelName, role: g.role, inputTokens: f, cacheReadTokens: c, outputTokens: o, timestampMs: tsMs },
        { pricingMode },
      );
      if (cost.priced) {
        costUsd += cost.costUsd;
        pricedCount++;
      }
    }
  } else {
    for (const dir of dataDirs) {
      const logPath = join(dir.brainDir, sub.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(logPath)) continue;
      try {
        const raw = readFileSync(logPath, 'utf8');
        for (const line of raw.split('\n')) {
          if (!line) continue;
          let obj;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            const m = /Model Selection`\s+from\s+.+?\s+to\s+(.+?)\./.exec(obj.content);
            if (m && m[1]) modelLabel = m[1].trim();
          }
          if (obj.model) modelLabel = obj.model;
          const f = Number(obj.input_tokens);
          const c = Number(obj.cache_read_tokens);
          const o = Number(obj.output_tokens);
          if (!Number.isFinite(f) && !Number.isFinite(c) && !Number.isFinite(o)) continue;
          turns++;
          const fv = Number.isFinite(f) ? f : 0;
          const cv = Number.isFinite(c) ? c : 0;
          const ov = Number.isFinite(o) ? o : 0;
          freshInput += fv;
          cacheRead += cv;
          output += ov;
          const tsMs = obj.created_at ? Date.parse(obj.created_at) : null;
          const cost = estimateCost(
            { model: modelLabel, inputTokens: fv, cacheReadTokens: cv, outputTokens: ov, timestampMs: tsMs },
            { pricingMode },
          );
          if (cost.priced) {
            costUsd += cost.costUsd;
            pricedCount++;
          }
        }
      } catch {
        // Ignore unreadable subagent transcript.
      }
      if (turns > 0) break;
    }
  }

  const totalPrompt = freshInput + cacheRead;
  return {
    conversationId: sub.conversationId,
    role: sub.role || '',
    typeName: sub.typeName || '',
    modelLabel: modelLabel ? shortModelName(modelLabel) : 'Unknown',
    turns,
    totalTokens: totalPrompt + output,
    cacheHitRate: totalPrompt > 0 ? Number((cacheRead / totalPrompt).toFixed(4)) : null,
    costUsd: pricedCount > 0 ? costUsd : null,
  };
}

export class LanguageServerClient {
  #address;
  #csrfToken;

  constructor({ address = process.env.ANTIGRAVITY_LS_ADDRESS, csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN } = {}) {
    this.#address = address || '';
    this.#csrfToken = csrfToken || '';
  }

  get available() {
    return Boolean(this.#address && this.#csrfToken);
  }

  async #rpc(method, body = {}) {
    if (!this.available) {
      throw new Error('Language Server environment variables are not configured');
    }
    const res = await fetch(`http://${this.#address}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': this.#csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`RPC ${method} failed with status ${res.status}`);
    }
    return res.json();
  }

  async getStatusAndModels() {
    const data = await this.#rpc('GetUserStatus', {});
    const us = data?.userStatus || {};
    const planName = us.planStatus?.planInfo?.planName || us.userTier?.name || '';
    const configs = Array.isArray(us.cascadeModelConfigData?.clientModelConfigs)
      ? us.cascadeModelConfigData.clientModelConfigs
      : [];

    const models = [];
    const byRawId = new Map();

    for (const cfg of configs) {
      const rawId = cfg?.modelOrAlias?.model || cfg?.modelId || '';
      const label = cfg?.label || rawId;
      const limits = resolveModelLimits(rawId, label, cfg);
      const remaining = typeof cfg?.quotaInfo?.remainingFraction === 'number'
        ? cfg.quotaInfo.remainingFraction
        : null;
      const item = {
        rawId,
        shortId: shortModelCode(rawId),
        modelId: cfg?.modelId || '',
        label,
        family: limits.family,
        contextLimit: limits.contextLimit,
        compressionLimit: limits.compressionLimit,
        maxOutput: limits.maxOutput,
        limitSource: limits.limitSource,
        remainingFraction: remaining,
        resetTime: cfg?.quotaInfo?.resetTime || null,
      };
      models.push(item);
      if (rawId) byRawId.set(rawId, item);
      if (cfg?.modelId) byRawId.set(cfg.modelId, item);
    }

    return { planName, models, byRawId };
  }

  async getTrajectories() {
    const data = await this.#rpc('GetAllCascadeTrajectories', {});
    const summaries = data?.trajectorySummaries || {};
    const list = Object.entries(summaries).map(([id, info]) => ({
      id,
      summary: info?.summary || id.slice(0, 8),
      stepCount: parseIntSafe(info?.stepCount),
      status: info?.status || 'UNKNOWN',
      createdTime: info?.createdTime || null,
      lastModifiedTime: info?.lastModifiedTime || null,
      workspaces: (info?.workspaces || [])
        .map((w) => w?.workspaceFolderAbsoluteUri || '')
        .filter(Boolean),
    }));
    list.sort((a, b) => (Date.parse(b.lastModifiedTime || 0) || 0) - (Date.parse(a.lastModifiedTime || 0) || 0));
    return list;
  }

  async getConversationSnapshot(
    cascadeId,
    statusBundle = null,
    trajectoriesList = null,
    { turnsLimit = 20, turnsOffset = 0, pricingMode = 'promo' } = {},
  ) {
    const bundle = statusBundle || await this.getStatusAndModels();
    const trajectories = trajectoriesList || await this.getTrajectories();
    const trajInfo = trajectories.find((t) => t.id === cascadeId) || null;

    if (!cascadeId) {
      return { conversationId: null, trajectory: null, planName: bundle.planName, empty: true };
    }

    const totalSteps = trajInfo?.stepCount || 500;
    const stepResp = await this.#rpc('GetCascadeTrajectorySteps', {
      cascadeId,
      startIndex: 0,
      endIndex: Math.max(totalSteps, 500),
    });
    const steps = Array.isArray(stepResp?.steps) ? stepResp.steps : [];

    const dataDirs = discoverAppDataDirs();
    const dbMatch = findConversationDatabase(cascadeId, dataDirs);
    const db = dbMatch?.database || null;

    const dbGenByStep = new Map();
    if (db?.generations?.length) {
      for (const g of db.generations) {
        for (const si of g.stepIndices || []) {
          dbGenByStep.set(si, g);
        }
      }
    }
    const checkpointStepSet = new Set(db?.checkpointSteps || []);

    const turns = [];
    const speedRows = [];
    let totalFreshInput = 0;
    let totalCacheRead = 0;
    let totalCacheCreation = 0;
    let totalOutput = 0;
    let totalThinking = 0;
    let totalResponse = 0;
    let totalCostUsd = 0;
    let totalCacheSavedUsd = 0;
    let pricedCalls = 0;
    let compressionEvents = 0;
    let lastContextTokens = null;
    let maxObservedTokens = 0;
    let lastPreCompressTokens = 0;
    let latestModelRawId = '';
    let latestStepMeta = null;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const meta = s?.metadata || {};
      if (meta.generatorModel) latestModelRawId = meta.generatorModel;

      if (s?.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && meta.modelUsage) {
        const u = meta.modelUsage;
        const freshInput = parseIntSafe(u.inputTokens);
        const cacheRead = parseIntSafe(u.cacheReadTokens);
        const cacheCreation = parseIntSafe(u.cacheCreationTokens);
        const output = parseIntSafe(u.outputTokens);
        const thinking = parseIntSafe(u.thinkingOutputTokens);
        const response = parseIntSafe(u.responseOutputTokens);
        const contextTokens = freshInput + cacheRead + cacheCreation;

        const dbGen = dbGenByStep.get(i) || null;
        const createdMs = parseTimeMs(meta.createdAt);
        const viewableMs = parseTimeMs(meta.viewableAt);
        const finishedMs = parseTimeMs(meta.finishedGeneratingAt) ?? parseTimeMs(meta.completedAt);
        const rawDurationMs = createdMs && finishedMs && finishedMs > createdMs ? finishedMs - createdMs : null;
        const rawTtftMs = createdMs && viewableMs && viewableMs >= createdMs ? viewableMs - createdMs : null;

        const ttftMs = dbGen?.ttftMs ?? rawTtftMs;
        const streamingMs = dbGen?.streamingMs ?? (
          viewableMs && finishedMs && finishedMs > viewableMs ? finishedMs - viewableMs : null
        );
        const speedInfo = resolveRequestSpeed({
          outputTokens: output,
          ttftMs,
          streamingMs,
          durationMs: rawDurationMs,
        });

        let compressed = checkpointStepSet.has(i - 1) || checkpointStepSet.has(i);
        const deltaTokens = lastContextTokens !== null ? contextTokens - lastContextTokens : null;
        if (deltaTokens !== null && deltaTokens < -5000) {
          compressed = true;
          compressionEvents++;
          lastPreCompressTokens = lastContextTokens;
        } else if (compressed) {
          compressionEvents++;
        }
        if (contextTokens > maxObservedTokens) {
          maxObservedTokens = contextTokens;
        }
        lastContextTokens = contextTokens;

        totalFreshInput += freshInput;
        totalCacheRead += cacheRead;
        totalCacheCreation += cacheCreation;
        totalOutput += output;
        totalThinking += thinking;
        totalResponse += response;

        const rawModel = u.model || meta.generatorModel || latestModelRawId;
        if (rawModel) latestModelRawId = rawModel;
        const modelInfo = bundle.byRawId.get(rawModel);
        const modelLabel = modelInfo?.label || dbGen?.modelName || shortModelCode(rawModel) || 'Unknown';

        const cost = estimateCost(
          {
            model: modelLabel,
            role: dbGen?.role || '',
            inputTokens: freshInput,
            cacheReadTokens: cacheRead,
            cacheCreationTokens: cacheCreation,
            outputTokens: output,
            timestampMs: createdMs,
          },
          { pricingMode },
        );
        if (cost.priced) {
          totalCostUsd += cost.costUsd;
          totalCacheSavedUsd += cost.cacheSavedUsd;
          pricedCalls++;
        }

        const turnId = `turn-${cascadeId}-${i}`;
        const turn = {
          id: turnId,
          conversationId: cascadeId,
          stepIndex: i,
          modelRawId: rawModel,
          model: modelLabel,
          modelLabel,
          role: dbGen?.role || '',
          freshInput,
          inputTokens: freshInput,
          cacheRead,
          cacheReadTokens: cacheRead,
          cacheCreation,
          contextTokens,
          deltaTokens,
          actionSummary: summarizePlannerAction(s.plannerResponse),
          output,
          outputTokens: output,
          thinking,
          response,
          cacheHitRate: contextTokens > 0 ? Number((cacheRead / contextTokens).toFixed(4)) : 0,
          durationMs: speedInfo.durationMs,
          tpsDurationMs: speedInfo.tpsDurationMs,
          ttftMs,
          streamingMs,
          tokensPerSec: speedInfo.tps,
          tps: speedInfo.tps,
          wholeTps: speedInfo.wholeTps,
          tpsMode: speedInfo.tpsMode,
          compressed,
          costUsd: cost.costUsd,
          cacheSavedUsd: cost.cacheSavedUsd,
          timestampMs: createdMs,
          createdAt: meta.createdAt || null,
          finishedAt: meta.finishedGeneratingAt || meta.completedAt || null,
          cacheAnomaly: null,
        };
        turns.push(turn);
        speedRows.push(turn);
        latestStepMeta = turn;
      }
    }

    const anomalies = annotateCacheAnomalies(turns);
    let cacheAnomalies = 0;
    for (const turn of turns) {
      const anomaly = anomalies.get(turn.id) || null;
      turn.cacheAnomaly = anomaly;
      if (anomaly) cacheAnomalies++;
    }

    const activeModelInfo = bundle.byRawId.get(latestModelRawId) || {
      rawId: latestModelRawId,
      shortId: shortModelCode(latestModelRawId),
      label: shortModelCode(latestModelRawId) || 'Unknown Model',
      ...resolveModelLimits(latestModelRawId, ''),
    };

    const currentContext = latestStepMeta ? latestStepMeta.contextTokens : 0;
    const modelContextLimit = activeModelInfo.contextLimit || 1_048_576;
    let compressionLimit = activeModelInfo.compressionLimit || 256_000;
    let limitSource = activeModelInfo.limitSource || 'preset';

    if (limitSource !== 'server' && maxObservedTokens > compressionLimit) {
      const tiers = [512_000, 900_000, modelContextLimit].filter((t) => t <= modelContextLimit);
      compressionLimit = tiers.find((t) => t >= maxObservedTokens) || modelContextLimit;
      limitSource = 'observed';
    }

    const latestDbGen = db?.generations?.filter((g) => g.context || g.providerInputTokens > 0).at(-1) || null;
    const breakdown = latestDbGen?.context
      ? contextSnapshot(latestDbGen, currentContext, db?.latestCheckpoint || null)
      : null;

    const totalPromptTokens = totalFreshInput + totalCacheRead + totalCacheCreation;
    const avgCacheHitRate = totalPromptTokens > 0
      ? Number((totalCacheRead / totalPromptTokens).toFixed(4))
      : 0;

    const cacheWindow = cacheObservation(turns);
    const peakTokensPerSec = robustPeakTps(speedRows);
    const speedTrend = turns.slice(-20).map((t) => ({
      stepIndex: t.stepIndex,
      tps: t.tokensPerSec,
      ttftMs: t.ttftMs,
      durationMs: t.durationMs,
      cacheHitRate: t.cacheHitRate,
      anomaly: Boolean(t.cacheAnomaly),
    }));

    const subagentRefs = extractSubagentsFromSteps(steps);
    const subagentItems = subagentRefs.map((ref) => summarizeChildSubagent(ref, dataDirs, pricingMode));
    let subTotalTokens = 0;
    let subCostSum = 0;
    let subPriced = 0;
    const subHitRates = [];
    for (const item of subagentItems) {
      subTotalTokens += item.totalTokens || 0;
      if (typeof item.costUsd === 'number' && Number.isFinite(item.costUsd)) {
        subCostSum += item.costUsd;
        subPriced++;
      }
      if (typeof item.cacheHitRate === 'number') subHitRates.push(item.cacheHitRate);
    }
    const subagents = {
      count: subagentItems.length,
      totalTokens: subTotalTokens,
      cacheHitRate: subHitRates.length
        ? Number((subHitRates.reduce((a, b) => a + b, 0) / subHitRates.length).toFixed(4))
        : null,
      costUsd: subPriced > 0 ? subCostSum : (subagentItems.length === 0 ? 0 : null),
      items: subagentItems,
    };

    const userTurns = listConversationTurns(cascadeId);
    const workspace = db?.workspace || (trajInfo?.workspaces?.[0] ? parseWorkspaceUri(trajInfo.workspaces[0]) : null);

    const turnsDesc = [...turns].reverse();
    const safeOffset = Math.max(0, Number(turnsOffset) || 0);
    const safeLimit = Math.max(1, Math.min(200, Number(turnsLimit) || 20));
    const pagedTurns = turnsDesc.slice(safeOffset, safeOffset + safeLimit);

    return {
      empty: false,
      conversationId: cascadeId,
      planName: bundle.planName,
      trajectory: trajInfo
        ? {
            summary: trajInfo.summary,
            status: trajInfo.status,
            stepCount: trajInfo.stepCount,
            loadedSteps: steps.length,
            lastModifiedTime: trajInfo.lastModifiedTime,
            workspace,
          }
        : {
            summary: cascadeId.slice(0, 8),
            status: 'UNKNOWN',
            stepCount: steps.length,
            loadedSteps: steps.length,
            lastModifiedTime: null,
            workspace,
          },
      activeModel: {
        rawId: activeModelInfo.rawId,
        shortId: activeModelInfo.shortId,
        label: activeModelInfo.label,
        contextLimit: modelContextLimit,
        compressionLimit,
        maxOutput: activeModelInfo.maxOutput,
        remainingFraction: activeModelInfo.remainingFraction ?? null,
        resetTime: activeModelInfo.resetTime ?? null,
      },
      context: {
        currentTokens: currentContext,
        freshInput: latestStepMeta?.freshInput || 0,
        cacheRead: latestStepMeta?.cacheRead || 0,
        cacheCreation: latestStepMeta?.cacheCreation || 0,
        lastOutput: latestStepMeta?.output || 0,
        compressionLimit,
        modelContextLimit,
        limitSource,
        lastPreCompressTokens,
        compressionPct: Number(((currentContext / compressionLimit) * 100).toFixed(2)),
        modelPct: Number(((currentContext / modelContextLimit) * 100).toFixed(2)),
        compressionEvents,
        justCompressed: Boolean(latestStepMeta?.compressed),
        breakdown,
      },
      cacheWindow,
      speed: {
        lastDurationMs: latestStepMeta?.durationMs ?? null,
        lastTtftMs: latestStepMeta?.ttftMs ?? null,
        lastTokensPerSec: latestStepMeta?.tokensPerSec ?? null,
        peakTokensPerSec,
        avgTokensPerSec: (() => {
          const valid = turns.filter((t) => t.durationMs && t.durationMs > 0 && t.output > 0);
          if (!valid.length) return null;
          const sumOut = valid.reduce((a, b) => a + b.output, 0);
          const sumMs = valid.reduce((a, b) => a + b.durationMs, 0);
          return sumMs > 0 ? Number((sumOut / (sumMs / 1000)).toFixed(1)) : null;
        })(),
        trend: speedTrend,
      },
      totals: {
        apiCalls: turns.length,
        freshInput: totalFreshInput,
        cacheRead: totalCacheRead,
        cacheCreation: totalCacheCreation,
        output: totalOutput,
        thinking: totalThinking,
        response: totalResponse,
        allTokens: totalFreshInput + totalCacheRead + totalCacheCreation + totalOutput,
        avgCacheHitRate,
        costUsd: pricedCalls > 0 ? totalCostUsd : null,
        cacheSavedUsd: pricedCalls > 0 ? totalCacheSavedUsd : null,
        pricedCalls,
        cacheAnomalies,
      },
      subagents,
      userTurns,
      recentTurns: pagedTurns,
      turnsPagination: {
        total: turnsDesc.length,
        offset: safeOffset,
        limit: safeLimit,
        showing: pagedTurns.length,
        hasMore: safeOffset + pagedTurns.length < turnsDesc.length,
      },
    };
  }
}
