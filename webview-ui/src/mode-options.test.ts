/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  COLLAB_SCOPE_OPTIONS,
  canPickCollabScope,
  collabScopeHint,
  isOrgTabAvailable,
  normalizeCollabScope,
  resolveWorkModeOptions,
} from './mode-options';

/** 宿主 `ALL_MODES` 的真实标签（`src/core/modes/index.ts`） */
const HOST_MODES = [
  { id: 'agent', label: '智能体', description: '' },
  { id: 'plan', label: '规划师', description: '' },
  { id: 'debug', label: '调试专家', description: '' },
  { id: 'ask', label: '智能问答', description: '' },
];

describe('resolveWorkModeOptions（工作模式四选项）', () => {
  it('原样透传宿主下发的四模式，顺序与标签不变', () => {
    const opts = resolveWorkModeOptions(HOST_MODES);
    expect(opts.map((o) => o.id)).toEqual(['agent', 'plan', 'debug', 'ask']);
    expect(opts.map((o) => o.label)).toEqual(['智能体', '规划师', '调试专家', '智能问答']);
  });

  it('列表为空时兜底为单个「智能体」，不渲染空下拉', () => {
    expect(resolveWorkModeOptions([])).toEqual([{ id: 'agent', label: '智能体' }]);
  });

  it('未收到 mode_status 时同样兜底', () => {
    expect(resolveWorkModeOptions(undefined)).toEqual([{ id: 'agent', label: '智能体' }]);
  });

  it('不返回宿主原始对象的引用（避免上层误改）', () => {
    const src = [{ id: 'agent', label: '智能体' }];
    const opts = resolveWorkModeOptions(src);
    expect(opts[0]).not.toBe(src[0]);
  });
});

describe('canPickCollabScope（协作规模仅在智能体模式可见）', () => {
  it('开关打开 + 智能体 → 可见', () => {
    expect(canPickCollabScope(true, 'agent')).toBe(true);
  });

  it('开关关闭时任何模式都不可见（契约 C8：关闭态零变化）', () => {
    for (const m of ['agent', 'plan', 'debug', 'ask']) {
      expect(canPickCollabScope(false, m), m).toBe(false);
    }
  });

  it('规划师/调试专家/智能问答都不派活，故不可见', () => {
    for (const m of ['plan', 'debug', 'ask']) {
      expect(canPickCollabScope(true, m), m).toBe(false);
    }
  });
});

describe('normalizeCollabScope（回归：不再以 expert 兜底）', () => {
  it('未设置 → off（不是 v2.0 的 expert）', () => {
    expect(normalizeCollabScope(undefined)).toBe('off');
  });

  it('v2.0 遗留的 qa 视为 off（只读语义已由工作模式 ask 承载）', () => {
    expect(normalizeCollabScope('qa')).toBe('off');
  });

  it('非法值 → off', () => {
    for (const v of ['', 'expert2', 'TEAM', 'none']) {
      expect(normalizeCollabScope(v), v).toBe('off');
    }
  });

  it('合法值原样保留', () => {
    expect(normalizeCollabScope('off')).toBe('off');
    expect(normalizeCollabScope('expert')).toBe('expert');
    expect(normalizeCollabScope('team')).toBe('team');
  });
});

describe('isOrgTabAvailable（侧栏组织架构 Tab）', () => {
  it('智能问答不显示组织架构（FR-6.1.2）', () => {
    expect(isOrgTabAvailable('ask')).toBe(false);
  });

  it('其余模式显示', () => {
    for (const m of ['agent', 'plan', 'debug']) {
      expect(isOrgTabAvailable(m), m).toBe(true);
    }
  });

  it('未知模式按显示处理（不因缺数据而隐藏入口）', () => {
    expect(isOrgTabAvailable('whatever')).toBe(true);
  });
});

describe('COLLAB_SCOPE_OPTIONS', () => {
  it('三档且顺序为 off → expert → team', () => {
    expect(COLLAB_SCOPE_OPTIONS.map((o) => o.id)).toEqual(['off', 'expert', 'team']);
  });

  it('每档都有中文标签与说明', () => {
    for (const o of COLLAB_SCOPE_OPTIONS) {
      expect(o.label.length, o.id).toBeGreaterThan(0);
      expect(o.hint.length, o.id).toBeGreaterThan(0);
    }
  });

  it('hint 互不重复', () => {
    const hints = COLLAB_SCOPE_OPTIONS.map((o) => o.hint);
    expect(new Set(hints).size).toBe(hints.length);
  });

  it('collabScopeHint 缺省落到 off', () => {
    const offHint = COLLAB_SCOPE_OPTIONS[0]!.hint;
    expect(collabScopeHint(undefined)).toBe(offHint);
    expect(collabScopeHint('team')).not.toBe(offHint);
  });
});
