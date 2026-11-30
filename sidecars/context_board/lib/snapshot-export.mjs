// Local branch snapshot exporter (zero-CDP): writes truncated Markdown + JSONL into conversation scratch/.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverAppDataDirs } from './database.mjs';
import { extractUserPrompt, isValidConversationId } from './transcript-search.mjs';

function locateTranscript(conversationId) {
  if (!isValidConversationId(conversationId)) return null;
  for (const dir of discoverAppDataDirs()) {
    const filePath = join(dir.brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(filePath)) {
      return { brainDir: dir.brainDir, source: dir.label, transcriptPath: filePath };
    }
  }
  return null;
}

function readTranscriptSteps(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const steps = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      steps.push(JSON.parse(line));
    } catch {
      // Skip malformed JSONL line.
    }
  }
  return steps;
}

function collectTurns(steps) {
  const turns = [];
  for (const step of steps) {
    if (step?.type !== 'USER_INPUT') continue;
    const prompt = extractUserPrompt(step.content);
    if (!prompt || /^Error: The stream was interrupted/i.test(prompt)) continue;
    turns.push({
      turnNumber: turns.length + 1,
      stepIndex: Number.isInteger(step.step_index) ? step.step_index : 0,
      preview: prompt.split('\n')[0].slice(0, 80),
    });
  }
  return turns;
}

export function listConversationTurns(conversationId) {
  const loc = locateTranscript(conversationId);
  if (!loc) return [];
  try {
    return collectTurns(readTranscriptSteps(loc.transcriptPath));
  } catch {
    return [];
  }
}

export function exportConversationSnapshot(conversationId, targetTurnNumber = null) {
  const loc = locateTranscript(conversationId);
  if (!loc) throw new Error('找不到源会话记录');

  const steps = readTranscriptSteps(loc.transcriptPath);
  const turns = collectTurns(steps);
  if (!turns.length) throw new Error('当前会话暂无可导出的用户轮次');

  const turnNumber = targetTurnNumber == null ? turns.length : Number(targetTurnNumber);
  if (!Number.isInteger(turnNumber) || turnNumber < 1 || turnNumber > turns.length) {
    throw new Error('指定的轮次不存在');
  }

  const nextTurn = turns[turnNumber];
  const cutoffStep = nextTurn ? nextTurn.stepIndex : Infinity;
  const sliced = steps.filter((s) => !Number.isInteger(s.step_index) || s.step_index < cutoffStep);

  const lines = ['# 会话上下文', `源会话: ${conversationId}`, `截至轮次: ${turnNumber} / ${turns.length}`, ''];
  for (const step of sliced) {
    if (step.type === 'USER_INPUT') {
      lines.push('## 用户', extractUserPrompt(step.content), '');
    } else if (step.type === 'PLANNER_RESPONSE') {
      if (step.content) lines.push('## 助手', step.content, '');
      if (Array.isArray(step.tool_calls) && step.tool_calls.length) {
        lines.push('## 工具调用', JSON.stringify(step.tool_calls, null, 2), '');
      }
    } else if (step.type === 'GENERIC' || step.type === 'ERROR_MESSAGE') {
      lines.push(`## ${step.type === 'GENERIC' ? '工具结果' : '错误'}`, step.content || '', '');
    }
  }

  const scratchDir = join(loc.brainDir, conversationId, 'scratch');
  mkdirSync(scratchDir, { recursive: true });
  const shortId = randomUUID().slice(0, 8);
  const stem = `branch-turn-${turnNumber}-${shortId}`;
  const snapshotPath = join(scratchDir, `${stem}.md`);
  const rawSnapshotPath = join(scratchDir, `${stem}.jsonl`);

  writeFileSync(snapshotPath, lines.join('\n'), 'utf8');
  writeFileSync(rawSnapshotPath, sliced.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

  return {
    conversationId,
    turnNumber,
    totalTurns: turns.length,
    stepCount: sliced.length,
    snapshotPath,
    rawSnapshotPath,
  };
}
