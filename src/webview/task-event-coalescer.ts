/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M3-J · TaskEvent 合并 / 节流器
 *
 * 背景：`panel.onEvent` 对每个事件做一次 `webview.postMessage` 序列化，
 * 实测 426 次单事件耗时 80–207ms（`Panel onEvent slow` 日志）。一次回答
 * 常有数百个 `text_delta` + 数十个 `tool_exec_output`，每个都独立 postMessage
 * 会让扩展宿主与 webview 主线程同时拥塞，体感就是"输出卡顿"。
 *
 * 策略：
 * - `text_delta` / `reasoning_delta` / `tool_exec_output` / `tool_args_delta`：16ms 窗口合并
 *   （同一 key 累积文本，只投递一次）；
 * - `usage` / `context_stats`：200ms 节流（usage 按累加求和，不漏计费；
 *   context_stats 取窗口内最新一条）；
 * - 其余事件（状态机 / 工具生命周期 / task_end）：**先 flush 缓冲再直投**，
 *   保证 webview 看到的事件顺序与 loop 发出顺序完全一致。
 *
 * 用法：`onEvent: coalesceTaskEvents((event) => { ...原逻辑... })`。
 * 返回值额外带 `flush()` / `dispose()`，便于测试与销毁。
 */

import type { TaskEvent } from '../shared/protocol.js';

/** 文本类事件（可无损拼接） */
type TextDeltaEvent = Extract<TaskEvent, { type: 'text_delta' }>;
type ReasoningDeltaEvent = Extract<TaskEvent, { type: 'reasoning_delta' }>;
type ToolOutputEvent = Extract<TaskEvent, { type: 'tool_exec_output' }>;
type ToolArgsDeltaEvent = Extract<TaskEvent, { type: 'tool_args_delta' }>;
type BufferedTextEvent = TextDeltaEvent | ReasoningDeltaEvent | ToolOutputEvent | ToolArgsDeltaEvent;

type UsageEvent = Extract<TaskEvent, { type: 'usage' }>;
type ContextStatsEvent = Extract<TaskEvent, { type: 'context_stats' }>;
type SubagentEvent = Extract<TaskEvent, { type: 'subagent_event' }>;
type SubagentUsageEvent = SubagentEvent & {
  progress: Extract<SubagentEvent['progress'], { type: 'subagent_usage' }>;
};

export interface CoalescedTaskEventHandler {
  (event: TaskEvent): void;
  /** 立即投递所有缓冲事件（顺序：文本缓冲按插入序 → usage → context_stats） */
  flush(): void;
  /** 清定时器并 flush（面板销毁 / 会话重置时调用） */
  dispose(): void;
}

export interface TaskEventCoalescerOptions {
  /** 文本合并窗口（ms），默认 16（约一帧） */
  textWindowMs?: number;
  /** 统计事件节流窗口（ms），默认 200 */
  statsWindowMs?: number;
  /** 定时器注入（测试用） */
  schedule?: (fn: () => void, ms: number) => unknown;
  /** 定时器取消注入（测试用） */
  cancel?: (handle: unknown) => void;
}

/**
 * 把 handler 包装成"合并 / 节流"版本。
 *
 * handler 只会收到**已合并**的事件，不会被重入（flush 时直接调用 handler），
 * 因此 handler 内部无需感知合并逻辑。
 */
export function coalesceTaskEvents(
  handler: (event: TaskEvent) => void,
  opts: TaskEventCoalescerOptions = {},
): CoalescedTaskEventHandler {
  const textWindowMs = opts.textWindowMs ?? 16;
  const statsWindowMs = opts.statsWindowMs ?? 200;
  const schedule = opts.schedule ?? ((fn: () => void, ms: number): unknown => {
    const timer = setTimeout(fn, ms);
    // Node 环境不阻塞进程退出；浏览器环境无 unref
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  });
  const cancel = opts.cancel ?? ((handle: unknown): void => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  });

  /** 文本缓冲：key → 合并后事件（Map 保持首次插入顺序） */
  const textBuffer = new Map<string, BufferedTextEvent>();
  /** 统计缓冲：usage 累加、context_stats 取最新 */
  let usage: UsageEvent | undefined;
  let contextStats: ContextStatsEvent | undefined;
  /** 子代理 usage 合并：key = taskId|parentToolCallId|agentId，窗口内累加 */
  const subagentUsageBuffer = new Map<string, SubagentUsageEvent>();

  let textTimer: unknown;
  let statsTimer: unknown;
  let disposed = false;

  const flushText = (): void => {
    if (textTimer !== undefined) {
      cancel(textTimer);
      textTimer = undefined;
    }
    if (textBuffer.size === 0) return;
    const pending = [...textBuffer.values()];
    textBuffer.clear();
    for (const ev of pending) handler(ev);
  };

  const flushStats = (): void => {
    if (statsTimer !== undefined) {
      cancel(statsTimer);
      statsTimer = undefined;
    }
    if (subagentUsageBuffer.size > 0) {
      const pending = [...subagentUsageBuffer.values()];
      subagentUsageBuffer.clear();
      for (const ev of pending) handler(ev);
    }
    if (usage) {
      const ev = usage;
      usage = undefined;
      handler(ev);
    }
    if (contextStats) {
      const ev = contextStats;
      contextStats = undefined;
      handler(ev);
    }
  };

  const flush = (): void => {
    // 顺序必须保持：文本（模型输出）先于统计（其后的 usage）
    flushText();
    flushStats();
  };

  const armText = (): void => {
    if (textTimer === undefined && !disposed) textTimer = schedule(flushText, textWindowMs);
  };
  const armStats = (): void => {
    if (statsTimer === undefined && !disposed) statsTimer = schedule(flushStats, statsWindowMs);
  };

  const push = (event: TaskEvent): void => {
    if (disposed) {
      handler(event);
      return;
    }

    if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
      const prev = textBuffer.get(event.type);
      if (prev && prev.type === event.type) {
        textBuffer.set(event.type, { ...prev, text: prev.text + event.text } as BufferedTextEvent);
      } else {
        textBuffer.set(event.type, event);
      }
      armText();
      return;
    }

    if (event.type === 'tool_exec_output') {
      const key = `tool_exec_output:${event.toolCallId}`;
      const prev = textBuffer.get(key);
      if (prev && prev.type === 'tool_exec_output') {
        textBuffer.set(
          key,
          event.isDelta === true
            ? { ...prev, contentPreview: prev.contentPreview + event.contentPreview }
            : event, // 全量快照覆盖，避免重复拼接
        );
      } else {
        textBuffer.set(key, event);
      }
      armText();
      return;
    }

    // 工具参数也是逐 chunk 增量：大文件写入可达数千次 postMessage，
    // 每个都序列化会让扩展宿主与 webview 主线程同时拥塞（`Panel onEvent slow`）。
    if (event.type === 'tool_args_delta') {
      const key = `tool_args_delta:${event.toolCallId}`;
      const prev = textBuffer.get(key);
      textBuffer.set(
        key,
        prev && prev.type === 'tool_args_delta'
          ? { ...prev, partial: prev.partial + event.partial }
          : event,
      );
      armText();
      return;
    }

    if (event.type === 'subagent_event' && event.progress.type === 'subagent_usage') {
      const key = `${event.taskId}|${event.parentToolCallId}|${event.agentId ?? ''}`;
      const prev = subagentUsageBuffer.get(key);
      if (!prev) {
        subagentUsageBuffer.set(key, event as SubagentUsageEvent);
      } else {
        const prevProgress = prev.progress;
        const evProgress = event.progress;
        const cachedSum =
          prevProgress.cachedTokens !== undefined || evProgress.cachedTokens !== undefined
            ? (prevProgress.cachedTokens ?? 0) + (evProgress.cachedTokens ?? 0)
            : undefined;
        subagentUsageBuffer.set(key, {
          ...prev,
          progress: {
            type: 'subagent_usage',
            promptTokens: prevProgress.promptTokens + evProgress.promptTokens,
            completionTokens: prevProgress.completionTokens + evProgress.completionTokens,
            ...(cachedSum !== undefined ? { cachedTokens: cachedSum } : {}),
          },
        });
      }
      armStats();
      return;
    }

    if (event.type === 'usage') {
      if (!usage) {
        usage = event;
      } else {
        const cachedSum =
          usage.cachedTokens !== undefined || event.cachedTokens !== undefined
            ? (usage.cachedTokens ?? 0) + (event.cachedTokens ?? 0)
            : undefined;
        usage = {
          type: 'usage',
          taskId: event.taskId,
          promptTokens: usage.promptTokens + event.promptTokens,
          completionTokens: usage.completionTokens + event.completionTokens,
          ...(cachedSum !== undefined ? { cachedTokens: cachedSum } : {}),
        };
      }
      armStats();
      return;
    }

    if (event.type === 'context_stats') {
      contextStats = event;
      armStats();
      return;
    }

    // 其它事件：保证顺序 —— 先把缓冲吐完，再直投
    flush();
    handler(event);
  };

  const coalesced = push as CoalescedTaskEventHandler;
  coalesced.flush = flush;
  coalesced.dispose = (): void => {
    flush();
    disposed = true;
  };
  return coalesced;
}
