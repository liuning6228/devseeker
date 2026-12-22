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
  /**
   * 完成结果投递方式：
   * - parent（默认）：写回 Leader 邮箱并唤醒，适合非阻塞派发；
   * - caller：只写线程记录，结果由调用方（wait=true / send_message）直接收取，
   *   不再重复入邮箱，避免 Leader 被同一结果唤醒两次。
   */
  readonly delivery?: 'parent' | 'caller';
  /** 依赖的任务 id（仅用于 UI/日志；执行前由宿主按任务板校验）。 */
  readonly blockedBy?: readonly string[];
  /** 任务契约（workstream/acceptance/interfaces/testCommand 等）。 */
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface MemberTaskResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly error?: string;
  /** v3.4.0 · Leader 主动中断（区别于执行失败） */
  readonly interrupted?: boolean;
  /** v3.4.0 · 中断后的落盘状态：failed 或 in_review（接管验收） */
  readonly interruptedState?: 'failed' | 'in_review';
  /** v3.9.3 · 成员暂停等待 Leader 澄清时提前释放同步等待（任务仍在后台等待答复） */
  readonly needsClarification?: boolean;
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
  /** 当前任务开始时间（健康监督：运行时长） */
  readonly currentStartedAt?: number;
  /** 最近一次任务结束时间 */
  readonly lastFinishedAt?: number;
  /** 最近一次工具/轮次活动时间（健康监督：无进展判断） */
  readonly lastEventAt?: number;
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
  /**
   * 中断当前任务（Leader 的 interrupt_agent）。调用方应触发底层 loop.abort()；
   * 当前任务会以中断结果结算（默认 failed，disposition=review 时可落 in_review），
   * 队列中的后续任务保留。
   */
  readonly onInterrupt?: (reason?: string, disposition?: 'fail' | 'review') => void;
  readonly onReport?: (report: MemberRuntimeReport) => void;
  readonly onStateChange?: (snapshot: MemberRuntimeSnapshot) => void;
  /**
   * v3.6.3 · 单任务硬超时（毫秒）。到期触发 onInterrupt 并 abort 当前 loop；
   * 0/undefined 表示不限制。
   */
  readonly taskTimeoutMs?: number;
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
  /** 已请求中断的当前任务 id（防止重复 abort/重复回调） */
  private interruptedTaskId?: string;
  /**
   * v3.9.3 · 已被提前释放的 caller 等待（任务仍在跑，完成后改为 parent 汇报）。
   * 用于打破 Leader 阻塞等待 ↔ 成员 request_clarification 的死锁。
   */
  private readonly detachedWaiters = new Set<string>();
  /** 健康监督：当前任务开始时间 / 最近结束时间 */
  private currentStartedAt?: number;
  private lastFinishedAt?: number;
  private lastEventAt?: number;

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
      ...(this.currentStartedAt !== undefined ? { currentStartedAt: this.currentStartedAt } : {}),
      ...(this.lastFinishedAt !== undefined ? { lastFinishedAt: this.lastFinishedAt } : {}),
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
    };
  }

  /** 记录一次工具/轮次活动（健康监督用；高频调用不做 notify）。 */
  noteActivity(now = Date.now()): void {
    this.lastEventAt = now;
  }

  /** 当前任务或队列里是否已有该 taskId（恢复/依赖释放时防重复提交）。 */
  has(taskId: string): boolean {
    return this.current?.id === taskId || this.queue.some((t) => t.id === taskId);
  }

  /** 没有运行中任务且队列为空。 */
  isIdle(): boolean {
    return this.state === 'idle' && this.queue.length === 0;
  }

  /** 等待空闲（Leader 的 wait_agent drainAll 用）；超时/取消返回 false。 */
  async waitForIdle(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.isIdle()) return true;
    return new Promise<boolean>((resolve) => {
      const startedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (idle: boolean): void => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(idle);
      };
      const onAbort = (): void => finish(false);
      const tick = (): void => {
        if (signal?.aborted) return finish(false);
        if (this.isIdle()) return finish(true);
        if (Date.now() - startedAt >= timeoutMs) return finish(false);
        timer = setTimeout(tick, 50);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      tick();
    });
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

  /**
   * v3.9.3 · 提前释放 `submitAndWait` 的调用方（不结束任务）。
   *
   * 场景：Leader 正阻塞在 assign_task(wait=true)/send_message resume，成员发起
   * request_clarification 需要 Leader 答复——若等待不释放，双方互相等待直到澄清超时。
   * 释放后等待方立刻拿到 needsClarification 结果，任务保留在后台等待答复；
   * 之后任务真正完成时按 parent 方式汇报给 Leader 邮箱，不会丢失结果。
   */
  detachWaiter(taskId: string, result: MemberTaskResult): boolean {
    const d = this.deferreds.get(taskId);
    if (!d) return false;
    this.deferreds.delete(taskId);
    this.detachedWaiters.add(taskId);
    d.resolve(result);
    return true;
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

  /**
   * 中断当前任务（比如 Leader 发现方向错了）。只停止当前轮次，队列保留。
   * 底层执行器应响应 onInterrupt 并 abort 当前 loop。
   *
   * disposition=review 表示“工作已落地、Leader 接管验收”，由执行器决定是否
   * 以 in_review 结算；默认 fail 保持原有语义。
   */
  interrupt(reason?: string, disposition: 'fail' | 'review' = 'fail'): boolean {
    if (this.state !== 'running' || !this.current) return false;
    if (this.interruptedTaskId === this.current.id) return false;
    try {
      this.opts.onInterrupt?.(reason, disposition);
      this.interruptedTaskId = this.current.id;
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
    this.detachedWaiters.clear();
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
      this.currentStartedAt = Date.now();
      this.lastEventAt = this.currentStartedAt;
      this.interruptedTaskId = undefined;
      this.notify();
      let result: MemberTaskResult;
      const timeoutMs = this.opts.taskTimeoutMs ?? 0;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          // 任务可能在定时器触发前刚结算；此时不能再打断下一条任务。
          if (this.current?.id !== task.id) return;
          const reason = `任务执行超时（${Math.ceil(timeoutMs / 60_000)} 分钟），已请求停止。`;
          try {
            this.opts.onInterrupt?.(reason, 'fail');
          } catch {
            /* 中断回调失败不阻断结算 */
          }
        }, timeoutMs);
      }
      try {
        result = await this.opts.execute(task);
      } catch (e) {
        result = { ok: false, summary: '', error: e instanceof Error ? e.message : String(e) };
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      }
      this.current = undefined;
      this.currentStartedAt = undefined;
      this.lastFinishedAt = Date.now();
      const detached = this.detachedWaiters.delete(task.id);
      const d = this.deferreds.get(task.id);
      if (d) {
        this.deferreds.delete(task.id);
        d.resolve(result);
      }
      try {
        this.opts.onReport?.({
          agentId: this.opts.agentId,
          displayName: this.opts.displayName,
          // 等待方已提前释放：最终结果改走 parent 汇报，避免 callerDelivery 把结果吞掉
          task: detached && task.delivery === 'caller' ? { ...task, delivery: 'parent' } : task,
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

  /** 中断指定成员当前任务；返回是否确有任务被中断。 */
  interrupt(agentId: string, reason?: string, disposition: 'fail' | 'review' = 'fail'): boolean {
    return this.map.get(agentId)?.interrupt(reason, disposition) ?? false;
  }

  /** 该成员的运行时是否仍有任务（running/queued）。没有运行时视为空闲。 */
  hasPending(agentId: string): boolean {
    const rt = this.map.get(agentId);
    return rt ? !rt.isIdle() : false;
  }

  /** 所有成员是否都空闲（没有运行时视为空闲）。 */
  allIdle(): boolean {
    return [...this.map.values()].every((rt) => rt.isIdle());
  }

  pauseAll(): void {
    for (const rt of this.map.values()) rt.pause();
  }

  resumeAll(): void {
    for (const rt of this.map.values()) rt.resume();
  }

  /**
   * 销毁并移除单个成员的运行时。
   *
   * v2.8.8 · 成员的写作用域或 AGENT.md 定义变化后，需要丢弃旧 TaskLoop
   * （它捕获了旧的 systemPrompt / writeScope），下次 assign_task 按新定义重建。
   */
  dispose(agentId: string): boolean {
    const rt = this.map.get(agentId);
    if (!rt) return false;
    rt.dispose();
    this.map.delete(agentId);
    return true;
  }

  disposeAll(): void {
    for (const rt of this.map.values()) rt.dispose();
    this.map.clear();
  }
}
