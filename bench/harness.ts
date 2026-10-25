/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-A · 基准运行器（Harness Bench Runner）
 *
 * 用脚本化 Provider + 桩工具确定性驱动 TaskLoop，采集 **上行请求字节层面** 的指标。
 * 之所以不调真模型：这些指标（system 抖动、前缀可复用率）完全由 Harness 决定，
 * 可重复、可进 CI、不需要 API key；模型质量差异由 `docs/BENCH.md` 的人工列承担。
 *
 * 指标口径：
 * - `turns`                 实际 LLM 调用次数（= provider.calls.length）
 * - `toolCalls`             工具调用总数
 * - `toolRounds`            含 ≥1 次工具调用的轮次数（串行往返数）
 * - `promptBytesTotal`      Σ 每轮上行 messages 序列化字节（含 system）
 * - `systemByteChurnTotal`  Σ 相邻两轮 system 的字节变化量（C1 的直接度量，理想值 0）
 * - `systemByteChurnPerTurn` 上式 / (turns-1)
 * - `cacheablePrefixRatio`  相邻两轮"逐条消息对齐"的最长公共前缀占比均值
 *                            （system 被改写 → 首条即断裂 → 比值骤降）
 * - `historyPeak`           history 消息条数峰值
 * - `compressionLevelPeak`  触发过的最高压缩级别
 * - `repeatBlocked`         重复调用被机械防护拦下的次数
 * - `editContextPlacements` `<edit_context>` 落在 system / tool 尾部 / user 各自的次数
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

import { TaskLoop } from '../src/core/task/loop.js';
import { ToolRegistry, type ITool, type ToolResult } from '../src/core/tools/index.js';
import type { TaskEvent } from '../src/core/task/events.js';
import type { IProvider } from '../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Message,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../src/providers/types.js';
import { initLogger } from '../src/infra/logger.js';
import type { BenchTaskSpec } from './tasks.js';

// ─────────── 指标形状 ───────────

export interface BenchTaskMetrics {
  id: string;
  label: string;
  category: string;
  turns: number;
  toolCalls: number;
  toolRounds: number;
  promptBytesTotal: number;
  systemBytesFirst: number;
  systemByteChurnTotal: number;
  systemByteChurnPerTurn: number;
  cacheablePrefixRatio: number;
  historyPeak: number;
  compressionLevelPeak: 'none' | 'light' | 'medium' | 'heavy';
  repeatBlocked: number;
  editContextInSystem: number;
  editContextInToolTail: number;
  editContextInUser: number;
  steeringQueued: number;
  steeringApplied: number;
}

export interface BenchRunResult {
  metrics: BenchTaskMetrics;
  /** 每轮上行 messages 的序列化快照（差值排查用，仅 --debug 落盘） */
  calls: CreateMessageOptions[];
  events: TaskEvent[];
}

// ─────────── 脚本化 Provider ───────────

/**
 * 与 `tests/core/task-loop.test.ts` 的 ScriptedProvider 同型，
 * 额外：按真实字节量合成 usage，使 promptTokens 与字节口径自洽。
 */
class BenchScriptedProvider implements IProvider {
  readonly id = 'bench-fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 128_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  private readonly scripts: StreamEvent[][];
  readonly calls: CreateMessageOptions[] = [];

  constructor(scripts: StreamEvent[][]) {
    this.scripts = scripts;
  }

  async *createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    this.calls.push(options);
    const events = this.scripts.shift() ?? [{ type: 'done', reason: 'stop' }];
    const promptBytes = Buffer.byteLength(JSON.stringify(options.messages), 'utf8');
    for (const ev of events) {
      if (ev.type === 'done') {
        yield {
          type: 'usage',
          promptTokens: Math.ceil(promptBytes / 4),
          completionTokens: 120,
        };
      }
      yield ev;
    }
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }

  updateApiKey(): void {
    /* bench provider 无 key 池 */
  }

  async countTokens(): Promise<number> {
    return 0;
  }
}

// ─────────── 桩工具 ───────────

/** 固定长度返回值：字节数必须在多次运行间稳定，否则 bench 失去可比性。 */
const PAD = 'x'.repeat(240);

function makeStubTool(name: string, safetyLevel: ITool['safetyLevel']): ITool<Record<string, unknown>, ToolResult> {
  return {
    name,
    description: `bench stub tool: ${name}`,
    parameters: { type: 'object', properties: {} },
    safetyLevel,
    async execute(): Promise<ToolResult> {
      return { ok: true, content: `${name} ok\n${PAD}` };
    },
  };
}

function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const [name, level] of [
    ['read_file', 'read_only'],
    ['grep_code', 'read_only'],
    ['search_codebase', 'read_only'],
    ['glob', 'read_only'],
    ['todo_write', 'workspace_write'],
    ['write_file', 'workspace_write'],
    ['search_replace', 'workspace_write'],
    ['bash', 'workspace_write'],
  ] as const) {
    registry.register(makeStubTool(name, level));
  }
  return registry;
}

// ─────────── 固定工作区夹具 ───────────

const FIXTURE_FILES: Record<string, string> = {
  'src/format.ts': [
    'export function dateFormat(date: Date, format: string): string {',
    `  return \${date.toISOString()} + format;`,
    '}',
    '',
  ].join('\n'),
  'src/date.ts': 'export const DATE_PLACEHOLDER = true;\n',
  'src/report.ts': [
    "import { dateFormat } from './format.js';",
    'export function buildReport(d: Date): string {',
    '  return dateFormat(d, "YYYY-MM-DD");',
    '}',
    '',
  ].join('\n'),
  'src/infra/logger.ts': 'export function initLogger(opts: unknown): void { void opts; }\n',
  'src/core/task/loop.ts': 'export const LOOP_STUB = true;\n',
  'src/core/checkpoints/sqlite-store.ts': 'export class SqliteCheckpointStore {}\n',
  'src/core/checkpoints/index.ts': "export * from './sqlite-store.js';\n",
  'webview-ui/src/components/CostBadge.tsx': 'export const CostBadge = () => null;\n',
  'tmp/upload-release.mjs': 'export const up = 1;\n',
  'ROADMAP.md': '# ROADMAP\n',
};

/**
 * 建一棵确定性的临时工作区。
 * `<edit_context>` 的检索依赖真实目录读取（同级导出扫描），所以必须落盘，
 * 但内容固定 → 输出字节固定。
 */
async function makeFixtureWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `devseeker-bench-${randomUUID().slice(0, 8)}-`));
  for (const [rel, content] of Object.entries(FIXTURE_FILES)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf-8');
  }
  return root;
}

/** 索引桩：命中目标文件的首行导出声明，让 edit_context 稳定产出符号。 */
const STUB_INDEX = {
  async search(query: string): Promise<{ filePath: string; text: string; startLine: number }[]> {
    const rel = query.startsWith('file:') ? query.slice(5) : '';
    const src = FIXTURE_FILES[rel];
    if (!src) return [];
    const firstExport = src.split('\n').find((l) => l.startsWith('export ')) ?? '';
    return firstExport ? [{ filePath: rel, text: firstExport, startLine: 1 }] : [];
  },
};

// ─────────── 字节指标计算 ───────────

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function systemOf(messages: readonly Message[]): string {
  const m = messages[0];
  if (!m || m.role !== 'system') return '';
  return typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
}

/** 相邻两轮 system 的字节变化量：追加式污染按增量计，整体重写按全量计。 */
function systemChurn(prev: string, cur: string): number {
  if (prev === cur) return 0;
  if (cur.startsWith(prev)) return byteLen(cur) - byteLen(prev);
  return byteLen(cur);
}

/**
 * 逐条消息对齐的最长公共前缀占比。
 * 必须逐条比较：整体字符串比较会把"system 尾部追加"也当成公共前缀，
 * 从而掩盖 C1 的真实代价（Provider 端缓存是从第一个不同字节开始失效的）。
 */
function cacheablePrefixRatio(prev: readonly Message[], cur: readonly Message[]): number {
  const total = byteLen(JSON.stringify(cur));
  if (total === 0) return 0;
  let prefix = 0;
  const n = Math.min(prev.length, cur.length);
  for (let i = 0; i < n; i++) {
    const a = JSON.stringify(prev[i]);
    const b = JSON.stringify(cur[i]);
    if (a !== b) break;
    prefix += byteLen(a) + 1; // +1 ≈ 数组分隔符
  }
  return prefix / total;
}

/** 在 history 里数 `<edit_context>` 的出现位置（M7-0 的落位断言） */
function countEditContext(messages: readonly Message[]): {
  inSystem: number;
  inToolTail: number;
  inUser: number;
} {
  let inSystem = 0;
  let inToolTail = 0;
  let inUser = 0;
  for (const m of messages) {
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    const hits = (text.match(/<edit_context/g) ?? []).length;
    if (hits === 0) continue;
    if (m.role === 'system') inSystem += hits;
    else if (m.role === 'tool') inToolTail += hits;
    else inUser += hits;
  }
  return { inSystem, inToolTail, inUser };
}

const COMPRESSION_ORDER = ['none', 'light', 'medium', 'heavy'] as const;

/**
 * 系统提示桩：按生产量级（约 8KB）构造确定性文本。
 * 前缀可复用率的分母/分子都对 system 体量敏感——用 79 字节的玩具 prompt
 * 会把 C1 的代价稀释成看不见的噪声，所以必须按真实量级建模。
 * 内容完全固定：同一任务多次运行的字节序列必须逐字节相同，否则基准不可比。
 */
const SYSTEM_PROMPT_STUB = [
  '你是 DevSeeker，一个在 VS Code 内工作的编码代理。保持简洁。',
  Array.from(
    { length: 160 },
    (_, i) =>
      `§${String(i + 1).padStart(3, '0')} 工具纪律：先检索再修改；修改后必须验证；验证失败最多重试两次；跨文件改动需逐文件确认导出符号。`,
  ).join('\n'),
].join('\n\n');

// ─────────── 运行 ───────────

export async function runBenchTask(spec: BenchTaskSpec): Promise<BenchRunResult> {
  // 与既有测试同口径：把 LSP 诊断注入通道关成 no-op，保证无 vscode 依赖下的确定性
  process.env.VSCODE_IN_TEST = '1';

  const workspaceRoot = await makeFixtureWorkspace();
  try {
    initLogger({ logDir: join(workspaceRoot, '.devseeker-bench-logs'), level: 'error', dev: false });

    const provider = new BenchScriptedProvider(spec.script.map((s) => s.slice()));
    const events: TaskEvent[] = [];

    // M7-1 · steering：第 N 轮开始时把"下一条用户指令"入队。
    // baseline 阶段 TaskLoop 还没有 steerUser() → 特性探测后记 0 条入队，
    // 等 M7-1 落地这个数字会自动变成非零，无需再改 runner。
    let steeringQueued = 0;
    let turnCount = 0;
    const onEvent = (e: TaskEvent): void => {
      events.push(e);
      if (e.type !== 'turn_start') return;
      turnCount = e.turn;
      if (!spec.steer || spec.steer.length === 0) return;
      const steerable = loop as unknown as { steerUser?: (text: string) => void };
      if (typeof steerable.steerUser !== 'function') return;
      for (const s of spec.steer) {
        if (s.afterTurn === turnCount - 1) {
          steerable.steerUser(s.text);
          steeringQueued++;
        }
      }
    };

    const loop = new TaskLoop({
      provider,
      toolRegistry: buildRegistry(),
      systemPrompt: SYSTEM_PROMPT_STUB,
      workspaceRoot,
      codebaseIndex: STUB_INDEX,
      maxTurns: 40,
      onEvent,
    });

    await loop.send(spec.userInput);

    const history = loop.getHistorySnapshot();
    const calls = provider.calls;
    const turns = calls.length;

    let promptBytesTotal = 0;
    let systemByteChurnTotal = 0;
    let ratioSum = 0;
    let prevMessages: readonly Message[] | undefined;
    for (const c of calls) {
      const msgs = c.messages ?? [];
      promptBytesTotal += byteLen(JSON.stringify(msgs));
      if (prevMessages) {
        systemByteChurnTotal += systemChurn(systemOf(prevMessages), systemOf(msgs));
        ratioSum += cacheablePrefixRatio(prevMessages, msgs);
      }
      prevMessages = msgs;
    }
    const pairs = Math.max(1, turns - 1);

    let toolRounds = 0;
    let toolCalls = 0;
    for (const m of history) {
      const n = m.role === 'assistant' ? m.toolCalls?.length ?? 0 : 0;
      if (n > 0) {
        toolRounds++;
        toolCalls += n;
      }
    }

    let compressionLevelPeak: BenchTaskMetrics['compressionLevelPeak'] = 'none';
    for (const e of events) {
      if (e.type === 'context_stats') {
        const cur = COMPRESSION_ORDER.indexOf(e.level);
        const best = COMPRESSION_ORDER.indexOf(compressionLevelPeak);
        if (cur > best) compressionLevelPeak = e.level;
      }
    }

    const placement = countEditContext(history);
    const eventTypeOf = (e: TaskEvent): string => (e as { type: string }).type;
    const steeringApplied = events.filter((e) => eventTypeOf(e) === 'steering_applied').length;

    const metrics: BenchTaskMetrics = {
      id: spec.id,
      label: spec.label,
      category: spec.category,
      turns,
      toolCalls,
      toolRounds,
      promptBytesTotal,
      systemBytesFirst: byteLen(systemOf(calls[0]?.messages ?? [])),
      systemByteChurnTotal,
      systemByteChurnPerTurn: Number((systemByteChurnTotal / pairs).toFixed(1)),
      cacheablePrefixRatio: Number((ratioSum / pairs).toFixed(4)),
      historyPeak: history.length,
      compressionLevelPeak,
      repeatBlocked: events.filter((e) => eventTypeOf(e) === 'tool_repeat_blocked').length,
      editContextInSystem: placement.inSystem,
      editContextInToolTail: placement.inToolTail,
      editContextInUser: placement.inUser,
      steeringQueued,
      steeringApplied,
    };

    return { metrics, calls, events };
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** 汇总（用于报告表头的"整体"行） */
export function aggregate(results: readonly BenchRunResult[]): {
  turns: number;
  toolCalls: number;
  promptBytesTotal: number;
  systemByteChurnPerTurn: number;
  cacheablePrefixRatio: number;
  editContextInSystem: number;
  editContextInToolTail: number;
} {
  const turns = results.reduce((a, r) => a + r.metrics.turns, 0);
  const pairs = results.reduce((a, r) => a + Math.max(1, r.metrics.turns - 1), 0);
  return {
    turns,
    toolCalls: results.reduce((a, r) => a + r.metrics.toolCalls, 0),
    promptBytesTotal: results.reduce((a, r) => a + r.metrics.promptBytesTotal, 0),
    systemByteChurnPerTurn: Number(
      (results.reduce((a, r) => a + r.metrics.systemByteChurnTotal, 0) / pairs).toFixed(1),
    ),
    cacheablePrefixRatio: Number(
      (results.reduce((a, r) => a + r.metrics.cacheablePrefixRatio * Math.max(1, r.metrics.turns - 1), 0) / pairs).toFixed(4),
    ),
    editContextInSystem: results.reduce((a, r) => a + r.metrics.editContextInSystem, 0),
    editContextInToolTail: results.reduce((a, r) => a + r.metrics.editContextInToolTail, 0),
  };
}
