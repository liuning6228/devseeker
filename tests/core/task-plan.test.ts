/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-U3 白盒 · `<task_plan>` 计划常驻。
 *
 * 守的行为：
 * - 空计划 → 空串（零 token）；
 * - 状态分开识别（大写枚举与小写双兼容）；
 * - progress 计数正确、焦点提示指向进行中的那一条；
 * - 超长计划折叠，不把 L3 撑爆；
 * - 输入相同 ⇒ 输出字节级一致（可缓存、可断言）。
 */

import { describe, it, expect } from 'vitest';
import { buildTaskPlanBlock, countOpenTodos, type PlanTodo } from '../../src/core/prompts/task-plan.js';

const todos: PlanTodo[] = [
  { content: '读取 provider 注册表', status: 'COMPLETE' },
  { content: '修复工具档位过滤', status: 'IN_PROGRESS' },
  { content: '补白盒用例', status: 'PENDING' },
  { content: '更新 ROADMAP', status: 'PENDING' },
];

describe('buildTaskPlanBlock', () => {
  it('空计划 / undefined → 空串', () => {
    expect(buildTaskPlanBlock([])).toBe('');
    expect(buildTaskPlanBlock(undefined)).toBe('');
  });

  it('输出完成 / 进行中 / 下一步三段，progress 为 done/total', () => {
    const text = buildTaskPlanBlock(todos);
    expect(text).toContain('<task_plan progress="1/4">');
    expect(text).toContain('[done]');
    expect(text).toContain('- [x] 读取 provider 注册表');
    expect(text).toContain('[current]');
    expect(text).toContain('- [>] 修复工具档位过滤');
    expect(text).toContain('[next]');
    expect(text).toContain('- [ ] 补白盒用例');
    expect(text).toContain('</task_plan>');
  });

  it('焦点提示优先指向进行中的项', () => {
    const text = buildTaskPlanBlock(todos);
    expect(text).toContain('当前焦点是「修复工具档位过滤」');
  });

  it('没有进行中项时，焦点落到第一条未完成', () => {
    const text = buildTaskPlanBlock([
      { content: 'a', status: 'COMPLETE' },
      { content: 'b', status: 'PENDING' },
    ]);
    expect(text).toContain('当前焦点是「b」');
  });

  it('全部完成时给出收尾提示（不再报焦点）', () => {
    const text = buildTaskPlanBlock([
      { content: 'a', status: 'COMPLETE' },
      { content: 'b', status: 'CANCELLED' },
    ]);
    expect(text).toContain('progress="2/2"');
    expect(text).toContain('本计划已全部完成');
  });

  it('兼容小写状态（外部调用方可能传 completed/doing）', () => {
    const text = buildTaskPlanBlock([
      { content: 'x', status: 'completed' },
      { content: 'y', status: 'doing' },
    ]);
    expect(text).toContain('progress="1/2"');
    expect(text).toContain('[>] y');
  });

  it('超长计划折叠为“另有 N 条”，避免 L3 爆量', () => {
    const many: PlanTodo[] = Array.from({ length: 12 }, (_, i) => ({
      content: `task-${i}`,
      status: 'PENDING',
    }));
    const text = buildTaskPlanBlock(many, { maxPending: 8 });
    expect(text).toContain('另有 4 条同类待办');
    expect(text.split('\n').filter((l) => l.startsWith('- [ ]')).length).toBe(8);
  });

  it('纯函数：同输入输出字节级一致', () => {
    expect(buildTaskPlanBlock(todos)).toBe(buildTaskPlanBlock(todos));
  });
});

describe('countOpenTodos', () => {
  it('只数未完成（COMPLETE / CANCELLED 之外）', () => {
    expect(countOpenTodos(todos)).toBe(3);
    expect(countOpenTodos([{ content: 'a', status: 'COMPLETE' }])).toBe(0);
    expect(countOpenTodos(undefined)).toBe(0);
  });
});
