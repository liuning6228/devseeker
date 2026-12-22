/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · runWithProvider 在 context_overflow 且无兜底出口时必须发出 task_end
 *
 * 修复前：
 * - 面板 onEvent 对 same_level_retry（context_overflow）无条件吞掉 task_end(error)；
 * - runWithProvider 的 same_level_retry 分支无压缩重试/无更大窗口 Provider 时什么都不发，
 *   finally 又把 taskLoop 置空 → webview 永远停在 running，Stop 也无效。
 * 修复后：
 * - 仅当确实存在恢复路径（压缩重试 / 更大窗口 Provider / stream_broken 的下一级 Provider）
 *   时才抑制 task_end；否则必须转发错误事件让 UI 收口；
 * - context_overflow 同级压缩重试加上限，防止无限递归。
 *
 * 另回归：PROVIDER.STREAM.BROKEN（点号形式）必须分类为 stream_broken 而非 timeout。
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { __resetConfiguration, __setConfiguration } from 'vscode';
import { DualMindChatPanel } from '../../src/webview/panel.js';
import { __resetProviderRegistryForTest, getProviderRegistry } from '../../src/providers/registry.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import { ToolRegistry } from '../../src/core/tools/registry.js';
import { TokenUsageCalibrator } from '../../src/core/context/token-calibrator.js';
import {
  classifyErrorCode,
  FAILOVER_STRATEGY,
  ErrorCodes,
} from '../../src/core/errors/index.js';
import {
  reducer,
  initialState,
  type AppState,
} from '../../webview-ui/src/state/reducer.js';
import type { TaskEvent } from '../../src/shared/protocol.js';
import { initLogger } from '../../src/infra/logger.js';

beforeAll(() => {
  initLogger({ logDir: path.join(os.tmpdir(), 'dualmind-test-logs'), level: 'error', dev: false });
});

beforeEach(() => {
  __resetProviderRegistryForTest();
  __resetConfiguration();
  __setConfiguration({ 'verification.gate': 'off' });
});

afterEach(() => {
  __resetConfiguration();
  __resetProviderRegistryForTest();
});

class ContextOverflowProvider implements IProvider {
  readonly id = 'fake:llm:L1';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = {
    inputPerMillion: 0,
    outputPerMillion: 0,
    currency: 'CNY',
  };
  calls = 0;

  createMessage(): AsyncIterable<StreamEvent> {
    this.calls += 1;
    return (async function* (): AsyncGenerator<StreamEvent> {
      yield {
        type: 'error',
        error: {
          code: ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW,
          message: 'context length exceeded',
          retryable: false,
        },
      };
      yield { type: 'done', reason: 'error' };
    })();
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }

  async countTokens(): Promise<number> {
    return 0;
  }

  updateApiKey(): void {}
}

function makeFakePanel(posted: any[]) {
  const session = {
    id: 'sess-1',
    createdAt: 1,
    updatedAt: 2,
    title: 't',
    messages: [],
    sessionCost: [],
  };
  const fake: any = {
    taskLoop: null,
    currentSession: session,
    pendingIdentity: undefined,
    pauseRequestedForLoop: undefined,
    loopIdentities: new Map(),
    sessionEventCursors: new Map(),
    pendingCodeHintsHits: 0,
    pendingSelectedCodes: [],
    pendingGitContext: undefined,
    pendingInlineEdit: false,
    planningAwaitingPlan: false,
    debugModeEvidence: false,
    pendingAbort: false,
    eventCoalescer: null,
    lastPromptContext: undefined,
    activeProviderId: undefined,
    toolRegistry: new ToolRegistry(),
    router: { recordFailure() {}, recordSuccess() {} },
    modeManager: { getCurrent: () => 'agent', snapshot: () => ({}) },
    post(msg: any) { posted.push(msg); },
    async buildSystemPrompt() { return 'SYSTEM PROMPT'; },
    getNickname() { return 'DevSeeker'; },
    consumePendingInlineEdit() { return false; },
    async getHookManager() { return undefined; },
    getCheckpointCoordinator() { return undefined; },
    readRequestLimits() { return undefined; },
    readCompactionPolicy() { return {}; },
    getTokenCalibrator() { return new TokenUsageCalibrator(); },
    getTodos() { return []; },
    guardTeamTestCommand() { return null; },
    releaseTeamTestCommand() {},
    isCommToolAllowed() { return true; },
    verificationGraphIndex() { return {}; },
    async getGraphIndex() { return undefined; },
    buildOverflowRetryMessages() { return null; },
    async persistCurrentSession() {},
    beginInflightTask() {},
    mirrorAssistantReplyToLeaderThread() {},
    endInflightTask() {},
    async sedimentTaskContinuity() {},
    async sedimentCollabThreads() {},
    sweepExpiredObligations() {},
    gcCollabMailbox() {},
    finalizeTeamProgress() {},
    capturePlanFromAssistant() {},
    onLoopTurnEnd() {},
    sessionEventCursorKey(sessionId: string, scope: string, ownerId: string) {
      return `${sessionId}\u0000${scope}\u0000${ownerId}`;
    },
    maybeResumeForLeftoverMailbox() { return false; },
    maybeResumeForUnacceptedTeamWork() { return false; },
  };
  fake.installEventCoalescer = (handler: (event: TaskEvent) => void) =>
    (DualMindChatPanel.prototype as any).installEventCoalescer.call(fake, handler);
  return fake;
}

describe('回归 · 错误分类与 task_end 收口', () => {
  it('PROVIDER.STREAM.BROKEN 正确分类为 stream_broken（same_level_retry）', () => {
    expect(classifyErrorCode(ErrorCodes.PROVIDER_STREAM_BROKEN)).toBe('stream_broken');
    expect(FAILOVER_STRATEGY.stream_broken).toBe('same_level_retry');
  });

  it('单级 Provider + context_overflow 无恢复路径 → task_end(error) 必须送达，UI 回到 error 而不是永久 running', async () => {
    const provider = new ContextOverflowProvider();
    getProviderRegistry().register(provider);

    const posted: any[] = [];
    const fake = makeFakePanel(posted);

    await (DualMindChatPanel.prototype as any).runWithProvider.call(
      fake,
      provider,
      'hello',
      [],
      'llm-track',
    );
    fake.eventCoalescer?.dispose?.();

    const events: TaskEvent[] = posted
      .filter((m) => m.type === 'task_event')
      .map((m) => m.event);

    expect(provider.calls).toBe(1);
    expect(events.some((e) => e.type === 'task_start')).toBe(true);
    const end = events.find((e) => e.type === 'task_end');
    expect(end).toMatchObject({
      type: 'task_end',
      reason: 'error',
      errorCode: ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW,
    });
    expect(fake.taskLoop).toBeNull();

    let state: AppState = reducer(initialState, { type: 'USER_SEND', text: 'hello' });
    for (const ev of events) {
      state = reducer(state, { type: 'TASK_EVENT', event: ev });
    }
    expect(state.taskStatus).toBe('error');
  });
});
