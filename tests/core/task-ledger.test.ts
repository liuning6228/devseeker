/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { TaskLedger } from '../../src/core/task/task-ledger.js';

const ROOT = '/home/liuning/workspace/DraftPort';

describe('TaskLedger', () => {
  it('记录目标、已读/已改文件与失败命令，并渲染为相对路径', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(1);
    ledger.setObjective('修复 IME 候选框\n位置错误');
    ledger.recordToolOutcome({
      name: 'read_file',
      args: { path: `${ROOT}/src/a.ts` },
      ok: true,
      turn: 1,
    });
    ledger.recordToolOutcome({
      name: 'search_replace',
      args: { path: `${ROOT}/src/a.ts` },
      ok: true,
      turn: 2,
    });
    const failed = {
      name: 'bash',
      args: { command: 'pwd; ls -d /home/liuning/workplace/DraftPort 2>/dev/null' },
      ok: false,
      errorCode: 'TOOL.EXEC.FAILED',
    } as const;
    ledger.recordToolOutcome({ ...failed, turn: 3 });
    ledger.recordToolOutcome({ ...failed, turn: 4 });

    const text = ledger.render();
    expect(text).toContain(`workspace_root: ${ROOT}`);
    expect(text).toContain('objective: 修复 IME 候选框 位置错误');
    expect(text).toContain('files_read: src/a.ts');
    expect(text).toContain('files_edited: src/a.ts');
    expect(text).toContain('TOOL.EXEC.FAILED ×2');
    expect(text.endsWith('</task_state>')).toBe(true);
  });

  it('同一条命令成功后会清除失败记录', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(2);
    const command = 'npm test';
    ledger.recordToolOutcome({
      name: 'bash', args: { command }, ok: false, errorCode: 'EXIT', turn: 1,
    });
    expect(ledger.render()).toContain('failed_calls: npm test');
    ledger.recordToolOutcome({ name: 'bash', args: { command }, ok: true, turn: 2 });
    expect(ledger.render()).not.toContain('failed_calls:');
  });

  it('首轮没有工具结果时不注入，reset 后清空', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(1);
    ledger.setObjective('任务');
    expect(ledger.render()).toBe('');

    ledger.setTurn(2);
    expect(ledger.render()).toContain('<task_state');

    ledger.reset(ROOT);
    expect(ledger.render()).toBe('');
  });

  it('从 todo_write 提取下一步，并在全部完成后清除', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(2);
    ledger.recordToolOutcome({
      name: 'todo_write',
      args: {
        todos: [
          { id: '1', content: '读取入口', status: 'PENDING' },
          { id: '2', content: '修复 IME 候选框', status: 'IN_PROGRESS' },
          { id: '3', content: '跑测试', status: 'COMPLETE' },
        ],
      },
      ok: true,
      turn: 2,
    });
    expect(ledger.render()).toContain('next_step: 修复 IME 候选框');

    ledger.recordToolOutcome({
      name: 'todo_write',
      args: {
        todos: [{ id: '2', content: '修复 IME 候选框', status: 'COMPLETE' }],
      },
      ok: true,
      turn: 3,
    });
    expect(ledger.render()).not.toContain('next_step:');
  });

  it('不同写法的同一命令累计失败次数，并在成功编辑后清零', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(1);
    ledger.recordToolOutcome({
      name: 'bash',
      args: { command: 'pwd; ls -d /home/liuning/workplace/DraftPort 2>/dev/null' },
      ok: false,
      errorCode: 'EXIT',
      turn: 1,
    });
    ledger.recordToolOutcome({
      name: 'bash',
      args: { command: 'pwd && ls -d /home/liuning/workplace/DraftPort 2>&1' },
      ok: false,
      errorCode: 'EXIT',
      turn: 2,
    });
    expect(ledger.getFailureCount('pwd && ls -d /home/liuning/workplace/DraftPort 2>&1')).toBe(2);
    ledger.clearFailures();
    expect(ledger.getFailureCount('pwd; ls -d /home/liuning/workplace/DraftPort')).toBe(0);
  });

  it('渲染体积受 1KB 上限约束', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(2);
    for (let i = 0; i < 200; i++) {
      ledger.recordToolOutcome({
        name: 'read_file',
        args: { path: `${ROOT}/src/very/long/directory/file-${i}.ts` },
        ok: true,
        turn: i,
      });
      ledger.recordToolOutcome({
        name: 'bash',
        args: { command: `echo failure-${i}` },
        ok: false,
        errorCode: 'EXIT',
        turn: i,
      });
    }
    expect(Buffer.byteLength(ledger.render(), 'utf8')).toBeLessThanOrEqual(1000);
  });

  it('WP-08 · 提取约束、证据、assistant 笔记并保持 1KB 上限', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(2);
    ledger.setObjective('实现多文件编辑');
    ledger.setConstraintsFromInput('必须保持向后兼容\n不要修改测试文件。另外随便说点无关的。');
    ledger.recordToolOutcome({
      name: 'read_file',
      args: { file_path: `${ROOT}/src/a.ts`, start_line: 10, end_line: 30 },
      ok: true,
      turn: 2,
    });
    ledger.recordToolOutcome({
      name: 'apply_patch',
      args: {
        patch: [
          '*** Begin Patch',
          '*** Update File: src/a.ts',
          '@@',
          '-a',
          '+b',
          '*** Update File: src/b.ts',
          '@@',
          '-c',
          '+d',
          '*** End Patch',
        ].join('\n'),
      },
      ok: true,
      turn: 3,
    });
    ledger.recordAssistantText([
      '- 假设: 现有调用方均使用 ESM 导入',
      '- 决定: 采用单事务写入配置',
      '- 待确认: 是否需要兼容旧配置文件',
      '普通正文不会被提取',
    ].join('\n'));

    const text = ledger.render();
    expect(text).toContain('constraints:');
    expect(text).toContain('必须保持向后兼容');
    expect(text).not.toContain('随便说点无关的');
    expect(text).toContain('evidence: src/a.ts#L10-L30');
    expect(text).toContain('assumptions:');
    expect(text).toContain('decisions:');
    expect(text).toContain('open_questions:');
    expect(text).toContain('files_edited:');
    expect(text).toContain('src/a.ts');
    expect(text).toContain('src/b.ts');

    // 大量字段仍受 1KB 限制
    for (let i = 0; i < 50; i++) ledger.addConstraint(`禁止修改模块-${i} 的任何公开接口`);
    expect(Buffer.byteLength(ledger.render(), 'utf8')).toBeLessThanOrEqual(1000);
  });

  it('CJK 最坏情况仍不超过 1KB，且最早约束不会因数量上限被挤掉', () => {
    const ledger = new TaskLedger(ROOT);
    ledger.setTurn(3);
    ledger.setObjective('务必保证登录流程在移动端的兼容性与安全性，并保留所有既有接口行为不变。');
    ledger.setConstraintsFromInput([
      '必须保持 API 兼容',
      '不要修改测试文件',
      '禁止引入新的运行时依赖',
      '仅改动登录相关模块',
      '注意兼容旧配置',
      '第六条约束不应挤掉第一条',
    ].join('\n'));
    for (let i = 0; i < 12; i++) {
      ledger.addEvidence(`src/非常长的中文目录/模块-${i}.ts`, 1, 200);
      ledger.addAssumption(`假设 ${i}：现有调用方都使用 ESM 导入并依赖旧配置字段`);
      ledger.addDecision(`决定 ${i}：采用单事务写入配置的同时保留旧字段回退逻辑`);
      ledger.addOpenQuestion(`待确认 ${i}：是否需要迁移历史配置文件并通知所有调用方`);
      ledger.recordToolOutcome({
        name: 'read_file',
        args: { file_path: `${ROOT}/src/非常长的中文目录/模块-${i}.ts` },
        ok: true,
        turn: 2,
      });
    }
    const text = ledger.render();
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1000);
    expect(text.startsWith('<task_state')).toBe(true);
    expect(text.endsWith('</task_state>')).toBe(true);
    // 最早的用户硬约束不能被后续约束挤掉
    expect(text).toContain('必须保持 API 兼容');
  });
});
