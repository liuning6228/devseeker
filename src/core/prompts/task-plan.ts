/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 计划常驻（M5-U3）。
 *
 * 问题：todo 列表只活在 UI 与 `stale_todo` 提醒里，system prompt 中没有计划。
 * 长任务跑到第 15 轮时，模型既不知道自己做到哪一步，也不知道还剩什么，
 * 典型表现是重复已完成步骤、忘记用户第 1 轮才说过的约束。
 *
 * 方案：每轮 `send` 由当前 todos 生成 `<task_plan>` 注入 L3（每轮可变、不参与前缀缓存）。
 * 只呈现**结构**（已完成/进行中/下一步）与当前焦点，不复述 todo 原文细节。
 *
 * 约束：
 * - 空计划不注入（零 token 开销）；
 * - 每段有条目上限，避免超长计划把 L3 撑爆；
 * - 纯函数，输入相同则输出字节级一致（便于断言与缓存分析）。
 */

/** 与 todo_write 工具 / UI 的 TodoItem 结构对齐（结构化类型，避免跨层依赖） */
export interface PlanTodo {
  content: string;
  status: string;
}

export interface TaskPlanBlockOptions {
  /** 已完成最多展示几条（默认 8，超出折叠为 “+N more”） */
  maxDone?: number;
  /** 待办最多展示几条（默认 8） */
  maxPending?: number;
}

// todo 工具用的是大写枚举（PENDING/IN_PROGRESS/COMPLETE/CANCELLED），
// 外部调用方可能传小写字符串，两种都认。
const STATUS_DONE = new Set(['COMPLETE', 'CANCELLED', 'completed', 'done', 'cancelled', 'canceled']);
const STATUS_ACTIVE = new Set(['IN_PROGRESS', 'in_progress', 'in-progress', 'active', 'doing']);

/**
 * 生成 `<task_plan>` 块。
 *
 * 输出形态：
 * ```
 * <task_plan progress="3/7">
 * [done]
 * - [x] 读取 provider 注册表
 * [current]
 * - [>] 修复工具档位过滤
 * [next]
 * - [ ] 补白盒用例
 * </task_plan>
 * （对照本计划推进：不要重做已完成项；当前焦点是「修复工具档位过滤」。）
 * ```
 */
export function buildTaskPlanBlock(
  todos: readonly PlanTodo[] | undefined,
  opts: TaskPlanBlockOptions = {},
): string {
  if (!todos || todos.length === 0) return '';

  const maxDone = opts.maxDone ?? 8;
  const maxPending = opts.maxPending ?? 8;

  const done = todos.filter((t) => STATUS_DONE.has(t.status));
  const active = todos.filter((t) => STATUS_ACTIVE.has(t.status));
  const pending = todos.filter((t) => !STATUS_DONE.has(t.status) && !STATUS_ACTIVE.has(t.status));

  const lines: string[] = [`<task_plan progress="${done.length}/${todos.length}">`];

  const pushSection = (title: string, items: readonly PlanTodo[], mark: string, max: number): void => {
    if (items.length === 0) return;
    lines.push(`[${title}]`);
    for (const item of items.slice(0, max)) {
      lines.push(`- ${mark} ${item.content.trim()}`);
    }
    if (items.length > max) {
      lines.push(`- …另有 ${items.length - max} 条同类待办（见 todo_write 完整列表）`);
    }
  };

  pushSection('done', done, '[x]', maxDone);
  pushSection('current', active, '[>]', 3);
  pushSection('next', pending, '[ ]', maxPending);
  lines.push('</task_plan>');

  // 焦点提示：优先进行中，其次第一条未完成
  const focus = active[0] ?? pending[0];
  if (focus) {
    lines.push(`（对照本计划推进：不要重做已完成项；当前焦点是「${focus.content.trim()}」。）`);
  } else {
    lines.push('（本计划已全部完成：收尾前请确认验证结论，再给出总结。）');
  }

  return lines.join('\n');
}

/** 未完成待办数（收尾提示用，M5-U7） */
export function countOpenTodos(todos: readonly PlanTodo[] | undefined): number {
  if (!todos) return 0;
  return todos.filter((t) => !STATUS_DONE.has(t.status)).length;
}
