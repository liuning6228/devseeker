/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { GroupRenameTool } from '../../src/core/tools/group_rename.js';

describe('GroupRenameTool（AC-3.4.2）', () => {
  const okDeps = {
    onRenameGroup: ({ groupId, newName }: { groupId: string; newName: string }) => ({
      oldName: '旧群名',
      newName,
      threadKey: `group--${groupId}`,
    }),
  };

  it('正常改名 → ok + 返回新旧群名', async () => {
    const tool = new GroupRenameTool(okDeps);
    const res = await tool.execute({ groupId: 'g-1', newName: '新群名' }, {} as any);
    expect(res.ok).toBe(true);
    expect(res.content).toContain('旧群名');
    expect(res.content).toContain('新群名');
    expect(res.content).toContain('threadKey');
  });

  it('自动去 # 前缀', async () => {
    let received = '';
    const tool = new GroupRenameTool({
      onRenameGroup: ({ newName }) => { received = newName; return null; },
    });
    await tool.execute({ groupId: 'g-1', newName: '#开发组' }, {} as any);
    expect(received).toBe('开发组');
  });

  it('groupId 为空 → 报错', async () => {
    const tool = new GroupRenameTool(okDeps);
    const res = await tool.execute({ groupId: '', newName: '新群名' }, {} as any);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('groupId');
  });

  it('newName 为空 → 报错', async () => {
    const tool = new GroupRenameTool(okDeps);
    const res = await tool.execute({ groupId: 'g-1', newName: '' }, {} as any);
    expect(res.ok).toBe(false);
  });

  it('newName 超 30 字 → 报错', async () => {
    const tool = new GroupRenameTool(okDeps);
    const res = await tool.execute({ groupId: 'g-1', newName: 'x'.repeat(31) }, {} as any);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('30');
  });

  it('deps 返回 null → 报错（群不存在）', async () => {
    const tool = new GroupRenameTool({ onRenameGroup: () => null });
    const res = await tool.execute({ groupId: 'no-such', newName: '新名' }, {} as any);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('不存在');
  });

  it('参数非对象 → 报错', async () => {
    const tool = new GroupRenameTool(okDeps);
    const res = await tool.execute(null as any, {} as any);
    expect(res.ok).toBe(false);
  });

  it('safetyLevel 为 network', () => {
    const tool = new GroupRenameTool(okDeps);
    expect(tool.safetyLevel).toBe('network');
  });
});
