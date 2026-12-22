/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * VS Code 真实终端管理器
 *
 * 替代 TerminalPool 的 child_process.spawn 伪终端，
 * 使用 VS Code 集成终端 + Shell Integration API 执行命令。
 *
 * 参考 Cline 实现：
 * - VscodeTerminalRegistry: 终端实例注册表
 * - VscodeTerminalProcess: 命令执行 + 输出流读取
 * - VscodeTerminalManager: 终端生命周期管理 + 复用
 *
 * Shell Integration API:
 * - terminal.shellIntegration.executeCommand(cmd) → { read(): AsyncIterable<string> }
 * - OSC 633;D;exitCode 序列提供退出码
 * - 无 shellIntegration 时降级到 child_process.spawn
 * - 多行命令（内嵌换行）一律绕开 shellIntegration → child_process 降级
 *   （上游缺陷：read 流不结束/无完成事件/输出串台，见 hasMultilineCommand 注释）
 */

import * as vscode from 'vscode';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { platform } from 'node:os';
import { getLogger } from '../../infra/logger.js';
import { classifyCommand, looksReadOnly, type CommandSafety } from './safety-classifier.js';
import { createProcessTreeTerminator, killProcessTreeWindows } from './process-kill.js';
import {
  buildOsSandboxSpawnForOptions,
  sanitizeSandboxEnv,
  type OsSandboxMode,
  type OsSandboxBackend,
} from './os-sandbox.js';
import type { ITerminalPool, TerminalSnapshot, TerminalStatus, SpawnOptions } from './terminal-pool.js';

const log = getLogger('terminal.vscode');

// ─────────── ANSI 剥离 ───────────

function ansiRegex({ onlyFirst = false } = {}): RegExp {
  // String Terminator：BEL(0x07) | ESC\ (0x1B 0x5C) | 8-bit ST(0x9C)
  const ST = '(?:\\u0007|\\u001B\\u005C|\\u009C)';
  const pattern = [
    // OSC / DCS / APC / PM 字符串：ESC + 引导符（] P ^ _）+ 任意内容 + ST。
    // 关键：内容用「除 BEL/ESC/ST 外的任意字节」匹配，而非旧版的受限字符类——
    // 旧类不含空格/括号/反斜杠，导致终端标题（如 `code (vitest)`）、
    // shell integration 的 633;P;Cwd=… 等含空格路径的 OSC 无法被剥离，
    // 泄漏成输出垃圾（真实结果被淹没、看似 agent 卡住）。
    `\\u001B[\\]\\u0050\\u005E\\u005F][^\\u0007\\u001B\\u009C]*${ST}`,
    // 8-bit OSC（0x9D … ST）
    `\\u009D[^\\u0007\\u001B\\u009C]*${ST}`,
    // CSI 序列（7-bit ESC[ 与 8-bit 0x9B）：参数(0x30-0x3F) 中间(0x20-0x2F) 终结(0x40-0x7E)
    '\\u001B\\[[0-?]*[ -/]*[@-~]',
    '\\u009B[0-?]*[ -/]*[@-~]',
    // 其余 ESC 转义：ESC + 中间字节 + 终结字节（覆盖着色、光标、charset 等；排在 OSC/CSI 之后）
    '\\u001B[ -/]*[0-~]',
  ].join('|');
  return new RegExp(pattern, onlyFirst ? undefined : 'g');
}

export function stripAnsi(str: string): string {
  return str.replace(ansiRegex(), '');
}

// ─────────── 常量 ───────────

const SHELL_INTEGRATION_TIMEOUT_MS = 4000;
const SHELL_INTEGRATION_POLL_MS = 100;
const MAX_FULL_OUTPUT_SIZE = 1024 * 1024; // 1MB
const MAX_UNRETRIEVED_LINES = 500;
const TRUNCATE_KEEP_LINES = 100;
const FALLBACK_WAIT_MS = 3000;

// VS Code 1.93+ 已内置 Terminal.shellIntegration 类型，无需 declare module 扩展

// ─────────── 多行命令守卫 ───────────

/**
 * 检测命令是否含内嵌换行（\n / \r）。
 *
 * 为什么需要守卫：VS Code Shell Integration 对含内嵌换行的命令有一系列已知缺陷——
 * - read() 流永不结束 / onDidEndTerminalShellExecution 不触发（microsoft/vscode#316556、#250764）
 * - 极端情况下流零数据、无完成事件，扩展侧永久等待（microsoft/vscode#324392）
 * - PowerShell 下多行输入被 VS Code 拆成多次执行，exit code / 输出边界错乱（#267344 相邻行为）
 * 线上表现：命令实际执行成功但工具侧超时、输出缺失、或与下一条命令的输出串台（“shell 不稳定”）。
 *
 * 策略：多行命令一律绕开 shellIntegration，走 child_process 降级路径
 * （sh -c / powershell -Command 一次性执行），输出与 exit code 可靠。
 */
export function hasMultilineCommand(command: string): boolean {
  return /[\r\n]/.test(command);
}

// ─────────── 命令回显过滤 ───────────

/**
 * 过滤输出开头的“命令回显”行（终端会把已执行的命令原样回显进输出流）。
 *
 * 规则：仅当整行（trim 后）与命令的某一行完全一致时，才视为回显并丢弃；
 * 空白行按噪声静默丢弃。一旦出现首个真实输出行，后续不再过滤（回显只会出现在开头）。
 *
 * 旧实现用 `command.includes(line)` 判断，只要输出行是命令文本的“子串”就会被当作回显丢弃：
 * 例如 `echo hello` / `node -e "console.log('x')"` / `printf ok` 的输出本身就写在命令里，
 * 表现为「命令执行完成、终端有输出，但工具侧抓不到输出内容」。
 *
 * 取舍：宁可残留少量回显噪声（如终端折行导致的行片段），也不丢真实输出——
 * 丢输出会让模型误判命令未产生结果并重复执行。
 *
 * @param data 待过滤的文本（可能含多行）
 * @param commandLines 命令的各行（trim 后、去空行）集合
 * @param alreadyOutput 是否已出现真实输出（true 时不再过滤）
 */
export function stripLeadingCommandEcho(
  data: string,
  commandLines: ReadonlySet<string>,
  alreadyOutput: boolean,
): { data: string; alreadyOutput: boolean } {
  if (alreadyOutput || !data) return { data, alreadyOutput };
  const lines = data.split('\n');
  let started = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || commandLines.has(trimmed)) {
      lines.splice(i, 1);
      i--;
      continue;
    }
    started = true;
    break;
  }
  return { data: lines.join('\n'), alreadyOutput: started };
}

/** 构建回显过滤用的命令行集合（trim 后、去空行）；run() 与单测共用同一实现 */
export function buildCommandLines(command: string): Set<string> {
  return new Set(
    command.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0),
  );
}

// ─────────── shell integration cwd 对齐 ───────────

/** POSIX 单引号转义：内部单引号 → `'\''`，其余字符全部按字面量处理 */
function quotePosixSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * shell integration 执行的 cwd 对齐包装（仅用于终端内执行路径）。
 *
 * 背景：`terminal.shellIntegration.executeCommand()` 在终端「当前工作目录」执行命令。
 * 终端是复用的单例（沙箱/用户可见各一个），cwd 会因以下原因漂移：
 *   ① 用户手动 cd（用户可见终端尤为常见）；
 *   ② 上一条命令内嵌 cd 的残留（模型常用 `cd xxx && ...`）；
 *   ③ 复用历史终端（终端早于当前 workspace 创建）。
 * 漂移后命令在错误目录执行 → 相对路径全部失效（如 `cd DevSeeker` 报 "No such file or directory"），
 * 违背工具契约「cwd 默认 = workspaceRoot」。
 *
 * 包装形态（POSIX）：`<shell> -c '<脚本>'`，脚本为 `cd '<cwd>' && (<command>)`。
 *
 * 为什么必须是「单一简单命令」形态（2026-10-01 根因修复，pty 对照实证）：
 * VS Code shell integration 用 OSC 633;E 向宿主上报「命令行」，集成脚本在 HISTCONTROL 命中
 * ignoreboth/ignoredups/ignorespace 时走 $BASH_COMMAND 路径——对 `a && b` / `a; b` / `a | b`
 * 复合命令只上报**第一个简单命令**（如 `cd '<cwd>'`），以子 shell `( ... )` 开头时甚至上报空串
 * （上游缺陷：microsoft/vscode#254724、#324392）。扩展宿主将上报文本与待执行的 API 命令做
 * 精确/逐词前缀匹配：旧包装 `cd '<cwd>' && (...)` 只能匹配上前缀 `cd '<cwd>'` 的单词，
 * 剩余词被记为 unresolvedCommandLines——此后真实 633;D 完成信号被宿主忽略
 * （endShellExecution 对 multiLine+unresolved 直接跳过），execution.read() 流既不结束也不吐数据：
 * 线上表现即「命令卡死、必须 Ctrl+C、输出为空/exit=unknown」（日志实证
 * "shell integration ended without exit code" + "captured empty output"）。
 * 单一简单命令 `<shell> -c '...'` 的上报文本 = 整条命令 → 精确匹配 → 正常 C..D 收口。
 *
 * 脚本语义：
 * - 单引号包裹：cwd 与命令内的 $、反引号等一律按字面量处理（外层单引号再转义）；
 * - `cd '<cwd>' && (<command>)`：与旧包装相同的 cwd 对齐 + 子 shell 隔离语义；
 *   外层 `-c` 子进程本身即临时环境，命令内 cd/export 不会残留到终端，终端 cwd 保持稳定；
 * - 原子性：cd 失败（目标不存在，理论上不会）时命令不执行，退出码 = cd 退出码；
 * - 用 $SHELL（fallbackShell()）执行脚本而非固定 sh：与 child_process 降级同口径，
 *   保留用户登录 shell 语义（[[ ]]、数组、pipefail 等）。
 *
 * win32：暂不包装——PowerShell 5.1 不接受 `&&`、cmd 对 `;`/`&` 语义各异，
 * 单命令前缀无法跨 shell 方言兼容；保持原命令执行（cwd 漂移为已知限制）。
 *
 * child_process / spawn 降级路径不需要本包装（spawn 自带 cwd 参数）。
 */
export function wrapCommandWithCwd(
  command: string,
  cwd: string | undefined,
  platformOverride?: NodeJS.Platform,
  /** 测试注入用；缺省 = fallbackShell() */
  shellOverride?: string,
): string {
  if (!cwd || !cwd.trim()) return command;
  const plat = platformOverride ?? platform();
  if (plat === 'win32') return command;
  const shell = shellOverride ?? fallbackShell();
  const script = `cd ${quotePosixSingle(cwd)} && (${command})`;
  return `${shell} -c ${quotePosixSingle(script)}`;
}

// ─────────── child_process 降级 shell 解析 ───────────

/** 缓存 POSIX 降级 shell 解析结果（每个进程只解析一次） */
let cachedPosixShell: string | undefined;

/**
 * 解析 child_process 降级使用的 shell，尽量与用户终端语义对齐：
 * - Windows：powershell.exe（与既有降级路径保持一致）
 * - POSIX：优先 $SHELL（用户登录 shell，通常与 VS Code 终端默认 profile 一致），
 *   未设置或路径不存在时退回 /bin/sh。
 *
 * 为什么不用固定的 /bin/sh：多行命令绕开 shell integration 后（见 hasMultilineCommand），
 * 改动前它们在集成终端里由用户 shell 执行；固定 /bin/sh 在 Ubuntu 是 dash，
 * 会让 `set -o pipefail` / `[[ ]]` / 数组等本来可用的脚本出现“单行能跑、多行报错”。
 */
export function fallbackShell(): string {
  if (platform() === 'win32') return 'powershell.exe';
  if (cachedPosixShell !== undefined) return cachedPosixShell;
  const envShell = process.env.SHELL;
  cachedPosixShell = envShell && existsSync(envShell) ? envShell : '/bin/sh';
  return cachedPosixShell;
}

/**
 * 构建降级 shell 参数（按平台判断，避免与 shell 名耦合）。
 *
 * Windows 包装 `& { <cmd>\n}; exit $LASTEXITCODE`：
 * - 闭合括号前换行：避免命令末行为注释时 `# ...` 把 `}; exit ...` 一并注释掉导致块未闭合；
 * - 注意 $LASTEXITCODE 对纯 cmdlet 脚本为 $null（exit $null = 0），与既有行为保持一致，
 *   不改为 $? 判定（-ErrorAction SilentlyContinue 等被抑制的错误会让 $? 为 false，造成误报失败）。
 */
function fallbackShellArgs(command: string): string[] {
  return platform() === 'win32'
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `& { ${command}\n}; exit $LASTEXITCODE`]
    : ['-c', command];
}

// ─────────── TerminalRegistry ───────────

export interface TerminalInfo {
  id: number;
  terminal: vscode.Terminal;
  busy: boolean;
  lastCommand: string;
  shellPath?: string;
  lastActive: number;
  pendingCwdChange?: string;
  cwdResolved?: { resolve: () => void; reject: (err: Error) => void };
}

/**
 * 管理所有 VS Code Terminal 实例。
 * 跟踪 busy/idle 状态，支持终端复用。
 */
export class TerminalRegistry {
  private static terminals: TerminalInfo[] = [];
  private static nextId = 1;

  static createTerminal(cwd?: string | vscode.Uri, shellPath?: string, name?: string): TerminalInfo {
    const terminalOptions: vscode.TerminalOptions = {
      cwd,
      name: name ?? 'DevSeeker',
      env: { DUALMIND_ACTIVE: 'true' },
    };
    if (shellPath) {
      terminalOptions.shellPath = shellPath;
    }
    const terminal = vscode.window.createTerminal(terminalOptions);
    terminal.show(true); // preserveFocus=true: 让终端在面板中可见（有视觉槽位），但不抢焦点
    TerminalRegistry.nextId++;
    const info: TerminalInfo = {
      id: TerminalRegistry.nextId,
      terminal,
      busy: false,
      lastCommand: '',
      shellPath,
      lastActive: Date.now(),
    };
    TerminalRegistry.terminals.push(info);
    return info;
  }

  static getTerminal(id: number): TerminalInfo | undefined {
    const info = TerminalRegistry.terminals.find((t) => t.id === id);
    if (info && TerminalRegistry.isTerminalClosed(info.terminal)) {
      TerminalRegistry.removeTerminal(id);
      return undefined;
    }
    return info;
  }

  static updateTerminal(id: number, updates: Partial<TerminalInfo>): void {
    const info = TerminalRegistry.getTerminal(id);
    if (info) {
      Object.assign(info, updates);
    }
  }

  static removeTerminal(id: number): void {
    TerminalRegistry.terminals = TerminalRegistry.terminals.filter((t) => t.id !== id);
  }

  static getAllTerminals(): TerminalInfo[] {
    TerminalRegistry.terminals = TerminalRegistry.terminals.filter(
      (t) => !TerminalRegistry.isTerminalClosed(t.terminal),
    );
    return TerminalRegistry.terminals;
  }

  private static isTerminalClosed(terminal: vscode.Terminal): boolean {
    return terminal.exitStatus !== undefined;
  }
}

// ─────────── TerminalProcess ───────────

export interface TerminalCompletionDetails {
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
}

interface TerminalProcessEvents {
  line: [line: string];
  completed: [details?: TerminalCompletionDetails];
  continue: [];
  no_shell_integration: [];
}

/**
 * M6-3 · D-05：接管 `TerminalProcess.run()` 的 Promise。
 *
 * 调用方只等 `completed` 事件，不 await run 本身；终端被销毁 / shell integration 失效时
 * `executeCommand()` 或读流抛错 → 未处理拒绝（最坏触发宿主 uncaughtException），
 * 且 `completed` 永不发射，只能干等到外层超时。这里把异常转成一行诊断输出 + `completed`（exitCode 1）。
 * 若 `completed` 已经发过，再发一次也无害（调用方均用 `once`）。
 */
export function superviseRun(proc: TerminalProcess, runPromise: Promise<void>, command: string): void {
  runPromise.catch((e: unknown) => {
    const message = e instanceof Error ? e.message : String(e);
    log.warn({ cmd: command.slice(0, 80), err: message }, 'TerminalProcess.run rejected; converted to completed');
    proc.emit('line', `[DevSeeker] 终端执行失败：${message}`);
    proc.emit('completed', { exitCode: 1, signal: null });
  });
}

/**
 * 封装一次 VS Code 终端命令执行。
 * 有 shellIntegration 时通过 executeCommand().read() 流式读取输出；
 * 无 shellIntegration 时降级到 child_process.spawn。
 */
export class TerminalProcess extends EventEmitter<TerminalProcessEvents> {
  private isListening = true;
  private buffer = '';
  private fullOutput = '';
  private lastRetrievedIndex = 0;
  private exitCode: number | null | undefined = undefined;
  private signal: NodeJS.Signals | null = null;
  /** onDidEndTerminalShellExecution 事件 exitCode（兜底） */
  private eventExitCodePromise: Promise<number | undefined> | undefined;
  /**
   * 权威「命令结束」信号：仅在 onDidEndTerminalShellExecution 真正触发时 resolve。
   * 用于解除读流循环阻塞（见 run 内三路竞速）——execution.read() 流既不吐 633;D
   * 也不自然结束（已知竞态 microsoft/vscode#316556）时，仍能凭此事件及时收口，
   * 不再干等到外层 timeoutMs 才误报 TOOL.EXEC.TIMEOUT。120s safety 走 resolve(undefined)
   * 但**不** resolve 本 promise，避免长命令被误判提前结束。
   */
  private shellEndedPromise: Promise<void> | undefined;
  /** 超时/continue 时标记，让 for await 循环能主动 break */
  private aborted = false;
  /** 流迭代中止解析器：continue() 调用时立即解除 stream.next() 阻塞 */
  private streamAbortResolver: ((result: IteratorResult<string>) => void) | null = null;

  /**
   * 在 VS Code 终端中执行命令并流式读取输出。
   *
   * @param alignCwd 目标工作目录（POSIX 下包装为 `<shell> -c '…'` 形式执行，见 wrapCommandWithCwd）。
   *   终端为复用单例，cwd 会漂移（用户手动 cd / 命令内嵌 cd 残留），
   *   包装确保每条命令都在工具承诺的 cwd 下执行（见 wrapCommandWithCwd）。
   *   不传时保持历史行为（不包装）。
   */
  async run(terminal: vscode.Terminal, command: string, alignCwd?: string): Promise<void> {
    this.exitCode = undefined;
    this.signal = null;
    this.shellEndedPromise = undefined;

    // cwd 对齐：执行与回显过滤都使用包装后的命令（终端回显的是包装命令整行）
    const effectiveCommand = wrapCommandWithCwd(command, alignCwd);

    if (terminal.shellIntegration?.executeCommand) {
      const execution = terminal.shellIntegration.executeCommand(effectiveCommand);

      // 注册 onDidEndTerminalShellExecution 作为 exitCode 第二来源（兜底）
      // stream 中 OSC 633;D 序列是第一来源
      // 「命令结束」权威信号：onDidEnd 由 VS Code 在命令真正结束时发射，即使 read() 流挂起
      // （不吐 633;D 也不 done）仍会触发。markShellEnded 仅在此真实回调内调用——
      // 120s safety 只 resolve exitCode(undefined)，不解除读循环，避免长命令被误判提前结束。
      let markShellEnded: () => void = () => {};
      this.shellEndedPromise = new Promise<void>((resolve) => {
        markShellEnded = resolve;
      });
      this.eventExitCodePromise = new Promise<number | undefined>((resolve) => {
        const disposable = vscode.window.onDidEndTerminalShellExecution((event) => {
          if (event.execution === execution) {
            disposable.dispose();
            markShellEnded();
            resolve(event.exitCode);
          }
        });
        // 120s safety：防止事件从不触发导致内存泄漏
        const safety = setTimeout(() => { disposable.dispose(); resolve(undefined); }, 120_000);
        safety.unref?.();
      });

      const stream = execution.read();
      const streamIterator = stream[Symbol.asyncIterator]();
      let isFirstChunk = true;
      let didOutputNonCommand = false;
      let didEmitEmptyLine = false;
      // 命令行（trim 后、去空行）用于回显过滤：仅整行完全一致才视为回显（见 stripLeadingCommandEcho）
      const commandLines = buildCommandLines(effectiveCommand);
      // 关键修复：使用 Promise.race 在 stream.next() 层面竞速，
      // 当 continue() 调用时立即解除阻塞（而非等待下一个 chunk 才检查 aborted）
      // 旧实现：for await (const rawChunk of stream) { if (this.aborted) break; ... }
      // 缺陷：aborted 标志在循环体内检查，但循环被阻塞在 stream.next()，
      // 设置 aborted=true 不会解除流的阻塞——流永不发射时循环永远挂起。
      // 2026-10 修复：再纳入权威「命令结束」事件竞速——read() 流挂起（不吐 633;D 也不 done）
      // 时，onDidEndTerminalShellExecution 仍会触发，据此及时收口，避免命令已结束却
      // 干等到外层 timeoutMs（最高 300s）才误报 TOOL.EXEC.TIMEOUT。
      // 哨兵区分「命令结束事件」与「流 done / continue 中止 / 排空超时」几种收口
      const END_LOOP = Symbol('endLoop');
      // R1 排空窗口：结束事件先到、但流里可能还压着已排队的尾块（含尾部输出 / 633;D）时，
      // 不立即 break，而是用极短时间抽干已排队 chunk 再收口，避免丢失输出尾巴（截断竞态）。
      const DRAIN_MS = 250;
      let draining = false;
      let drainDeadline = 0;
      const endLoopPromise = this.shellEndedPromise
        ? this.shellEndedPromise.then(() => END_LOOP as unknown as IteratorResult<string>)
        : undefined;
      // 创建一次、跨迭代复用：END_LOOP 命中转排空时不重建，确保仍挂着的 next() 结果不被误弃
      let pendingNext = streamIterator.next();
      while (true) {
        const abortPromise = new Promise<IteratorResult<string>>((resolve) => {
          if (this.aborted) {
            resolve({ done: true, value: undefined });
          } else {
            this.streamAbortResolver = resolve;
          }
        });
        const racers: Promise<IteratorResult<string>>[] = [pendingNext, abortPromise];
        // endLoopPromise 命中后即「耗尽」（shellEndedPromise 只 resolve 一次），
        // 排空阶段不再纳入，否则已 resolve 的它会赢下每轮竞速造成忙循环。
        if (!draining && endLoopPromise) racers.push(endLoopPromise);
        if (draining) {
          const remaining = Math.max(0, drainDeadline - Date.now());
          racers.push(
            new Promise<IteratorResult<string>>((resolve) => {
              const t = setTimeout(() => resolve({ done: true, value: undefined }), remaining);
              t.unref?.();
            }),
          );
        }
        const result = await Promise.race(racers);
        if ((result as unknown) === END_LOOP) {
          // 权威「命令结束」信号先到 → 不立即 break，转入短暂排空以抽干已排队尾块
          draining = true;
          drainDeadline = Date.now() + DRAIN_MS;
          continue;
        }
        if (result.done) break;
        const rawChunk = result.value;
        // 本 chunk 来自 pendingNext（已 resolve），异步迭代器要求串行：此时可安全取下一个
        pendingNext = streamIterator.next();
        // 从流数据解析 OSC 633;D;exitCode（第一 exitCode 来源）
        const completionMatches = [...rawChunk.matchAll(/\]633;D(?:;(-?\d+))?/g)];
        const latestMatch = completionMatches[completionMatches.length - 1];
        let commandDone = false;
        if (latestMatch) {
          commandDone = true;
          if (latestMatch[1] !== undefined) {
            const parsed = Number.parseInt(latestMatch[1], 10);
            if (Number.isInteger(parsed)) {
              this.exitCode = parsed;
            }
          } else {
            this.exitCode = 0;
          }
        }

        let data = rawChunk;

        // 首块数据：清理 VS Code shell integration 元数据
        if (isFirstChunk) {
          const outputBetweenSequences = this.removeLastLineArtifacts(
            data.match(/\]633;C([\s\S]*?)\]633;D/)?.[1] || '',
          ).trim();

          const vscodeSequenceRegex = /\x1b\]633;.[^\x07]*\x07/g;
          const lastMatch = [...data.matchAll(vscodeSequenceRegex)].pop();
          if (lastMatch && lastMatch.index !== undefined) {
            data = data.slice(lastMatch.index + lastMatch[0].length);
          }
          if (outputBetweenSequences) {
            data = outputBetweenSequences + '\n' + data;
          }

          data = stripAnsi(data);
          const lines = data ? data.split('\n') : [];
          if (lines.length > 0) {
            lines[0] = lines[0].replace(/[^\x20-\x7E]/g, '');
          }
          // 去重复首字符（终端 artifact）
          if (
            lines.length > 0 &&
            lines[0].length >= 2 &&
            lines[0][0] === lines[0][1] &&
            !['[', '{', '"', "'", '<', '('].includes(lines[0][0])
          ) {
            lines[0] = lines[0].slice(1);
          }
          if (lines.length > 0) {
            lines[0] = lines[0].replace(/^[\x00-\x1F%$>#\s]*/, '');
          }
          if (lines.length > 1) {
            lines[1] = lines[1].replace(/^[\x00-\x1F%$>#\s]*/, '');
          }
          data = lines.join('\n');
          isFirstChunk = false;
        } else {
          data = stripAnsi(data);
        }

        // Ctrl+C 检测
        if (data.includes('^C') || data.includes('\u0003')) {
          break;
        }

        // 跳过命令回显（仅“整行与命令行完全一致”才视为回显；
        // 旧版子串匹配会吞掉 echo/console.log 等“输出文本写在命令里”的真实输出）
        if (!didOutputNonCommand) {
          const filtered = stripLeadingCommandEcho(data, commandLines, didOutputNonCommand);
          data = filtered.data;
          didOutputNonCommand = filtered.alreadyOutput;
        }

        if (!didEmitEmptyLine && !this.fullOutput && data) {
          this.emit('line', '');
          didEmitEmptyLine = true;
        }

        this.fullOutput += data;

        // 内存保护
        if (this.fullOutput.length > MAX_FULL_OUTPUT_SIZE) {
          this.fullOutput = this.fullOutput.slice(-MAX_FULL_OUTPUT_SIZE / 2);
          this.lastRetrievedIndex = 0;
        }

        if (this.isListening) {
          this.emitIfChunk(data);
          this.lastRetrievedIndex = this.fullOutput.length - this.buffer.length;
        }

        // 633;D 已到达，命令已完成，主动退出循环
        if (commandDone) {
          break;
        }
      }

      this.emitRemainingBufferIfListening();

      // 如果流数据中未解析到 exitCode，使用 onDidEndTerminalShellExecution 兜底
      if (this.exitCode === undefined) {
        // 只等很短时间（2s），避免 pipe/| 等命令不发射 633;D 导致无限等待。
        // onDidEndTerminalShellExecution 事件可能比 stream 结束晚很多，
        // 对于 tail/tee 等 pipe 命令，633;D 序列可能在 stream 关闭前几秒才到达，
        // 这里给 event 最多 2s 时间收集 exitCode。
        const eventExitCode = this.eventExitCodePromise
          ? await new Promise<number | undefined>((resolve) => {
              let settled = false;
              const safetyTimer = setTimeout(() => {
                if (settled) return;
                settled = true;
                resolve(undefined);
              }, 2000);
              safetyTimer.unref?.();
              this.eventExitCodePromise!.then((code) => {
                if (settled) return;
                settled = true;
                clearTimeout(safetyTimer);
                resolve(code);
              });
            })
          : undefined;
        if (eventExitCode !== undefined) {
          this.exitCode = eventExitCode;
        } else {
          // stream 已自然结束但 exitCode 仍未知 → 保持 undefined（不伪造 0）。
          // BashTool 对 unknown 不判失败并显示 exit=unknown；
          // 伪造 0 会把真实失败伪装成成功（“shell 不稳定”的观感来源之一）。
          log.warn('shell integration ended without exit code; reporting exit=unknown');
        }
      }

      // 空输出回退：shell integration 捕获失败，用剪贴板快照（Cline fallback 方案）。
      // 仅在目标终端为当前激活终端时使用：selectAll/copySelection 只作用于激活终端，
      // 若命令跑在隐藏沙箱终端而激活终端是用户终端，会把无关内容当成命令输出（串台）。
      if (!this.fullOutput.trim()) {
        // 诊断线索：exit=0 且输出为空 → 多为命令本身无输出（debug 级，避免日志噪声）；
        // 否则（exit 非 0 / 未知）→ warn，便于区分上游流数据缺失（microsoft/vscode#324392）
        const emptyLog = {
          exitCode: this.exitCode,
          signal: this.signal,
          cmd: effectiveCommand.slice(0, 80),
        };
        if (this.exitCode === 0) {
          log.debug(emptyLog, 'shell integration captured empty output (exit=0)');
        } else {
          log.warn(emptyLog, 'shell integration captured empty output');
        }
        if (vscode.window.activeTerminal === terminal) {
          try {
            const clipboardSnapshot = await captureTerminalOutput();
            if (clipboardSnapshot) {
              this.fullOutput = clipboardSnapshot;
            }
          } catch (e) {
            log.warn({ err: String(e) }, 'clipboard fallback failed');
          }
        } else {
          log.debug('empty output and terminal not active; skip clipboard fallback');
        }
      }

      this.emit('completed', this.getCompletionDetails());
      this.emit('continue');
    } else {
      // 无 shellIntegration → 降级
      log.warn('No shell integration available, falling back');
      this.emit('no_shell_integration');
      terminal.sendText(effectiveCommand, true);
      await new Promise((resolve) => setTimeout(resolve, FALLBACK_WAIT_MS));
      this.emit('completed', this.getCompletionDetails());
      this.emit('continue');
    }
  }

  continue(): void {
    this.aborted = true;
    // 关键：立即解除 stream.next() 阻塞（修复流挂起 BUG）
    if (this.streamAbortResolver) {
      this.streamAbortResolver({ done: true, value: undefined });
      this.streamAbortResolver = null;
    }
    this.emitRemainingBufferIfListening();
    this.isListening = false;
    this.removeAllListeners('line');
    this.emit('continue');
  }

  getUnretrievedOutput(): string {
    const unretrieved = this.fullOutput.slice(this.lastRetrievedIndex);
    this.lastRetrievedIndex = this.fullOutput.length;
    const lines = unretrieved.split('\n');
    if (lines.length > MAX_UNRETRIEVED_LINES) {
      const first = lines.slice(0, TRUNCATE_KEEP_LINES);
      const last = lines.slice(-TRUNCATE_KEEP_LINES);
      const skipped = lines.length - first.length - last.length;
      return this.removeLastLineArtifacts(
        [...first, `\n... (${skipped} lines truncated) ...\n`, ...last].join('\n'),
      );
    }
    return this.removeLastLineArtifacts(unretrieved);
  }

  getFullOutput(): string {
    return this.fullOutput;
  }

  getCompletionDetails(): TerminalCompletionDetails {
    return { exitCode: this.exitCode, signal: this.signal };
  }

  /**
   * emitIfChunk — 将 chunk 按行拆分后逐行 emit，最后一段即使无换行也立即 emit（不滞留）。
   * 替代 emitIfEol：消除了"末尾无 \\n 的文本滞留在 buffer 直到下一块 chunk 才发出"的延迟。
   */
  private emitIfChunk(chunk: string): void {
    if (!chunk) return;
    // 保留前一 chunk 末尾无换行的残余（若有则拼到头）
    let data = this.buffer + chunk;
    const lines = data.split('\n');
    // 最后一段可能不完整（无换行），放回 buffer 但不滞留立即 emit
    // 保留 buffer 用于跨 chunk 的"换行对齐"，但每块均无条件 emit 最后一段
    const lastLine = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trimEnd();
      if (trimmed) {
        this.emit('line', trimmed);
      }
    }
    // 最后一段无条件 emit（即使无换行），消除无换行文本的滞留问题
    if (lastLine) {
      this.emit('line', lastLine);
    }
    // buffer 仅保留无换行的尾段用于下一块拼接，但不再等换行才 emit
    this.buffer = lastLine;
  }

  private emitRemainingBufferIfListening(): void {
    if (this.buffer && this.isListening) {
      const remaining = this.removeLastLineArtifacts(this.buffer);
      if (remaining) {
        this.emit('line', remaining);
      }
      this.buffer = '';
      this.lastRetrievedIndex = this.fullOutput.length;
    }
  }

  removeLastLineArtifacts(output: string): string {
    const lines = output.trimEnd().split('\n');
    if (lines.length > 0) {
      const lastLine = lines[lines.length - 1];
      lines[lines.length - 1] = lastLine.replace(/[%$#>]\s*$/, '');
    }
    return lines.join('\n').trimEnd();
  }
}

// ─────────── 内部 Session（兼容 ITerminalPool） ───────────

interface ManagedSession {
  id: string;
  command: string;
  cwd: string;
  agentId?: string;
  status: TerminalStatus;
  exitCode: number | null;
  signal: string | null;
  output: string;
  byteCount: number;
  truncated: boolean;
  startedAt: number;
  endedAt?: number;
  classify: CommandSafety;
  emitter: EventEmitter;
  terminalInfo?: TerminalInfo;
  process?: TerminalProcess;
  childProcess?: ChildProcess;
  killTimer?: NodeJS.Timeout;
  timeoutTimer?: NodeJS.Timeout;
}

// ─────────── VscodeTerminalManager ───────────

/**
 * VS Code 真实终端管理器，实现 ITerminalPool 接口。
 *
 * 优先使用 shellIntegration API 在 VS Code 集成终端中执行命令；
 * 无 shellIntegration 时降级到 child_process.spawn（保留伪终端语义）。
 */
export interface VscodeTerminalManagerOptions {
  /** 终端从 shell integration 降级到 child_process 时回调（指标/日志用） */
  onFallback?: (reason: string) => void;
  /** 用户可见终端 shell integration 无事件看门狗（ms），默认 15000；0 = 关闭 */
  watchdogMs?: number;
  /** WP-10 · OS 级沙箱模式：off（默认，兼容旧行为）/ auto / enforce */
  sandboxMode?: OsSandboxMode;
  /** WP-10 · OS 沙箱内是否允许网络（默认 false） */
  sandboxAllowNetwork?: boolean;
  /** WP-10 · 测试注入：强制沙箱后端 */
  sandboxBackend?: OsSandboxBackend;
}

export class VscodeTerminalManager implements ITerminalPool {
  private readonly sessions = new Map<string, ManagedSession>();
  private counter = 0;
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly onFallback?: (reason: string) => void;
  private readonly watchdogMs: number;
  private sandboxMode: OsSandboxMode;
  private sandboxAllowNetwork: boolean;
  private sandboxBackend?: OsSandboxBackend;

  /**
   * v3.1.0 · 按 agent 隔离的终端池。
   *
   * 每个 agent 有自己的沙箱终端与用户可见终端；主 agent 缺省 key=leader。
   * 这样并行成员不会共享 shell 状态、输出流和脏终端标记。
   */
  private readonly sandboxTerminals = new Map<string, TerminalInfo>();
  private readonly sandboxShellIntegrationReady = new Map<string, boolean>();
  private readonly sandboxTerminalDirty = new Map<string, boolean>();
  private readonly userTerminals = new Map<string, TerminalInfo>();
  private readonly userTerminalShellIntegrationReady = new Map<string, boolean>();
  private readonly userTerminalDirty = new Map<string, boolean>();

  private agentKey(agentId?: string): string {
    return agentId?.trim() || 'leader';
  }

  /** 终端名后缀，便于在 VS Code 终端面板区分不同 agent。 */
  private agentLabel(agentId?: string): string {
    const key = this.agentKey(agentId);
    return key.length > 18 ? `${key.slice(0, 18)}…` : key;
  }

  constructor(opts: VscodeTerminalManagerOptions = {}) {
    this.onFallback = opts.onFallback;
    this.watchdogMs = Math.max(0, opts.watchdogMs ?? 15_000);
    this.sandboxMode = opts.sandboxMode ?? 'off';
    this.sandboxAllowNetwork = opts.sandboxAllowNetwork === true;
    this.sandboxBackend = opts.sandboxBackend;
    // 注册 shell integration 事件监听（提升输出一致性）
    try {
      const disposable = (vscode.window as any).onDidStartTerminalShellExecution?.(
        async (e: any) => {
          e?.execution?.read();
        },
      );
      if (disposable) {
        this.disposables.push(disposable);
      }
    } catch {
      // 旧版 VS Code 不支持
    }
  }

  /** WP-10 · 设置变更时热更新 OS 沙箱配置（无需重开面板） */
  configureOsSandbox(opts: {
    mode?: OsSandboxMode;
    allowNetwork?: boolean;
    backend?: OsSandboxBackend;
  }): void {
    if (opts.mode !== undefined) this.sandboxMode = opts.mode;
    if (opts.allowNetwork !== undefined) this.sandboxAllowNetwork = opts.allowNetwork;
    if (opts.backend !== undefined) this.sandboxBackend = opts.backend;
  }

  private notifyFallback(reason: string): void {
    try {
      this.onFallback?.(reason);
    } catch {
      /* 指标旁路失败不能影响终端执行 */
    }
  }

  /**
   * WP-10 · 解析本次命令的 OS 沙箱 spawn 规格。
   * - opts.sandbox !== true 或 mode=off → undefined（不沙箱化）
   * - auto 且无后端 → undefined（降级普通执行）
   * - enforce 且无后端 → { error }（失败关闭）
   */
  private resolveSandboxSpawn(
    opts: SpawnOptions,
  ): { file: string; args: string[] } | { error: string } | undefined {
    if (opts.sandbox !== true || this.sandboxMode === 'off') return undefined;
    try {
      const spec = buildOsSandboxSpawnForOptions({
        options: {
          mode: this.sandboxMode,
          allowNetwork: this.sandboxAllowNetwork,
          ...(this.sandboxBackend ? { backend: this.sandboxBackend } : {}),
        },
        shell: fallbackShell(),
        shellArgs: fallbackShellArgs(opts.command),
        cwd: opts.cwd,
        workspaceRoot: opts.workspaceRoot ?? opts.cwd,
      });
      if (!spec) return undefined;
      return { file: spec.file, args: spec.args };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  /** 沙箱命令的环境：剥离凭据，并把临时目录固定到沙箱允许写的 /tmp（macOS TMPDIR 默认在 /var/folders，会被 seatbelt 拒绝） */
  private sandboxSpawnEnv(useSandbox: boolean, explicit?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (!useSandbox) return explicit ?? process.env;
    const clean = sanitizeSandboxEnv(explicit ?? process.env);
    if (platform() === 'win32') return clean;
    return { ...clean, TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp' };
  }

  /**
   * 等待终端 shell integration 就绪（参考 Cline 实现）。
   * 新创建的终端需要 1-3 秒初始化 shell integration；
   * 如果不等待，executeCommand 为 undefined，命令会降级到不可见的 child_process.spawn。
   */
  private async waitForShellIntegration(terminal: vscode.Terminal): Promise<boolean> {
    if (terminal.shellIntegration?.executeCommand) return true;
    const deadline = Date.now() + SHELL_INTEGRATION_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, SHELL_INTEGRATION_POLL_MS));
      if (terminal.shellIntegration?.executeCommand) return true;
    }
    return false;
  }

  /**
   * 脏终端消毒（用户可见终端，命令下发前调用）：上次命令超时零输出 → 疑似 shell 卡在
   * PS2 续行等待，发送 ETX (Ctrl+C) 清除未闭合的残留输入。
   * 沙箱终端改用更强的「销毁重建」策略（见 recreateSandboxTerminalIfDirty）：
   * 用户可见终端不宜直接 dispose（可能含用户自己的会话/滚动历史），保留 ETX 轻量清理。
   */
  private async sanitizeTerminalIfDirty(
    which: 'sandbox' | 'user',
    terminal: vscode.Terminal,
    agentKey: string,
  ): Promise<void> {
    const flags = which === 'sandbox' ? this.sandboxTerminalDirty : this.userTerminalDirty;
    const dirty = flags.get(agentKey) === true;
    if (!dirty) return;
    flags.set(agentKey, false);
    try {
      terminal.sendText('\x03', false);
      // 等 Ctrl+C 被 shell 评估完（参考 VS Code 的 100ms 缓冲）
      await new Promise((r) => setTimeout(r, 120));
      log.warn({ which }, 'dirty terminal sanitized: ETX sent to clear stale input (possible PS2 wait)');
    } catch (e) {
      log.warn({ which, err: String(e) }, 'terminal sanitize failed');
    }
  }

  /**
   * 脏沙箱终端重建（命令下发前调用）：上次命令超时零输出 → 终端状态不可信：
   * - shell 侧可能残留 PS2 续行输入（未闭合引号/反引号类命令）；
   * - VS Code 侧 shell integration 可能丢失执行绑定（read() 流永不结束的已知竞态，
   *   见 microsoft/vscode#316556 等）。
   * 直接销毁旧终端并在下次执行时重建：一次性复位 shell 输入 + shell integration 执行队列。
   * 旧实现只发 ETX 仅能清 shell 侧，VS Code 侧挂起状态会累积——2026-09-29 实证：
   * 同一命令文本一成一败（约 6% 间歇命中），ETX 后仍反复复发。
   */
  private async recreateSandboxTerminalIfDirty(agentKey: string): Promise<void> {
    if (this.sandboxTerminalDirty.get(agentKey) !== true) return;
    this.sandboxTerminalDirty.set(agentKey, false);
    const old = this.sandboxTerminals.get(agentKey);
    this.sandboxTerminals.delete(agentKey);
    this.sandboxShellIntegrationReady.set(agentKey, false);
    if (old) {
      try {
        old.terminal.dispose();
        log.warn('dirty sandbox terminal disposed; a fresh one will be created for next command');
      } catch (e) {
        log.warn({ err: String(e) }, 'dirty sandbox terminal dispose failed');
      }
    }
  }

  async spawn(opts: SpawnOptions): Promise<TerminalSnapshot> {
    if (this.disposed) {
      throw new Error('VscodeTerminalManager has been disposed');
    }
    const command = (opts.command ?? '').trim();
    if (!command) throw new Error('command 不能为空');

    const id = this.nextId();
    const classify = classifyCommand(command);

    const session: ManagedSession = {
      id,
      command,
      cwd: opts.cwd,
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      status: 'running',
      exitCode: null,
      signal: null,
      output: '',
      byteCount: 0,
      truncated: false,
      startedAt: Date.now(),
      classify,
      emitter: new EventEmitter(),
    };
    this.sessions.set(id, session);

    if (opts.signal?.aborted) {
      this.killSession(session);
      return this.toSnapshot(session);
    }

    // 后台命令同样响应 Stop：终止会话，避免用户中止后进程继续占用终端/CPU
    if (opts.signal) {
      const onAbort = (): void => {
        log.warn({ id, cmd: command.slice(0, 80) }, 'background bash aborted by user; killing session');
        this.killSession(session);
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
      session.emitter.once('end', () => opts.signal?.removeEventListener('abort', onAbort));
    }

    // 异步执行：创建终端 + 运行命令
    this.executeInTerminal(session, opts).catch((err) => {
      log.error({ id, err: String(err) }, 'executeInTerminal failed');
      if (session.status === 'running') {
        session.output += `\n[error] ${(err as Error).message}\n`;
        session.status = 'error';
        session.endedAt = Date.now();
        session.emitter.emit('end');
      }
    });

    return this.toSnapshot(session);
  }

  /**
   * 前台执行命令：在 VS Code 终端中可见执行，等待完成后返回完整输出。
   * 供 BashTool 非后台模式使用。
   *
   * 超时逻辑：1 层 Promise.race（参考 Cline CommandOrchestrator 方案）。
   * 前台超时会销毁终端（防止旧命令占住 shell 导致后续命令级联超时）；
   * 返回结果带 `timedOut: true` 供上层区分超时与失败。
   * 无 shell integration 时降级到 child_process.spawn。
   */
  async runCommand(opts: SpawnOptions): Promise<{
    output: string;
    exitCode: number | null;
    signal: string | null;
    /** true = 命中 timeoutMs 上限被切后台（进程未杀，可能仍在终端运行） */
    timedOut?: boolean;
  }> {
    if (this.disposed) {
      throw new Error('VscodeTerminalManager has been disposed');
    }
    const command = (opts.command ?? '').trim();
    if (!command) throw new Error('command 不能为空');
    const agentKey = this.agentKey(opts.agentId);
    log.debug(
      { cmd: command.slice(0, 80), cwd: opts.cwd, agentKey, mode: 'child_process-fallback' },
      'runCommand (foreground, child_process)',
    );
    // 沙箱前台命令统一走 child_process 降级（不再依赖 VS Code 终端 shell integration）。
    // 实测：命令（git diff/show 等）实际 5ms 完成，但 shell integration 的 execution.read()
    // 与 onDidEndTerminalShellExecution 均可能不触发（microsoft/vscode#316556/#324392），
    // 旧路径只能空等到 120s timeout 后销毁终端；child_process 路径输出/退出码/中止/超时可靠。
    // 用户显式选择「终端运行」仍走 runCommandOnUserTerminal（可见终端）。
    return this.runCommandFallback(opts);
  }

  /**
   * 在用户可见终端中前台执行命令，等待完成后返回输出与退出码。
   * 终端实例复用（单例），用户手动关闭后自动重建。
   * 用于「终端运行」模式——用户在终端面板可见执行过程，输出仍被捕获。
   *
   * 与 runCommand 的区别：
   * - runCommand 使用沙箱终端（show(false)）
   * - runCommandOnUserTerminal 使用用户可见终端（show(true)）
   *
   * cwd 语义：无论终端如何复用/漂移，每条命令都通过对齐包装在 opts.cwd（默认
   * workspaceRoot）下执行——用户可见终端常被用户手动 cd，不能依赖其当前目录。
   *
   * guard.allowMultilineShellIntegration：多行命令默认走 child_process 降级（可靠但不可见）；
   * 仅 UI「↪终端」重放这类 fire-and-forget、以“用户可见”为首要目标的调用可显式放行。
   */
  async runCommandOnUserTerminal(
    opts: SpawnOptions,
    guard: { allowMultilineShellIntegration?: boolean } = {},
  ): Promise<{
    output: string;
    exitCode: number | null;
    signal: string | null;
    /** true = 命中 timeoutMs 上限被切后台（进程未杀；用户可见终端中可能仍在前台等待输入） */
    timedOut?: boolean;
  }> {
    if (this.disposed) {
      throw new Error('VscodeTerminalManager has been disposed');
    }
    const command = (opts.command ?? '').trim();
    if (!command) throw new Error('command 不能为空');
    const agentKey = this.agentKey(opts.agentId);

    log.debug({ cmd: command.slice(0, 80), cwd: opts.cwd, agentKey }, 'runCommandOnUserTerminal');

    // 多行命令守卫：shell integration 对内嵌换行不可靠 → child_process 降级（见 hasMultilineCommand 注释）
    if (hasMultilineCommand(command) && !guard.allowMultilineShellIntegration) {
      log.warn({ cmd: command.slice(0, 80) }, 'runCommandOnUserTerminal: multiline command → child_process fallback');
      this.notifyFallback('multiline');
      return this.runCommandFallback(opts);
    }

    const terminalInfo = await this.getOrCreateUserTerminal(opts.cwd, agentKey);
    if (terminalInfo.busy) {
      log.warn({ cmd: command.slice(0, 80), agentKey }, 'user terminal busy; falling back to child_process');
      this.notifyFallback('user-terminal-busy');
      return this.runCommandFallback(opts);
    }

    let hasShellIntegration = this.userTerminalShellIntegrationReady.get(agentKey) === true;
    if (!hasShellIntegration) {
      hasShellIntegration = await this.waitForShellIntegration(terminalInfo.terminal);
      this.userTerminalShellIntegrationReady.set(agentKey, hasShellIntegration);
    }

    if (!hasShellIntegration) {
      log.warn({ cwd: opts.cwd }, 'runCommandOnUserTerminal: no shell integration, falling back to child_process');
      this.notifyFallback('no-shell-integration');
      return this.runCommandFallback(opts);
    }

    // 等待 shell integration 期间用户可能已点 Stop
    if (opts.signal?.aborted) {
      log.warn({ cmd: command.slice(0, 80), agentKey }, 'user-terminal bash aborted by user before shell integration ready');
      return { output: '', exitCode: null, signal: 'SIGTERM' };
    }

    // 确保用户能看到终端
    terminalInfo.terminal.show(true);

    // 脏终端消毒：上次超时零输出（疑似 PS2 卡死）→ 先 Ctrl+C 清理残留输入再下发
    await this.sanitizeTerminalIfDirty('user', terminalInfo.terminal, agentKey);
    terminalInfo.busy = true;
    terminalInfo.lastCommand = command;
    terminalInfo.lastActive = Date.now();

    try {
      const process = new TerminalProcess();
      let output = '';
      let sawActivity = false;

      process.on('line', (line) => {
        sawActivity = true;
        output += line + '\n';
        opts.onLine?.(line);
      });

      let timedOut = false;
      let abortedByUser = false;
      let finished = false;
      const timeoutMs = opts.timeoutMs ?? 30_000;
      // cwd 对齐：用户可见终端复用后 cwd 易被用户手动 cd 漂移
      const runPromise = process.run(terminalInfo.terminal, command, opts.cwd);
      superviseRun(process, runPromise, command);

      // Phase 2 · shell integration 无事件看门狗：read()/结束事件双双挂死时，
      // 只读安全命令在 watchdogMs 内无任何输出/完成信号就切 child_process 重试；
      // 有风险命令只提示不自动重放，避免重复执行写操作。
      const WATCHDOG = Symbol('user-terminal-watchdog');
      let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
      const watchdogPromise = new Promise<typeof WATCHDOG>((resolve) => {
        if (this.watchdogMs <= 0) return;
        watchdogTimer = setTimeout(() => {
          if (finished || timedOut || abortedByUser || sawActivity) return;
          if (!looksReadOnly(command)) {
            log.warn(
              { cmd: command.slice(0, 80), agentKey, watchdogMs: this.watchdogMs },
              'user-terminal shell integration watchdog fired; non-readonly command left to timeout',
            );
            void vscode.window.showWarningMessage(
              'DevSeeker：终端执行长时间无响应（shell integration 可能卡死），该命令非只读，未自动重试。',
            );
            return;
          }
          log.warn(
            { cmd: command.slice(0, 80), agentKey, watchdogMs: this.watchdogMs },
            'user-terminal shell integration watchdog fired; falling back to child_process',
          );
          resolve(WATCHDOG);
        }, this.watchdogMs);
        watchdogTimer.unref?.();
      });

      let timerId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<TerminalCompletionDetails>((resolve) => {
        timerId = setTimeout(() => {
          timedOut = true;
          process.continue();
          // 用户可见终端同样不能把后续命令排在旧进程后面；标记脏并销毁。
          this.userTerminalDirty.set(agentKey, true);
          try {
            terminalInfo.terminal.dispose();
          } catch {
            /* 终端可能已被用户关闭 */
          }
          // dispose() 不保证同步写入 exitStatus：从池中移除，下一条命令强制重建，
          // 否则可能继续向已销毁的终端注入命令。
          this.userTerminals.delete(agentKey);
          this.userTerminalShellIntegrationReady.set(agentKey, false);
          this.userTerminalDirty.set(agentKey, false);
          log.warn(
            { cmd: command.slice(0, 80), agentKey, outputChars: output.length },
            'foreground user-terminal timeout; terminal disposed to prevent command queue deadlock',
          );
          resolve({ exitCode: null, signal: 'SIGTERM' });
        }, timeoutMs);
      });

      // 用户 Stop：立即收口，避免用户可见终端一直停在“运行中”
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<TerminalCompletionDetails>((resolve) => {
        onAbort = (): void => {
          if (finished || abortedByUser || timedOut) return;
          abortedByUser = true;
          process.continue();
          this.userTerminalDirty.set(agentKey, true);
          try {
            terminalInfo.terminal.dispose();
          } catch {
            /* 终端可能已被用户关闭 */
          }
          this.userTerminals.delete(agentKey);
          this.userTerminalShellIntegrationReady.set(agentKey, false);
          this.userTerminalDirty.set(agentKey, false);
          log.warn({ cmd: command.slice(0, 80), agentKey }, 'user-terminal bash aborted by user; terminal disposed');
          resolve({ exitCode: null, signal: 'SIGTERM' });
        };
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener('abort', onAbort, { once: true });
      });

      const completionPromise = new Promise<TerminalCompletionDetails>((resolve) => {
        process.once('completed', (details) => {
          resolve(details ?? {});
        });
      });

      const details = await Promise.race([completionPromise, timeoutPromise, abortPromise, watchdogPromise]);
      finished = true;
      if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
      // 同 runCommand：命令已完成时清除超时定时器，防止延迟回调误标终端脏
      clearTimeout(timerId);
      if (watchdogTimer) clearTimeout(watchdogTimer);

      if (details === WATCHDOG) {
        // 卸载挂死的 shell integration 终端，避免后续命令继续排在旧执行后面
        process.continue();
        this.userTerminalDirty.set(agentKey, true);
        try {
          terminalInfo.terminal.dispose();
        } catch {
          /* 终端可能已被用户关闭 */
        }
        this.userTerminals.delete(agentKey);
        this.userTerminalShellIntegrationReady.set(agentKey, false);
        this.userTerminalDirty.set(agentKey, false);
        this.notifyFallback('user-terminal-watchdog');
        if (opts.signal?.aborted) {
          return { output: output.trimEnd(), exitCode: null, signal: 'SIGTERM' };
        }
        return this.runCommandFallback(opts);
      }

      return {
        output: output.trimEnd(),
        exitCode: details.exitCode ?? null,
        signal: (details.signal as string) ?? null,
        ...(timedOut ? { timedOut: true } : {}),
      };
    } finally {
      terminalInfo.busy = false;
    }
  }

  get(id: string, agentId?: string): TerminalSnapshot | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (agentId && s.agentId !== agentId) return undefined;
    return this.toSnapshot(s);
  }

  list(agentId?: string): TerminalSnapshot[] {
    return Array.from(this.sessions.values())
      .filter((s) => !agentId || s.agentId === agentId)
      .map((s) => this.toSnapshot(s));
  }

  kill(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (s.status !== 'running') return false;
    this.killSession(s);
    return true;
  }

  killAll(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.status === 'running') {
        this.killSession(s);
        n += 1;
      }
    }
    return n;
  }

  async waitFor(
    id: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<TerminalSnapshot | undefined> {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (s.status !== 'running') return this.toSnapshot(s);
    if (signal?.aborted) return undefined;

    const effective = Math.max(0, Math.floor(timeoutMs));
    return await new Promise<TerminalSnapshot | undefined>((resolve) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        s.emitter.off('end', onEnd);
        signal?.removeEventListener('abort', onAbort);
      };
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.toSnapshot(s));
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(undefined);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.toSnapshot(s));
      }, effective);
      timer.unref?.();
      s.emitter.once('end', onEnd);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** v3.1.0 · 成员销毁时释放其独立终端与后台 session。 */
  releaseAgent(agentId: string): void {
    const key = this.agentKey(agentId);
    for (const info of [this.sandboxTerminals.get(key), this.userTerminals.get(key)]) {
      try {
        info?.terminal.dispose();
      } catch {
        /* ignore */
      }
    }
    this.sandboxTerminals.delete(key);
    this.sandboxShellIntegrationReady.delete(key);
    this.sandboxTerminalDirty.delete(key);
    this.userTerminals.delete(key);
    this.userTerminalShellIntegrationReady.delete(key);
    this.userTerminalDirty.delete(key);
    for (const s of this.sessions.values()) {
      if (s.agentId === agentId && s.status === 'running') this.killSession(s);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.killAll();
    for (const info of [...this.sandboxTerminals.values(), ...this.userTerminals.values()]) {
      try {
        info.terminal.dispose();
      } catch {
        /* ignore */
      }
    }
    this.sandboxTerminals.clear();
    this.sandboxShellIntegrationReady.clear();
    this.sandboxTerminalDirty.clear();
    this.userTerminals.clear();
    this.userTerminalShellIntegrationReady.clear();
    this.userTerminalDirty.clear();
    this.disposables.forEach((d) => d.dispose());
  }

  // ─────────── internals ───────────

  private nextId(): string {
    this.counter += 1;
    const rnd = Math.random().toString(36).slice(2, 6);
    return `vterm-${Date.now().toString(36)}-${this.counter}-${rnd}`;
  }

  /**
   * 获取或创建沙箱单终端。整个 `VscodeTerminalManager` 生命周期内只建一个终端，
   * 所有前台命令（runCommand / executeInTerminal）都复用它。
   *
   * cwd 参数仅在首次创建时生效。注意：`shellIntegration.executeCommand()` 是在终端
   * 「当前工作目录」执行命令（并非“每个命令独立目录”）——复用终端时 cwd 会漂移，
   * 因此每条命令由 `TerminalProcess.run(command, alignCwd)` 通过
   * `wrapCommandWithCwd` 逐条包装对齐（见该函数注释）。
   * 终端被用户手动关闭后会自动重建。
   */
  private async getOrCreateTerminal(cwd: string, agentKey: string): Promise<TerminalInfo> {
    const existing = this.sandboxTerminals.get(agentKey);
    if (existing && !this.isTerminalClosed(existing.terminal)) {
      return existing;
    }

    log.info({ cwd, agentKey }, 'Creating sandbox terminal for agent');
    const info = TerminalRegistry.createTerminal(
      cwd,
      undefined,
      `DevSeeker (沙箱:${this.agentLabel(agentKey)})`,
    );
    // 沙箱终端创建后隐藏回终端面板，不抢前台焦点
    info.terminal.show(false);
    this.sandboxTerminals.set(agentKey, info);
    this.sandboxShellIntegrationReady.set(agentKey, false);
    return info;
  }

  /**
   * 获取或创建用户可见单终端。与沙箱终端独立。
   * 整个 `VscodeTerminalManager` 生命周期内只建一个。
   * 终端创建后 show(true) 让用户可见。
   */
  private async getOrCreateUserTerminal(cwd: string, agentKey: string): Promise<TerminalInfo> {
    const existing = this.userTerminals.get(agentKey);
    if (existing && !this.isTerminalClosed(existing.terminal)) {
      return existing;
    }

    log.info({ cwd, agentKey }, 'Creating user-visible terminal for agent');
    const info = TerminalRegistry.createTerminal(
      cwd,
      undefined,
      `DevSeeker (终端:${this.agentLabel(agentKey)})`,
    );
    // 用户可见终端：显示在终端面板，不抢焦点但用户能看到
    info.terminal.show(true);
    this.userTerminals.set(agentKey, info);
    this.userTerminalShellIntegrationReady.set(agentKey, false);
    return info;
  }

  /** 检查 VS Code 终端是否已关闭（exitStatus 非 undefined） */
  private isTerminalClosed(terminal: vscode.Terminal): boolean {
    return terminal.exitStatus !== undefined;
  }

  /**
   * 在指定的 VS Code 终端中异步执行命令（用于 is_background 模式或用户终端模式）。
   * 与 executeInTerminal 的区别：不通过 getOrCreateTerminal 获取沙箱终端，
   * 而是直接使用传入的 terminalInfo。
   */
  private async executeInTerminalWithInfo(
    session: ManagedSession,
    opts: SpawnOptions,
    terminalInfo: TerminalInfo,
    sandboxKey?: string,
  ): Promise<void> {
    if (session.status !== 'running' || opts.signal?.aborted) return;
    // 多行命令守卫：shell integration 对内嵌换行不可靠 → child_process 降级（见 hasMultilineCommand 注释）。
    // 注意：此处不设置 session.terminalInfo，避免 killSession 时向无关终端发送 Ctrl+C。
    if (hasMultilineCommand(opts.command)) {
      log.warn({ id: session.id, cmd: opts.command.slice(0, 80) }, 'multiline command → executeFallback');
      this.notifyFallback('multiline');
      await this.executeFallback(session, opts);
      return;
    }

    session.terminalInfo = terminalInfo;

    // shellIntegration 已确认就绪过 → 跳过等待；外部终端没有池化状态，重新探测
    let hasShellIntegration = sandboxKey
      ? this.sandboxShellIntegrationReady.get(sandboxKey) === true
      : false;
    if (!hasShellIntegration) {
      hasShellIntegration = await this.waitForShellIntegration(terminalInfo.terminal);
      if (sandboxKey) this.sandboxShellIntegrationReady.set(sandboxKey, hasShellIntegration);
    }

    // 等待期间可能被用户 Stop / 会话被 kill：不要继续在终端里注入命令
    if (session.status !== 'running' || opts.signal?.aborted) {
      terminalInfo.busy = false;
      return;
    }

    if (hasShellIntegration) {
      terminalInfo.busy = true;
      terminalInfo.lastCommand = opts.command;
      terminalInfo.lastActive = Date.now();

      const process = new TerminalProcess();
      session.process = process;

      process.on('line', (line) => {
        session.output += line + '\n';
        session.byteCount = session.output.length;
        opts.onLine?.(line);
      });

      const completionPromise = new Promise<void>((resolve) => {
        process.once('completed', (details) => {
          session.exitCode = details?.exitCode ?? null;
          session.signal = (details?.signal as string) ?? null;
          resolve();
        });
      });

      // cwd 对齐：后台/用户终端模式同样在复用终端中执行，cwd 可能漂移
      const runPromise = process.run(terminalInfo.terminal, opts.command, opts.cwd);
      superviseRun(process, runPromise, opts.command);

      if (opts.timeoutMs && opts.timeoutMs > 0) {
        session.timeoutTimer = setTimeout(() => {
          if (session.status === 'running') {
            log.info({ id: session.id, timeoutMs: opts.timeoutMs }, 'session timeout; continuing');
            process.continue();
            // 零输出超时：疑似卡在输入等待（含 PS2）→ 若跑在沙箱复用终端上，标记脏，
            // 下一条前台命令执行前自动 Ctrl+C 清理（与前台超时同策略；会话状态已报 killed，
            // 此处使实际终端状态与报告对齐，避免后续命令被吞）
            if (!session.output.trim() && sandboxKey) {
              this.sandboxTerminalDirty.set(sandboxKey, true);
              log.warn({ id: session.id, sandboxKey }, 'background zero-output timeout; sandbox terminal marked dirty');
            }
            process.emit('completed', { exitCode: null, signal: 'SIGTERM' });
          }
        }, opts.timeoutMs);
        session.timeoutTimer.unref?.();
      }

      await completionPromise;
      clearTimeout(session.timeoutTimer);

      if (session.status === 'running') {
        session.status = session.signal ? 'killed' : 'exited';
      }
      session.endedAt = Date.now();
      terminalInfo.busy = false;
      session.emitter.emit('end');
    } else {
      log.warn({ cwd: opts.cwd }, `Shell integration not available after ${SHELL_INTEGRATION_TIMEOUT_MS}ms, falling back`);
      this.notifyFallback('no-shell-integration');
      await this.executeFallback(session, opts);
    }
  }

  /**
   * 在 VS Code 沙箱终端中异步执行命令（用于 is_background 模式）。
   */
  private async executeInTerminal(session: ManagedSession, opts: SpawnOptions): Promise<void> {
    if (session.status !== 'running' || opts.signal?.aborted) return;
    // 沙箱后台命令也统一走 child_process：避免与前台/其他后台命令争用同一沙箱终端，
    // 消除 sandbox terminal busy / shell integration 挂起，且每个后台 session 独立进程与输出。
    log.debug({ id: session.id, cmd: opts.command.slice(0, 80) }, 'spawn → executeFallback (child_process)');
    await this.executeFallback(session, opts);
  }

  /**
   * 在指定外部终端上创建后台 session 并执行命令。
   * 用于「终端运行」模式：命令在用户终端中执行，输出仍被系统捕获。
   */
  async spawnOnTerminal(terminal: vscode.Terminal, opts: SpawnOptions): Promise<TerminalSnapshot> {
    if (this.disposed) {
      throw new Error('VscodeTerminalManager has been disposed');
    }
    const command = (opts.command ?? '').trim();
    if (!command) throw new Error('command 不能为空');

    const id = this.nextId();
    const classify = classifyCommand(command);

    const session: ManagedSession = {
      id,
      command,
      cwd: opts.cwd,
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      status: 'running',
      exitCode: null,
      signal: null,
      output: '',
      byteCount: 0,
      truncated: false,
      startedAt: Date.now(),
      classify,
      emitter: new EventEmitter(),
    };
    this.sessions.set(id, session);

    if (opts.signal?.aborted) {
      this.killSession(session);
      return this.toSnapshot(session);
    }

    if (opts.signal) {
      const onAbort = (): void => {
        log.warn({ id, cmd: command.slice(0, 80) }, 'background bash aborted by user; killing session');
        this.killSession(session);
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
      session.emitter.once('end', () => opts.signal?.removeEventListener('abort', onAbort));
    }

    // 将 vscode.Terminal 包装为 TerminalInfo
    const terminalInfo: TerminalInfo = {
      id: -1, // 外部终端，无 registry id
      terminal,
      busy: false,
      lastCommand: '',
      lastActive: Date.now(),
    };

    this.executeInTerminalWithInfo(session, opts, terminalInfo).catch((err) => {
      log.error({ id, err: String(err) }, 'executeInTerminalWithInfo failed');
      if (session.status === 'running') {
        session.output += `\n[error] ${(err as Error).message}\n`;
        session.status = 'error';
        session.endedAt = Date.now();
        session.emitter.emit('end');
      }
    });

    return this.toSnapshot(session);
  }

  /**
   * 降级执行：使用 child_process.spawn（保留原 TerminalPool 行为）。
   */
  private async executeFallback(session: ManagedSession, opts: SpawnOptions): Promise<void> {
    if (session.status !== 'running' || opts.signal?.aborted) return;
    // 降级 shell：POSIX 优先用户 $SHELL（与终端语义对齐），Windows=powershell.exe（见 fallbackShell）
    const shell = fallbackShell();
    const shellArgs = fallbackShellArgs(opts.command);
    const sandbox = this.resolveSandboxSpawn(opts);
    if (sandbox && 'error' in sandbox) {
      session.status = 'error';
      session.endedAt = Date.now();
      session.output += `[sandbox] ${sandbox.error}\n`;
      session.emitter.emit('end');
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(sandbox?.file ?? shell, sandbox?.args ?? shellArgs, {
        cwd: opts.cwd,
        env: this.sandboxSpawnEnv(Boolean(sandbox), opts.env),
        windowsHide: true,
        // POSIX：独立进程组，killSession/Stop 时整组终止，避免后台 npm run dev 的孙进程残留
        detached: platform() !== 'win32',
      });
    } catch (e) {
      session.status = 'error';
      session.endedAt = Date.now();
      session.output += `spawn failed: ${(e as Error).message}\n`;
      session.emitter.emit('end');
      return;
    }

    session.childProcess = child;

    child.stdout?.on('data', (buf: Buffer) => {
      const text = buf.toString('utf-8');
      session.output += text;
      session.byteCount = session.output.length;
      opts.onLine?.(text);
    });
    child.stderr?.on('data', (buf: Buffer) => {
      const text = buf.toString('utf-8');
      session.output += text;
      session.byteCount = session.output.length;
      opts.onLine?.(text);
    });

    child.on('error', (err) => {
      session.output += `\n[error] ${err.message}\n`;
      if (session.status === 'running') {
        session.status = 'error';
        session.endedAt = Date.now();
        session.emitter.emit('end');
      }
    });

    const onExitOrClose = (code: number | null, sig: NodeJS.Signals | null): void => {
      if (session.endedAt !== undefined) return;
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        session.killTimer = undefined;
      }
      if (session.timeoutTimer) {
        clearTimeout(session.timeoutTimer);
        session.timeoutTimer = undefined;
      }
      if (session.status === 'running') {
        session.status = sig ? 'killed' : 'exited';
      }
      session.exitCode = code;
      session.signal = sig ?? null;
      session.endedAt = Date.now();
      session.emitter.emit('end');
    };
    child.on('exit', onExitOrClose);
    child.on('close', onExitOrClose);

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      session.timeoutTimer = setTimeout(() => {
        if (session.status === 'running') {
          this.killSession(session);
        }
      }, opts.timeoutMs);
      session.timeoutTimer.unref?.();
    }
  }

  /**
   * 前台降级执行（child_process.spawn），等待完成。
   */
  private runCommandFallback(opts: SpawnOptions): Promise<{
    output: string;
    exitCode: number | null;
    signal: string | null;
    /** M6-3 · D-11：与终端路径同口径，超时被杀时为 true（bash 据此归类 TOOL.EXEC.TIMEOUT） */
    timedOut?: boolean;
  }> {
    return new Promise((resolve) => {
      // 降级 shell：POSIX 优先用户 $SHELL（与终端语义对齐），Windows=powershell.exe（见 fallbackShell）
      const shell = fallbackShell();
      const shellArgs = fallbackShellArgs(opts.command);
      const sandbox = this.resolveSandboxSpawn(opts);
      if (sandbox && 'error' in sandbox) {
        resolve({ output: `[sandbox] ${sandbox.error}\n`, exitCode: 1, signal: null });
        return;
      }

      const chunks: Buffer[] = [];

      const child = spawn(sandbox?.file ?? shell, sandbox?.args ?? shellArgs, {
        cwd: opts.cwd,
        env: this.sandboxSpawnEnv(Boolean(sandbox), opts.env),
        windowsHide: true,
        // POSIX：独立进程组，超时/中止时可 kill(-pid) 整组终止（与 hook executor 同策略），
        // 避免只杀外层 shell 后孙进程仍持有 stdout/stderr 管道，使 close 永远不来。
        detached: platform() !== 'win32',
      });

      const append = (buf: Buffer) => {
        chunks.push(buf);
      };
      const onLineFallback = opts.onLine;
      child.stdout?.on('data', (buf: Buffer) => {
        append(buf);
        if (onLineFallback) {
          const text = buf.toString('utf-8');
          onLineFallback(text);
        }
      });
      child.stderr?.on('data', (buf: Buffer) => {
        append(buf);
        if (onLineFallback) {
          const text = buf.toString('utf-8');
          onLineFallback(text);
        }
      });

      let timedOut = false;
      let finished = false;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const pid = child.pid;
      const terminator = pid !== undefined ? createProcessTreeTerminator(pid) : undefined;
      /** 超时/中止后的排空窗口：SIGTERM 后短暂收集缓冲输出，到期强制 SIGKILL 并收口 */
      const KILL_DRAIN_MS = 150;

      const finishAfterTermination = (): void => {
        if (finished) return;
        if (pid !== undefined) terminator?.kill('SIGKILL');
        else {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        finished = true;
        if (timer) clearTimeout(timer);
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        opts.signal?.removeEventListener('abort', onAbort);
        const output = Buffer.concat(chunks).toString('utf-8');
        resolve({
          output,
          exitCode: null,
          signal: 'SIGTERM',
          ...(timedOut ? { timedOut: true } : {}),
        });
        // 已按超时返回：释放 stdio 管道与句柄，避免逃逸孙进程继续占住流触发 close 挂起
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        try { child.unref(); } catch { /* ignore */ }
        terminator?.dispose();
      };

      const beginTermination = (): void => {
        if (pid !== undefined) terminator?.kill('SIGTERM');
        else {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
        if (drainTimer) return;
        drainTimer = setTimeout(finishAfterTermination, KILL_DRAIN_MS);
      };

      const onAbort = (): void => {
        if (finished || timedOut) return;
        timedOut = true;
        log.warn({ cmd: opts.command.slice(0, 80) }, 'fallback bash aborted by user; killing process tree');
        beginTermination();
      };
      if (opts.signal?.aborted) onAbort();
      else opts.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = opts.timeoutMs
        ? setTimeout(() => {
            if (finished || timedOut) return;
            timedOut = true;
            beginTermination();
          }, opts.timeoutMs)
        : undefined;

      child.on('error', (err) => {
        if (finished) return;
        if (timer) clearTimeout(timer);
        if (drainTimer) clearTimeout(drainTimer);
        finished = true;
        opts.signal?.removeEventListener('abort', onAbort);
        terminator?.dispose();
        // exitCode=-1 明确标记“进程根本没起来”：不能返回 null，
        // 否则上层（bash.ts 视 null 为不失败）会把 spawn 失败当成成功。
        resolve({ output: `spawn failed: ${err.message}`, exitCode: -1, signal: null });
      });

      child.on('close', (code, sig) => {
        if (finished) return;
        if (timer) clearTimeout(timer);
        if (drainTimer) clearTimeout(drainTimer);
        finished = true;
        opts.signal?.removeEventListener('abort', onAbort);
        terminator?.dispose();
        const output = Buffer.concat(chunks).toString('utf-8');
        resolve({
          output,
          exitCode: timedOut ? null : (code ?? (sig ? 128 : null)),
          signal: timedOut ? 'SIGTERM' : (sig as string | null),
          ...(timedOut ? { timedOut: true } : {}),
        });
      });
    });
  }

  private killSession(session: ManagedSession): void {
    if (session.status === 'running') {
      session.status = 'killed';
    }

    // 如果有 VS Code 终端进程，发送 Ctrl+C
    if (session.terminalInfo) {
      try {
        session.terminalInfo.terminal.sendText('\x03', false); // Ctrl+C
      } catch { /* ignore */ }
      session.terminalInfo.busy = false;
    }

    // 如果有 child_process 降级进程，kill 它
    if (session.childProcess) {
      const child = session.childProcess;
      if (platform() === 'win32' && child.pid !== undefined) {
        // Windows：与 TerminalPool 一致，包装 shell 下目标命令是孙子进程，必须整树终止。
        // 不再排「裸 PID 延时重试」：那时 shell 已退出，重试对逃逸子进程无效，
        // 反而可能因 PID 复用误杀无关进程。
        killProcessTreeWindows(child.pid);
      } else {
        const terminator = child.pid !== undefined
          ? createProcessTreeTerminator(child.pid)
          : undefined;
        if (session.killTimer) clearTimeout(session.killTimer);
        if (terminator) {
          terminator.kill('SIGTERM');
          session.killTimer = setTimeout(() => {
            terminator.kill('SIGKILL');
            terminator.dispose();
          }, 2000);
        } else {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          session.killTimer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }, 2000);
        }
        session.killTimer.unref?.();
      }
    }

    // 如果有 TerminalProcess，continue 它
    if (session.process) {
      try { session.process.continue(); } catch { /* ignore */ }
    }

    session.endedAt = Date.now();
    session.emitter.emit('end');
  }

  private toSnapshot(s: ManagedSession): TerminalSnapshot {
    const endedAt = s.endedAt;
    return {
      id: s.id,
      status: s.status,
      command: s.command,
      cwd: s.cwd,
      exitCode: s.exitCode,
      signal: s.signal,
      byteCount: s.byteCount,
      truncated: s.truncated,
      output: s.output,
      elapsedMs: (endedAt ?? Date.now()) - s.startedAt,
      startedAt: s.startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      classify: s.classify,
    };
  }
}

// ─────────── 剪贴板回退辅助 ───────────

/**
 * 使用剪贴板快照获取终端当前内容（Cline fallback 方案）。
 * shell integration 捕获失败时回退到此方法。
 */
async function captureTerminalOutput(): Promise<string | undefined> {
  let originalClipboard: string | undefined;
  try {
    originalClipboard = await vscode.env.clipboard.readText();
  } catch {
    // 剪贴板读失败，skip
  }

  try {
    await vscode.commands.executeCommand('workbench.action.terminal.selectAll');
    await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
    await vscode.commands.executeCommand('workbench.action.terminal.clearSelection');

    const terminalContents = (await vscode.env.clipboard.readText()).trim();
    if (!terminalContents || terminalContents === originalClipboard) {
      return undefined;
    }
    return terminalContents;
  } catch (e) {
    log.warn({ err: String(e) }, 'captureTerminalOutput failed');
    return undefined;
  } finally {
    if (originalClipboard !== undefined) {
      try {
        await vscode.env.clipboard.writeText(originalClipboard);
      } catch { /* ignore */ }
    }
  }
}
