/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队成员常驻运行时（v2.8.5）
 *
 * 与旧模型（每次任务起一个 runSubagent）的区别：
 * - 每个成员有**一个常驻运行时**，任务进入队列，串行执行，成员上下文跨任务保留；
 * - Leader 通过 `assign_task` 非阻塞投递任务；成员完成后把汇报写回 Leader 邮箱；
 * - 运行中 Leader 的追问由调用方注入（appendSystemNote / 邮箱），在成员下一个轮边界生效。
 *
 * 本模块是纯状态机 + 队列，执行器（execute）由调用方注入，便于单测。
 */

export type MemberRuntimeState = 'idle' | 'running' | 'paused' | 'disposed';

export interface MemberTask {
  readonly id: string;
  readonly prompt: string;
  /** assign = Leader 指派的任务；message = 追问/补充指令 */
  readonly kind: 'assign' | 'message';
  readonly createdAt: number;
}

export interface MemberTaskResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly error?: string;
}

export type MemberTaskExecutor = (task: MemberTask) => Promise<MemberTaskResult>;

export interface MemberRuntimeReport {
  readonly agentId: string;
  readonly displayName: string;
  readonly task: MemberTask;
  readonly result: MemberTaskResult;
}

export interface MemberRuntimeSnapshot {
  readonly agentId: string;
  readonly displayName: string;
  readonly state: MemberRuntimeState;
  readonly queued: number;
  readonly current?: MemberTask;
}

export interface MemberRuntimeOptions {
  readonly agentId: string;
  readonly displayName: string;
  readonly execute: MemberTaskExecutor;
  /**
   * 运行中注入一条指令（Leader 追问/补充）。由调用方接到成员 loop 的
   * `appendSystemNote`，在成员下一个轮边界生效；不打断当前工具调用。
   */
  readonly onSteer?: (text: string) => void;
  readonly onReport?: (report: MemberRuntimeReport) => void;
  readonly onStateChange?: (snapshot: MemberRuntimeSnapshot) => void;
}

interface Deferred {
  readonly resolve: (r: MemberTaskResult) => void;
}

export class MemberRuntime {
  private readonly queue: MemberTask[] = [];
  private readonly deferreds = new Map<string, Deferred>();
  private current?: MemberTask;
  private state: MemberRuntimeState = 'idle';
  /** 运行中收到 pause()：当前任务跑完后进入 paused，不再取新任务 */
  private pauseRequested = false;

  constructor(private readonly opts: MemberRuntimeOptions) {}

  get agentId(): string {
    return this.opts.agentId;
  }

  get displayName(): string {
    return this.opts.displayName;
  }

  snapshot(): MemberRuntimeSnapshot {
    return {
      agentId: this.opts.agentId,
      displayName: this.opts.displayName,
      state: this.state,
      queued: this.queue.length,
      ...(this.current ? { current: this.current } : {}),
    };
  }

  /** 入队（不等待）。paused/disposed 时仍可入队（paused 会等 resume）。 */
  submit(task: MemberTask): boolean {
    if (this.state === 'disposed') return false;
    this.queue.push(task);
    this.notify();
    void this.drain();
    return true;
  }

  /** 入队并等待该任务完成（用于 assign_task(wait=true)）。 */
  submitAndWait(task: MemberTask): Promise<MemberTaskResult> {
    if (this.state === 'disposed') {
      return Promise.resolve({ ok: false, summary: '', error: '成员已销毁' });
    }
    return new Promise<MemberTaskResult>((resolve) => {
      this.deferreds.set(task.id, { resolve });
      this.queue.push(task);
      this.notify();
      void this.drain();
    });
  }

  /** 运行中注入指令（不打断当前工具调用，下一轮生效）。 */
  steer(text: string): boolean {
    if (this.state !== 'running' || !this.current) return false;
    try {
      this.opts.onSteer?.(text);
      return true;
    } catch {
      return false;
    }
  }

  /** 暂停取新任务；运行中的任务允许跑完。 */
  pause(): void {
    if (this.state === 'disposed' || this.state === 'paused') return;
    if (this.state === 'running') {
      this.pauseRequested = true;
    } else {
      this.state = 'paused';
    }
    this.notify();
  }

  /** 恢复取任务。 */
  resume(): void {
    if (this.state === 'disposed') return;
    this.pauseRequested = false;
    if (this.state === 'paused') {
      this.state = 'idle';
      this.notify();
      void this.drain();
    }
  }

  /** 销毁：清空队列并拒绝后续任务（当前任务允许自然结束）。 */
  dispose(): void {
    if (this.state === 'disposed') return;
    this.state = 'disposed';
    for (const [id, d] of this.deferreds) {
      d.resolve({ ok: false, summary: '', error: '成员已销毁' });
      this.deferreds.delete(id);
    }
    this.queue.length = 0;
    this.notify();
  }

  private async drain(): Promise<void> {
    if (this.state !== 'idle') return;
    this.state = 'running';
    this.notify();
    while (this.state === 'running' && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.current = task;
      this.notify();
      let result: MemberTaskResult;
      try {
        result = await this.opts.execute(task);
      } catch (e) {
        result = { ok: false, summary: '', error: e instanceof Error ? e.message : String(e) };
      }
      this.current = undefined;
      const d = this.deferreds.get(task.id);
      if (d) {
        this.deferreds.delete(task.id);
        d.resolve(result);
      }
      try {
        this.opts.onReport?.({
          agentId: this.opts.agentId,
          displayName: this.opts.displayName,
          task,
          result,
        });
      } catch {
        /* 汇报失败不影响队列 */
      }
      if (this.pauseRequested) {
        this.pauseRequested = false;
        this.state = 'paused';
        break;
      }
    }
    if (this.state === 'running') this.state = 'idle';
    this.notify();
  }

  private notify(): void {
    try {
      this.opts.onStateChange?.(this.snapshot());
    } catch {
      /* UI 回调失败不影响运行时 */
    }
  }
}

/** 按成员 id 管理一组常驻运行时。 */
export class MemberRuntimeManager {
  private readonly map = new Map<string, MemberRuntime>();

  ensure(opts: MemberRuntimeOptions): MemberRuntime {
    const existing = this.map.get(opts.agentId);
    if (existing) return existing;
    const rt = new MemberRuntime(opts);
    this.map.set(opts.agentId, rt);
    return rt;
  }

  get(agentId: string): MemberRuntime | undefined {
    return this.map.get(agentId);
  }

  list(): MemberRuntime[] {
    return [...this.map.values()];
  }

  pauseAll(): void {
    for (const rt of this.map.values()) rt.pause();
  }

  resumeAll(): void {
    for (const rt of this.map.values()) rt.resume();
  }

  disposeAll(): void {
    for (const rt of this.map.values()) rt.dispose();
    this.map.clear();
  }
}
