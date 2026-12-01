/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 常驻成员运行时（v2.8.5）单测：队列串行、等待、暂停/恢复、注入、销毁。
 */

import { describe, it, expect } from 'vitest';
import {
  MemberRuntime,
  MemberRuntimeManager,
  type MemberTask,
  type MemberTaskResult,
} from '../../src/core/collab/member-runtime.js';

function mkTask(id: string, prompt = 'do it'): MemberTask {
  return { id, prompt, kind: 'assign', createdAt: Date.now() };
}

async function waitFor(cond: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('MemberRuntime', () => {
  it('runs queued tasks serially and reports each completion', async () => {
    const order: string[] = [];
    const reports: string[] = [];
    const rt = new MemberRuntime({
      agentId: 'm1',
      displayName: 'M',
      execute: async (t): Promise<MemberTaskResult> => {
        order.push(t.id);
        await new Promise((r) => setTimeout(r, 5));
        return { ok: true, summary: `done ${t.id}` };
      },
      onReport: (r) => reports.push(`${r.task.id}:${r.result.summary}`),
    });

    rt.submit(mkTask('a'));
    rt.submit(mkTask('b'));
    expect(rt.snapshot().state).toBe('running');
    await waitFor(() => rt.snapshot().state === 'idle');

    expect(order).toEqual(['a', 'b']);
    expect(reports).toEqual(['a:done a', 'b:done b']);
    expect(rt.snapshot().queued).toBe(0);
  });

  it('submitAndWait resolves with the task result', async () => {
    const rt = new MemberRuntime({
      agentId: 'm1',
      displayName: 'M',
      execute: async (t) => ({ ok: true, summary: `s-${t.id}` }),
    });
    const r = await rt.submitAndWait(mkTask('x'));
    expect(r).toEqual({ ok: true, summary: 's-x' });
  });

  it('pause lets the current task finish, then stops dequeuing until resume', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ran: string[] = [];
    const rt = new MemberRuntime({
      agentId: 'm1',
      displayName: 'M',
      execute: async (t) => {
        ran.push(t.id);
        if (t.id === 'a') await gate;
        return { ok: true, summary: '' };
      },
    });

    rt.submit(mkTask('a'));
    rt.submit(mkTask('b'));
    rt.pause();
    expect(rt.snapshot().state).toBe('running');
    release();
    await waitFor(() => rt.snapshot().state === 'paused');
    expect(ran).toEqual(['a']);
    expect(rt.snapshot().queued).toBe(1);

    rt.resume();
    await waitFor(() => rt.snapshot().state === 'idle');
    expect(ran).toEqual(['a', 'b']);
  });

  it('steer only works while running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const steered: string[] = [];
    const rt = new MemberRuntime({
      agentId: 'm1',
      displayName: 'M',
      onSteer: (text) => steered.push(text),
      execute: async () => {
        await gate;
        return { ok: true, summary: '' };
      },
    });

    expect(rt.steer('too early')).toBe(false);
    rt.submit(mkTask('a'));
    expect(rt.steer('now')).toBe(true);
    release();
    await waitFor(() => rt.snapshot().state === 'idle');
    expect(steered).toEqual(['now']);
    expect(rt.steer('after')).toBe(false);
  });

  it('dispose rejects queued waiters and further submissions', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rt = new MemberRuntime({
      agentId: 'm1',
      displayName: 'M',
      execute: async () => {
        await gate;
        return { ok: true, summary: '' };
      },
    });

    const waiting = rt.submitAndWait(mkTask('b'));
    rt.submit(mkTask('a'));
    rt.dispose();
    const r = await waiting;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('销毁');
    expect(rt.submit(mkTask('c'))).toBe(false);
    release();
  });

  it('manager pauses/resumes/disposes all runtimes', () => {
    const mk = (id: string) =>
      new MemberRuntime({
        agentId: id,
        displayName: id,
        execute: async () => ({ ok: true, summary: '' }),
      });
    const mgr = new MemberRuntimeManager();
    const a = mgr.ensure(mk('a'));
    const b = mgr.ensure(mk('b'));
    expect(mgr.ensure(mk('a'))).toBe(a);

    mgr.pauseAll();
    expect(a.snapshot().state).toBe('paused');
    expect(b.snapshot().state).toBe('paused');
    mgr.resumeAll();
    expect(a.snapshot().state).toBe('idle');
    mgr.disposeAll();
    expect(a.snapshot().state).toBe('disposed');
    expect(mgr.list()).toHaveLength(0);
  });
});
