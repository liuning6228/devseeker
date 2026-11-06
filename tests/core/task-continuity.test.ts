/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 任务连续性记忆测试（v2.1 · 长程记忆）
 *
 * 覆盖：目标摘要、路径压缩、未完成项提取、写入判据、正文/标题/关键词组装、
 * 以及「provider 不支持 / 抛错」时的降级行为。
 */

import { describe, expect, it } from 'vitest';
import {
  buildContinuityContent,
  buildContinuityKeywords,
  buildContinuityTitle,
  CONTENT_MAX,
  extractUnfinished,
  GOAL_MAX,
  MIN_MESSAGES_FOR_CONTINUITY,
  relativizeFiles,
  shouldWriteTaskContinuity,
  summarizeGoal,
  TASK_CONTINUITY_CATEGORY,
  writeTaskContinuity,
  type TaskContinuityInput,
} from '../../src/core/memory/task-continuity.js';

const base: TaskContinuityInput = {
  sessionTitle: '支付模块重构',
  goal: '把支付模块拆成三个服务',
  editedFiles: ['/ws/src/pay/a.ts', '/ws/src/pay/b.ts'],
  finalAssistantText: '已完成拆分，下一步需要补回归测试。',
  messageCount: 12,
  workspaceRoot: '/ws',
};

describe('summarizeGoal', () => {
  it('压成单行', () => {
    expect(summarizeGoal('  拆\n\n支付  模块 ')).toBe('拆 支付 模块');
  });

  it('超长截断', () => {
    const s = summarizeGoal('x'.repeat(GOAL_MAX + 20));
    expect(s.length).toBe(GOAL_MAX + 1);
  });

  it('空输入 → 空串', () => {
    expect(summarizeGoal(undefined)).toBe('');
  });
});

describe('relativizeFiles', () => {
  it('工作区内绝对路径 → 相对路径', () => {
    expect(relativizeFiles(['/ws/src/a.ts'], '/ws')).toEqual(['src/a.ts']);
  });

  it('工作区外路径原样保留', () => {
    expect(relativizeFiles(['/other/x.ts'], '/ws')).toEqual(['/other/x.ts']);
  });

  it('无 workspaceRoot → 原样保留', () => {
    expect(relativizeFiles(['/ws/a.ts'], undefined)).toEqual(['/ws/a.ts']);
  });

  it('末尾带斜杠的 root 也能正确压缩', () => {
    expect(relativizeFiles(['/ws/src/a.ts'], '/ws/')).toEqual(['src/a.ts']);
  });

  it('Windows 分隔符同样处理', () => {
    expect(relativizeFiles(['C:/ws/src/a.ts'], 'C:/ws')).toEqual(['src/a.ts']);
  });
});

describe('extractUnfinished', () => {
  it('识别中文线索', () => {
    expect(extractUnfinished('已完成主体。下一步需要补回归测试。'))
      .toContain('下一步');
  });

  it('识别英文线索（大小写不敏感）', () => {
    expect(extractUnfinished('Done with the core. TODO: add e2e.'))
      .toContain('TODO');
  });

  it('正常收尾 → undefined', () => {
    expect(extractUnfinished('全部完成，测试通过。')).toBeUndefined();
  });

  it('空输入 → undefined', () => {
    expect(extractUnfinished('')).toBeUndefined();
    expect(extractUnfinished(undefined)).toBeUndefined();
  });
});

describe('shouldWriteTaskContinuity', () => {
  it('改过文件 → 写', () => {
    expect(shouldWriteTaskContinuity({ messageCount: 2, editedFileCount: 1 })).toBe(true);
  });

  it('没改文件但轮次够多 → 写', () => {
    expect(
      shouldWriteTaskContinuity({ messageCount: MIN_MESSAGES_FOR_CONTINUITY, editedFileCount: 0 }),
    ).toBe(true);
  });

  it('没改文件且轮次少 → 不写（避免噪声）', () => {
    expect(
      shouldWriteTaskContinuity({ messageCount: MIN_MESSAGES_FOR_CONTINUITY - 1, editedFileCount: 0 }),
    ).toBe(false);
  });
});

describe('buildContinuityTitle', () => {
  it('形如「标题 · 断点」', () => {
    expect(buildContinuityTitle({ sessionTitle: '支付模块重构' })).toBe('支付模块重构 · 断点');
  });

  it('空标题走占位', () => {
    expect(buildContinuityTitle({ sessionTitle: '  ' })).toContain('未命名会话');
  });

  it('超长标题被截断', () => {
    const t = buildContinuityTitle({ sessionTitle: 'x'.repeat(200) });
    expect(t.length).toBeLessThanOrEqual(60);
  });
});

describe('buildContinuityContent', () => {
  it('三段齐全（目标 / 改动 / 未完成）', () => {
    const c = buildContinuityContent(base);
    expect(c).toContain('目标：把支付模块拆成三个服务');
    expect(c).toContain('改动（2）');
    expect(c).toContain('src/pay/a.ts');
    expect(c).toContain('未完成：');
    expect(c).toContain('下一步');
  });

  it('无改动 / 无未完成时写「无」而不是省略行', () => {
    const c = buildContinuityContent({
      ...base, editedFiles: [], finalAssistantText: '全部完成。',
    });
    expect(c).toContain('改动（0）：无');
    expect(c).toContain('未完成：无');
  });

  it('正文不超过 CONTENT_MAX+1', () => {
    const c = buildContinuityContent({
      ...base,
      editedFiles: Array.from({ length: 40 }, (_, i) => `/ws/src/f${i}.ts`),
      goal: 'y'.repeat(500),
    });
    expect(c.length).toBeLessThanOrEqual(CONTENT_MAX + 1);
  });
});

describe('buildContinuityKeywords', () => {
  it('包含改动文件名与目标关键词，且去重', () => {
    const kw = buildContinuityKeywords(base);
    expect(kw.some((k) => k.includes('a.ts'))).toBe(true);
    const lower = kw.map((k) => k.toLowerCase());
    expect(new Set(lower).size).toBe(lower.length);
  });

  it('无文件时仍可从目标提炼', () => {
    const kw = buildContinuityKeywords({ ...base, editedFiles: [] });
    expect(kw.length).toBeGreaterThan(0);
  });
});

describe('writeTaskContinuity', () => {
  it('按系统类别写入，且三字段齐备', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const out = await writeTaskContinuity(
      {
        createSystem: async (input) => {
          calls.push(input as unknown as Record<string, unknown>);
          return { id: 'mem-1' } as never;
        },
      },
      base,
    );
    expect(out).toBeDefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.category).toBe(TASK_CONTINUITY_CATEGORY);
    expect(String(calls[0]!.title)).toContain('断点');
    expect(String(calls[0]!.content)).toContain('目标：');
    expect(Array.isArray(calls[0]!.keywords)).toBe(true);
  });

  it('琐碎任务不写入', async () => {
    let called = 0;
    await writeTaskContinuity(
      { createSystem: async () => { called += 1; return {} as never; } },
      { ...base, editedFiles: [], messageCount: 1, finalAssistantText: '好的' },
    );
    expect(called).toBe(0);
  });

  it('store 缺 createSystem → 跳过不抛错', async () => {
    await expect(writeTaskContinuity({}, base)).resolves.toBeUndefined();
    await expect(writeTaskContinuity(undefined, base)).resolves.toBeUndefined();
  });

  it('createSystem 抛错 → 静默降级（不阻断任务收尾）', async () => {
    const out = await writeTaskContinuity(
      { createSystem: async () => { throw new Error('disk full'); } },
      base,
    );
    expect(out).toBeUndefined();
  });
});
