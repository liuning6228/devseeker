/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-A · 基准任务定义（首批 9 条）
 *
 * 口径必须说清楚：这里**不调用真实模型**。脚本化的 Provider 只驱动 TaskLoop
 * 走完一条真实形态的轮次/工具序列，用来度量 **Harness 自身的开销**：
 * 轮次、工具往返、上行 prompt 字节、system 抖动、前缀可复用率。
 * 因此所有指标都是"harness 侧"指标，不代表模型质量；模型质量由
 * `docs/BENCH.md` 中人工填写的 Qoder 对照列负责。
 *
 * 任务集设计原则：
 * - 覆盖 C1（system 污染）最敏感的"多轮编辑"形态；
 * - 每条任务的工具序列固定，可重复跑出同样的字节数（无时间戳、无随机）；
 * - 新增任务只加数组项，不改 runner。
 */

import type { StreamEvent } from '../src/providers/types.js';

export type BenchCategory =
  | 'search'
  | 'refactor'
  | 'debug'
  | 'frontend'
  | 'docs'
  | 'clarify'
  | 'long-task'
  | 'steering';

export interface BenchTaskSpec {
  /** 稳定 id，报告与差值表以此为主键 */
  id: string;
  label: string;
  category: BenchCategory;
  /** 用户输入（会进入 history 首条 user 消息） */
  userInput: string;
  /** 每一轮的流事件脚本；数组长度 = 期望 LLM 轮次 */
  script: StreamEvent[][];
  /**
   * M7-1 · 运行中 steering 文本（在第 N 轮结束后注入）。
   * baseline 阶段 TaskLoop 还没有 steerUser()，runner 会特性探测并记 0 条生效。
   */
  steer?: { afterTurn: number; text: string }[];
}

// ─────────── 事件构造helper ───────────

/** 一轮"调用若干个工具"的脚本（tool_start → args_delta → tool_end 成对齐全） */
function callTurn(calls: readonly (readonly [string, string, Record<string, unknown>])[]): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const [id, name, args] of calls) {
    events.push({ type: 'tool_start', id, name });
    events.push({ type: 'tool_args_delta', id, partial: JSON.stringify(args) });
    events.push({ type: 'tool_end', id });
  }
  events.push({ type: 'done', reason: 'tool_use' });
  return events;
}

/** 一轮"给出最终文本回答"的脚本 */
function answerTurn(text: string): StreamEvent[] {
  return [
    { type: 'text_delta', text },
    { type: 'done', reason: 'stop' },
  ];
}

// ─────────── 任务集 ───────────

export const BENCH_TASKS: readonly BenchTaskSpec[] = [
  {
    id: 'b01-cross-repo-search',
    label: '跨仓检索：定位日志初始化链路',
    category: 'search',
    userInput: 'DevSeeker 里日志初始化在哪个文件？把链路涉及的模块列出来',
    script: [
      callTurn([['c1', 'grep_code', { pattern: 'initLogger', path: 'src' }]]),
      callTurn([
        ['c2', 'read_file', { file_path: 'src/infra/logger.ts', start_line: 1, end_line: 80 }],
        ['c3', 'read_file', { file_path: 'src/core/task/loop.ts', start_line: 1, end_line: 60 }],
      ]),
      answerTurn('链路为 logger.ts 提供 initLogger，loop.ts 在构造期调用，panel.ts 在 activate 时注入 logDir。'),
    ],
  },
  {
    id: 'b02-chinese-colloquial-query',
    label: '中文口语查询：编辑上下文注入',
    category: 'search',
    userInput: '就是那个……改完文件以后会自动塞给模型上下文的地方，代码在哪，怎么触发的？',
    script: [
      callTurn([['c1', 'search_codebase', { query: '编辑后自动注入上下文', key_words: 'edit_context,注入' }]]),
      callTurn([['c2', 'read_file', { file_path: 'src/core/index/edit-context-retriever.ts', start_line: 125, end_line: 178 }]]),
      answerTurn('入口是 loop.ts 的 buildEditContextForTurn，检索器在 edit-context-retriever.ts。'),
    ],
  },
  {
    id: 'b03-multi-file-refactor',
    label: '多文件重构：抽公共日期工具',
    category: 'refactor',
    userInput: '把 format.ts 里的日期格式化抽到 date.ts，并更新所有调用点，最后跑一次测试',
    script: [
      callTurn([['c1', 'grep_code', { pattern: 'dateFormat', path: 'src' }]]),
      callTurn([
        ['c2', 'read_file', { file_path: 'src/format.ts', start_line: 1, end_line: 60 }],
        ['c3', 'read_file', { file_path: 'src/report.ts', start_line: 1, end_line: 40 }],
      ]),
      callTurn([['c4', 'write_file', { file_path: 'src/date.ts', content: 'export function formatDate(d: Date): string { return d.toISOString().slice(0, 10); }\n' }]]),
      callTurn([['c5', 'search_replace', { file_path: 'src/format.ts', replacements: [{ old_text: 'export function dateFormat', new_text: 'import { formatDate } from "./date.js";\nexport function dateFormat' }] }]]),
      callTurn([['c6', 'search_replace', { file_path: 'src/report.ts', replacements: [{ old_text: "from './format.js'", new_text: "from './date.js'" }] }]]),
      callTurn([['c7', 'bash', { command: 'npm test' }]]),
      answerTurn('已抽出 formatDate 到 date.ts，format.ts / report.ts 调用点更新完毕，测试通过。'),
    ],
  },
  {
    id: 'b04-runtime-bug-locate',
    label: '运行时 bug 定位：上传超时崩溃',
    category: 'debug',
    userInput: '跑上传脚本时网络抖一下就整个进程崩了，帮我定位并修掉',
    script: [
      callTurn([['c1', 'read_file', { file_path: 'tmp/upload-release.mjs', start_line: 100, end_line: 130 }]]),
      callTurn([['c2', 'bash', { command: 'node tmp/upload-release.mjs' }]]),
      callTurn([['c3', 'search_replace', { file_path: 'tmp/upload-release.mjs', replacements: [{ old_text: 'const assets = await currentAssets();', new_text: 'let assets: Asset[] = [];\ntry { assets = await currentAssets(); } catch { /* 读不到就直接传 */ }' }] }]]),
      callTurn([['c4', 'bash', { command: 'node tmp/upload-release.mjs' }]]),
      answerTurn('根因是预检请求在 try/catch 之外，ConnectTimeout 直接抛出。已改为失败降级为直接上传。'),
    ],
  },
  {
    id: 'b05-frontend-change',
    label: '前端改动：CostBadge 暗色对比度',
    category: 'frontend',
    userInput: '成本徽章在暗色主题下看不清，调一下对比度',
    script: [
      callTurn([['c1', 'read_file', { file_path: 'webview-ui/src/components/CostBadge.tsx', start_line: 1, end_line: 60 }]]),
      callTurn([['c2', 'search_replace', { file_path: 'webview-ui/src/components/CostBadge.tsx', replacements: [{ old_text: 'color: "var(--desc-text)"', new_text: 'color: "var(--vscode-descriptionForeground, #9aa0a6)"' }] }]]),
      callTurn([['c3', 'bash', { command: 'npm run build:webview' }]]),
      answerTurn('已改用 VS Code 前景色变量并给出回退值，构建通过。'),
    ],
  },
  {
    id: 'b06-docs-change',
    label: '文档改动：ROADMAP 增补章节',
    category: 'docs',
    userInput: '把 M7 的里程碑写进 ROADMAP，保持和现有章节同样的格式',
    script: [
      callTurn([['c1', 'read_file', { file_path: 'ROADMAP.md', start_line: 560, end_line: 700 }]]),
      callTurn([['c2', 'search_replace', { file_path: 'ROADMAP.md', replacements: [{ old_text: '## 十一、', new_text: '## 十二、对标 Qoder 的弱点收口（M7）\n\n## 十一、' }] }]]),
      answerTurn('已在 ROADMAP 追加第十二章，含里程碑总览与门禁。'),
    ],
  },
  {
    id: 'b07-needs-clarification',
    label: '需澄清任务：口语化且指代不明',
    category: 'clarify',
    userInput: '优化一下',
    script: [
      callTurn([['c1', 'read_file', { file_path: 'src/core/task/loop.ts', start_line: 1, end_line: 40 }]]),
      answerTurn('需要先明确优化目标（性能 / 成本 / 可读性）与范围，我再给方案。'),
    ],
  },
  {
    id: 'b08-long-task',
    label: '长任务：多轮编辑 + 测试循环',
    category: 'long-task',
    userInput: '把 checkpoints 的存储层重构成可插拔后端，支持 sqlite 与 file，跑通全部测试',
    script: [
      callTurn([['c1', 'search_codebase', { query: 'checkpoint 存储后端', key_words: 'checkpoint,storage' }]]),
      callTurn([
        ['c2', 'read_file', { file_path: 'src/core/checkpoints/sqlite-store.ts', start_line: 1, end_line: 120 }],
        ['c3', 'read_file', { file_path: 'src/core/checkpoints/index.ts', start_line: 1, end_line: 80 }],
      ]),
      callTurn([['c4', 'todo_write', { todos: [{ id: '1', content: '抽 ICheckpointStore 接口', status: 'IN_PROGRESS' }] }]]),
      callTurn([['c5', 'write_file', { file_path: 'src/core/checkpoints/store-types.ts', content: 'export interface ICheckpointStore { save(k: string, v: string): Promise<void>; load(k: string): Promise<string | null>; }\n' }]]),
      callTurn([['c6', 'search_replace', { file_path: 'src/core/checkpoints/sqlite-store.ts', replacements: [{ old_text: 'export class SqliteCheckpointStore {', new_text: 'export class SqliteCheckpointStore implements ICheckpointStore {' }] }]]),
      callTurn([['c7', 'write_file', { file_path: 'src/core/checkpoints/file-store.ts', content: 'export class FileCheckpointStore implements ICheckpointStore {\n  async save(k: string, v: string) { void k; void v; }\n  async load(k: string) { void k; return null; }\n}\n' }]]),
      callTurn([['c8', 'search_replace', { file_path: 'src/core/checkpoints/index.ts', replacements: [{ old_text: "export * from './sqlite-store.js';", new_text: "export * from './sqlite-store.js';\nexport * from './file-store.js';" }] }]]),
      callTurn([['c9', 'bash', { command: 'npx vitest run --pool=forks' }]]),
      callTurn([['c10', 'search_replace', { file_path: 'src/core/checkpoints/file-store.ts', replacements: [{ old_text: 'return null;', new_text: 'return readFile(this.pathFor(k), "utf-8");' }] }]]),
      callTurn([['c11', 'bash', { command: 'npx vitest run --pool=forks' }]]),
      answerTurn('已抽出 ICheckpointStore，sqlite / file 双后端，测试全绿。'),
    ],
  },
  {
    id: 'b09-steering-mid-task',
    label: '跑到一半改约束（steering）',
    category: 'steering',
    userInput: '把 logger 的日志级别配置化，并改 panel 的初始化调用',
    steer: [{ afterTurn: 2, text: '补充约束：不要动 infra/logger.ts 的导出名，只做新增' }],
    script: [
      callTurn([['c1', 'grep_code', { pattern: 'initLogger', path: 'src' }]]),
      callTurn([['c2', 'read_file', { file_path: 'src/infra/logger.ts', start_line: 1, end_line: 80 }]]),
      callTurn([['c3', 'search_replace', { file_path: 'src/infra/logger.ts', replacements: [{ old_text: 'export interface LoggerOptions {', new_text: 'export interface LoggerOptions {\n  level?: string;' }] }]]),
      answerTurn('已把 level 变为可配置项，panel 初始化时透传设置值。'),
    ],
  },
];
