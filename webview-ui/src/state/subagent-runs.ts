/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * v2.7.4 · 子代理运行过程归档（webview 侧，纯函数 + 有界容器）。
 *
 * 用途：成员详情页的「执行过程」面板按**运行实例**（agentId）展示
 * 「第 N 轮 / 调用了哪些工具 / 输出片段 / 结束摘要」，与聊天窗口并列。
 *
 * 为什么不复用 reducer 里的 `subagentAgents`：那份数据按 `parentToolCallId`
 * 挂在消息卡上，一旦消息被 history 整体替换就丢了；详情页需要在窗口存续期间
 * 独立于消息流存在，因此另存一份按 agentId 归档的轻量状态（有上限）。
 */

import type { SubagentProgressEvent } from '../protocol';

/** 单个运行最多保留的步骤数（超出丢头部） */
export const SUBAGENT_RUN_MAX_STEPS = 120;
/** 文本片段累积上限（超出保留尾部） */
export const SUBAGENT_RUN_MAX_TEXT = 4000;
/** 同时保留多少个运行实例（LRU） */
export const SUBAGENT_RUN_KEEP = 8;

export type SubagentRunStep =
  | { readonly kind: 'turn'; readonly turn: number }
  | {
      readonly kind: 'tool';
      readonly toolId: string;
      readonly name: string;
      readonly ok?: boolean;
      readonly durationMs?: number;
    }
  | { readonly kind: 'text'; readonly text: string };

export interface SubagentRunEnded {
  readonly ok: boolean;
  readonly summary: string;
  readonly toolCalls: number;
  readonly durationMs?: number;
  readonly partial?: boolean;
}

export interface SubagentRunState {
  readonly agentId: string;
  readonly agentType: string;
  readonly description?: string;
  readonly startedAt: number;
  readonly turns: number;
  readonly maxTurns?: number;
  readonly toolCalls: number;
  readonly steps: readonly SubagentRunStep[];
  readonly ended?: SubagentRunEnded;
  readonly updatedAt: number;
}

export interface SubagentRunEventInput {
  readonly agentId?: string;
  readonly agentType: string;
  readonly event: SubagentProgressEvent;
}

/** 运行实例的键：优先 agentId（旧宿主没有时回落 agentType） */
export function subagentRunKey(input: { agentId?: string; agentType: string }): string {
  return input.agentId && input.agentId.trim() ? input.agentId.trim() : input.agentType;
}

function pushStep(steps: readonly SubagentRunStep[], step: SubagentRunStep): SubagentRunStep[] {
  const next = [...steps, step];
  return next.length > SUBAGENT_RUN_MAX_STEPS
    ? next.slice(next.length - SUBAGENT_RUN_MAX_STEPS)
    : next;
}

function appendText(steps: readonly SubagentRunStep[], text: string): SubagentRunStep[] {
  if (!text) return [...steps];
  const last = steps[steps.length - 1];
  if (last && last.kind === 'text') {
    const merged = (last.text + text).slice(-SUBAGENT_RUN_MAX_TEXT);
    return [...steps.slice(0, -1), { kind: 'text', text: merged }];
  }
  return pushStep(steps, { kind: 'text', text: text.slice(-SUBAGENT_RUN_MAX_TEXT) });
}

/**
 * 把一条 `subagent_event` 应用到运行状态（不可变，返回新对象）。
 *
 * 幂等性：同一 `tool_end` 重复到达只更新同一条工具步骤。
 */
export function applySubagentRun(
  prev: SubagentRunState | undefined,
  input: SubagentRunEventInput,
): SubagentRunState {
  const now = Date.now();
  const key = subagentRunKey(input);
  const base: SubagentRunState = prev ?? {
    agentId: key,
    agentType: input.agentType,
    startedAt: now,
    turns: 0,
    toolCalls: 0,
    steps: [],
    updatedAt: now,
  };
  const ev = input.event;
  switch (ev.type) {
    case 'subagent_start':
      // v2.8.10 · 同一成员连续接任务：上一轮已结束后再收到 start 时重置本轮过程，
      // 否则轮次/工具数会在详情页里无限累加。
      if (!base.ended) {
        return {
          ...base,
          agentType: ev.agentType || base.agentType,
          description: ev.description || base.description,
          startedAt: ev.startTime || base.startedAt,
          ...(ev.maxTurns !== undefined ? { maxTurns: ev.maxTurns } : {}),
          updatedAt: now,
        };
      }
      return {
        agentId: key,
        agentType: ev.agentType || base.agentType,
        description: ev.description || base.description,
        startedAt: ev.startTime || now,
        turns: 0,
        toolCalls: 0,
        steps: [],
        ...(ev.maxTurns !== undefined ? { maxTurns: ev.maxTurns } : {}),
        updatedAt: now,
      };
    case 'subagent_turn':
      return {
        ...base,
        turns: Math.max(base.turns, ev.turn),
        steps: pushStep(base.steps, { kind: 'turn', turn: ev.turn }),
        updatedAt: now,
      };
    case 'subagent_tool_start':
      return {
        ...base,
        toolCalls: base.toolCalls + 1,
        steps: pushStep(base.steps, { kind: 'tool', toolId: ev.toolId, name: ev.name }),
        updatedAt: now,
      };
    case 'subagent_tool_end': {
      const idx = [...base.steps]
        .map((s, i) => ({ s, i }))
        .reverse()
        .find(({ s }) => s.kind === 'tool' && s.toolId === ev.toolId)?.i;
      if (idx === undefined) {
        return {
          ...base,
          steps: pushStep(base.steps, {
            kind: 'tool',
            toolId: ev.toolId,
            name: ev.name,
            ok: ev.ok,
            ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          }),
          updatedAt: now,
        };
      }
      const steps = [...base.steps];
      steps[idx] = {
        kind: 'tool',
        toolId: ev.toolId,
        name: ev.name,
        ok: ev.ok,
        ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
      };
      return { ...base, steps, updatedAt: now };
    }
    case 'subagent_text':
      return { ...base, steps: appendText(base.steps, ev.text), updatedAt: now };
    case 'subagent_restart':
      // 同轮重试：撤掉已累积的正文尾巴（与 reducer 对卡片的处理一致）
      return {
        ...base,
        steps: base.steps[base.steps.length - 1]?.kind === 'text'
          ? base.steps.slice(0, -1)
          : [...base.steps],
        updatedAt: now,
      };
    case 'subagent_usage':
      return { ...base, updatedAt: now };
    case 'subagent_end':
      return {
        ...base,
        turns: base.turns,
        ended: {
          ok: ev.ok,
          summary: ev.summary,
          toolCalls: ev.toolCalls,
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          ...(ev.partial ? { partial: true } : {}),
        },
        updatedAt: now,
      };
    default:
      return { ...base, updatedAt: now };
  }
}

/**
 * 写入 Map 并按 LRU 淘汰（超过 `SUBAGENT_RUN_KEEP` 时删最旧的）。
 *
 * 原地修改（调用方持有 ref）；返回本次写入的键。
 */
export function upsertSubagentRun(
  map: Map<string, SubagentRunState>,
  input: SubagentRunEventInput,
  keep = SUBAGENT_RUN_KEEP,
): string {
  const key = subagentRunKey(input);
  const next = applySubagentRun(map.get(key), input);
  // 先删再插：让刚更新的条目排到末尾，淘汰时优先丢最久没更新的
  map.delete(key);
  map.set(key, next);
  while (map.size > Math.max(1, keep)) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
  return key;
}

/** 运行状态的一句话摘要（面板头部用） */
export function describeSubagentRun(run: SubagentRunState | undefined): string {
  if (!run) return '';
  const parts: string[] = [];
  parts.push(run.maxTurns ? `第 ${run.turns}/${run.maxTurns} 轮` : `第 ${run.turns} 轮`);
  parts.push(`${run.toolCalls} 次工具`);
  parts.push(
    run.ended
      ? (run.ended.ok ? (run.ended.partial ? '部分完成' : '已完成') : '执行失败')
      : '运行中',
  );
  return parts.join(' · ');
}
