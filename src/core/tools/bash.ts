/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * bash 工具（跨平台：Windows=PowerShell / POSIX=sh）
 *
 * 来源：DESIGN §M9.2 destructive 工具（但 MVP 通过黑名单放行常见命令）
 *
 * 行为：
 * - 在 workspaceRoot 下执行单行命令
 * - 超时上限 120s，默认 30s
 * - 合并 stdout/stderr 输出，总量 >32KB 时截断
 * - 命中危险模式黑名单（rm -rf / format / shutdown / git reset --hard 等）→ 拒绝
 *
 * 安全：
 * - cwd 默认 = workspaceRoot；允许 cwd 参数但必须在工作区内
 * - 不暴露 shell=true 默认环境（Windows 用 powershell -NoProfile -NonInteractive）
 * - 取消信号：signal.abort → kill 子进程
 *
 * 注意：
 * - 本工具 safetyLevel='destructive'，但 dangerous=false，因此 ToolRunner 不走审批拦截
 * - 后续接入 UI 审批后，应切换为 dangerous=true，移除本地黑名单
 */

import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';
import { getLogger } from '../../infra/logger.js';
import { classifyCommand, findBlacklistReason } from './safety-classifier.js';
import { findWorkspaceMutationReason } from '../subagent/delegate-guards.js';
import type { ITerminalPool } from './terminal-pool.js';
import { VscodeTerminalManager, hasMultilineCommand, fallbackShell } from './vscode-terminal.js';
import {
  detectSandboxingError,
  makeAuditEntry,
  type SandboxApprovalGate,
  type SandboxAuditSink,
} from './sandbox.js';

const log = getLogger('tool.bash');

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 32 * 1024; // 32 KB

/** 危险命令正则黑名单 —— 命中即拒绝 */
const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  // 递归删除
  { pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f?|-[a-zA-Z]*f[a-zA-Z]*r)/i, reason: 'rm -r/-rf 禁止使用' },
  { pattern: /\brimraf\b/i, reason: 'rimraf 禁止使用' },
  { pattern: /\brmdir\s+\/s/i, reason: 'rmdir /s 禁止使用' },
  { pattern: /\bremove-item\b[^|;&]*\s-(recurse|force)/i, reason: 'Remove-Item -Recurse/-Force 禁止使用' },
  { pattern: /\bdel\s+\/s\b/i, reason: 'del /s 禁止使用' },
  // 磁盘破坏
  { pattern: /\b(mkfs|format)\b/i, reason: 'mkfs/format 禁止使用' },
  { pattern: /\bdd\s+if=/i, reason: 'dd 禁止使用' },
  // 系统控制
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: 'shutdown/reboot 禁止使用' },
  // git 危险操作
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: 'git reset --hard 禁止使用' },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/i, reason: 'git clean -f 禁止使用' },
  { pattern: /\bgit\s+push\b[^|;&]*--force\b/i, reason: 'git push --force 禁止使用' },
  { pattern: /\bgit\s+push\b[^|;&]*\s-f(\s|$)/i, reason: 'git push -f 禁止使用' },
  // 全局安装
  { pattern: /\bsudo\b/i, reason: 'sudo 禁止使用' },
  // 下载后执行
  { pattern: /\b(curl|wget|iwr|invoke-webrequest)\b[^|;&]*\|[^|;&]*\b(bash|sh|pwsh|powershell|cmd)\b/i,
    reason: 'curl|bash / wget|sh 管道执行远程脚本禁止使用' },
];

export interface BashArgs {
  command: string;
  cwd?: string;
  timeout_ms?: number;
  /** W7b4a: true → 走 TerminalPool 立即返回 terminal_id，不阻塞 tool_call */
  is_background?: boolean;
  /** W7b4a: 显式声明危险命令，强制走 confirm（DESIGN §M9.6.1） */
  has_risk?: boolean;
  /** W9.13: 请求沙箱升级（DESIGN §M9.6.2） */
  required_permissions?: 'all';
  /** W9.13: 解析的命令名数组，便于审计 */
  command_names?: string[];
  /**
   * 终端执行模式：
   * - 'user_visible'：在用户可见终端执行（执行过程展示在终端面板）、捕获输出
   * - 缺省或 'sandbox'：在沙箱终端执行（隐藏终端面板）
   */
  terminalMode?: 'sandbox' | 'user_visible';
}

const parameters = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description:
        '要执行的 shell 命令（Windows 使用 PowerShell，其他系统使用 sh），必须单行（多条语句用 ; 或 && 串接；多行脚本先写入文件再执行）。禁用 rm -rf / format / shutdown / git reset --hard / sudo / curl|bash 等危险模式。',
    },
    cwd: {
      type: 'string',
      description:
        '工作目录，相对路径相对于工作区根。缺省 = 工作区根。',
    },
    timeout_ms: {
      type: 'integer',
      minimum: 1000,
      maximum: MAX_TIMEOUT_MS,
      description: `执行超时（毫秒），默认 ${DEFAULT_TIMEOUT_MS}，上限 ${MAX_TIMEOUT_MS}。前台命令超时会销毁对应终端并返回 TOOL.EXEC.TIMEOUT，避免后续命令排队卡死；长命令请用 is_background=true，其超时语义为命令最长存活时间，默认无上限。`,
    },
    is_background: {
      type: 'boolean',
      description:
        'true 则在后台运行并立即返回 terminal_id，可用 get_terminal_output 轮询；false（默认）阻塞直至结束或超时。长时间运行的服务（watch/dev server/tail）建议 true。',
    },
    has_risk: {
      type: 'boolean',
      description:
        '模型自评命令是否有潜在破坏性（删除/写入/提交/部署）。true 会触发 confirm 审批（即使命令未命中风险规则）。',
    },
    required_permissions: {
      type: 'string',
      enum: ['all'],
      description:
        "请求沙箱升级（DESIGN §M9.6.2）。仅当命令在沙箱内失败且模型确认为沙箱拦截导致时设为 'all'。会触发用户批准弹窗与 escalated=true 审计记录。不可用于绕过黑名单。",
    },
    command_names: {
      type: 'array',
      items: { type: 'string' },
      description: '解析的命令名数组（如 ["pip","install"]），便于沙箱审计和风险分类。',
    },
  },
  required: ['command'],
  additionalProperties: false,
} as const;

/**
 * BashTool 依赖（可选：未注入则 is_background=true 会降级为同步执行并在输出里提示）。
 */
export interface BashToolDeps {
  terminalManager?: VscodeTerminalManager;
  /** W9.13: 沙箱升级审批门（required_permissions='all' 时触发） */
  sandboxGate?: SandboxApprovalGate;
  /** W9.13: 升级命令审计写入 */
  sandboxAudit?: SandboxAuditSink;
}

export class BashTool implements ITool<BashArgs, ToolResult> {
  readonly name = 'bash';
  readonly description =
    '在工作区根执行单行 shell 命令（Windows=PowerShell, 其他=sh）。返回合并的 stdout/stderr 与 exit code。有黑名单拦截（rm -rf、format、shutdown、git reset --hard、sudo 等）。command 必须是单行：多条语句用 ; 或 && 串接；需要多行脚本时先写入脚本文件再执行（含内嵌换行的命令无法可靠跟踪输出与退出码）。引号/反引号必须成对闭合：双引号内出现未配对的反引号（如 Markdown 代码块 ```）会被语法预检拒绝；包含反引号文本时用单引号包裹或转义。注意结果性退出码：grep 无匹配时退出码为 1（grep 约定 0=有匹配/1=无匹配/2=错误），若希望无匹配也按成功返回，命令末尾追加 " || true"（如 grep -c PAT file || true）；条件判断为假、diff 有差异同理。对于上传、下载、编译、打包等长时间执行的命令，请设置 is_background=true 避免超时，再用 get_terminal_output 等轮询获取结果。';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'destructive';
  // 由 ToolRunner 的 decideApproval 统一管理审批。
  // 工具级 dangerous 不再短路所有命令——safety-classifier 会按具体命令归类 safe/risky，
  // bash 工具本身只负责黑名单拦截（bash.ts execute 中 classifyCommand）。
  readonly dangerous = false;
  /**
   * 在 1 层超时架构下，executionTimeoutMs 直接设为 MAX_TIMEOUT_MS。
   * ToolRunner 的 withTimeout 作为兜底安全网，不再需要 +5000 垫片。
   */
  readonly executionTimeoutMs = MAX_TIMEOUT_MS;

  private readonly terminalManager: VscodeTerminalManager | undefined;
  private readonly sandboxGate: SandboxApprovalGate | undefined;
  private readonly sandboxAudit: SandboxAuditSink | undefined;

  constructor(deps?: BashToolDeps) {
    this.terminalManager = deps?.terminalManager;
    this.sandboxGate = deps?.sandboxGate;
    this.sandboxAudit = deps?.sandboxAudit;
  }

  async execute(args: BashArgs, ctx: ToolContext): Promise<ToolResult> {
    // 1. 参数校验
    if (!args || typeof args.command !== 'string' || !args.command.trim()) {
      return fail(ErrorCodes.TOOL_ARGS_INVALID, 'command 不能为空');
    }
    const command = args.command.trim();

    const timeout =
      typeof args.timeout_ms === 'number' && Number.isInteger(args.timeout_ms)
        ? Math.min(MAX_TIMEOUT_MS, Math.max(1000, args.timeout_ms))
        : DEFAULT_TIMEOUT_MS;

    // 2. 命令级安全分级（classifier 为权威）
    const safety = classifyCommand(command);
    if (safety === 'blacklisted') {
      const reason = findBlacklistReason(command) ?? 'command blacklisted';
      return fail(
        ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
        `命令被安全策略拒绝：${reason}`,
      );
    }
    // 2b. 子代理 bash 写守卫（自动拒绝，**不弹审批**）
    //   设计：子代理的编辑动作必须走编辑工具（写前快照 + 审批门都在那里），
    //   bash 一律不放宽写权限，否则可绕过 approvalGate / checkpoint。
    //   命中写类命令 → 立即拒绝并引导改用只读方式；测试/构建/读取类自动放行。
    if (ctx.delegate && !ctx.delegate.allowBashWrite) {
      const mutation = findWorkspaceMutationReason(command);
      if (mutation) {
        return fail(
          ErrorCodes.SUBAGENT_TOOL_NOT_ALLOWED,
          `子代理（${ctx.delegate.role}）在 bash 中是只读角色，拒绝执行会修改工作区的命令：${mutation}。`
          + '请改用只读方式（读取 / 运行测试 / 构建 / git status|diff|log）获取信息；'
          + '需要改动代码请用编辑工具（search_replace / write_file / append_file / delete_file）落地，'
          + '每个写入都会经过主会话审批门与 checkpoint；无写权限时把改动写进最终报告，由主 Agent 执行。',
        );
      }
    }
    // 兼容：历史 DANGEROUS_PATTERNS 已被 classifier 覆盖（保留数组仅供阅读）
    void DANGEROUS_PATTERNS;

    // 2c. 命令解析完整性自检（POSIX，noexec 预检）：拦截会让交互终端卡死的「未闭合」类命令。
    // 实测（2026-09-29）：`echo "... ``` ..."` 中双引号内的未配对反引号会被 shell 判定为
    // 输入不完整 → 进入 PS2 续行等待 → 命令永不执行 → 工具 120s 超时，
    // 且卡死状态会污染复用终端、吞掉后续命令。
    const parseCheck = await checkCommandParseComplete(command);
    if (parseCheck.incomplete) {
      return fail(
        ErrorCodes.TOOL_ARGS_INVALID,
        `命令解析不完整（shell 语法自检：${parseCheck.detail}）。此类命令会让交互式终端进入续行等待（PS2）卡死并超时。` +
        '最常见原因：双引号字符串内有未闭合的反引号（如 Markdown 代码块 ```）或引号未配对。' +
        '修复：把命令中的反引号转义为 \\`，或改用 $(...) / 单引号包裹，检查引号配对后重试。',
      );
    }

    // 2.1 W9.13 沙箱升级审批：required_permissions='all'
    //  - 黑名单已在上方拦截；此处仅处理 non-blacklisted 命令的 escalation
    //  - 没注入 sandboxGate 时：保守拒绝（UI 未就绪）
    const escalated = args.required_permissions === 'all';
    let escalationApproved = false;
    if (escalated) {
      const commandNames = Array.isArray(args.command_names)
        ? args.command_names.filter((s): s is string => typeof s === 'string')
        : [];
      if (!this.sandboxGate) {
        const denied = makeAuditEntry(
          { command, commandNames, cwd: args.cwd, reason: 'no gate configured' },
          { approved: false, reason: 'no sandbox gate configured' },
          { taskId: ctx.taskId },
        );
        await this.sandboxAudit?.append(denied).catch(() => undefined);
        return fail(
          ErrorCodes.TOOL_SANDBOX_ESCALATION_DENIED,
          '沙箱升级被拒绝：审批门未配置。请改用沙箱内命令。',
        );
      }
      const decision = await this.sandboxGate({
        command,
        commandNames,
        cwd: args.cwd,
      });
      const entry = makeAuditEntry(
        { command, commandNames, cwd: args.cwd },
        decision,
        { taskId: ctx.taskId },
      );
      await this.sandboxAudit?.append(entry).catch((e) =>
        log.warn({ err: String(e) }, 'sandbox audit append failed'),
      );
      if (!decision.approved) {
        return fail(
          ErrorCodes.TOOL_SANDBOX_ESCALATION_DENIED,
          `沙箱升级被用户拒绝${decision.reason ? `：${decision.reason}` : ''}`,
        );
      }
      escalationApproved = true;
      log.info(
        { cmd: preview(command), commandNames },
        'sandbox escalation approved',
      );
    }

    // 3. 工作区边界
    if (!ctx.workspaceRoot) {
      return fail(
        ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
        '未打开工作区，无法执行命令',
      );
    }

    const rootReal = await safeRealpath(ctx.workspaceRoot);
    let cwdAbs = ctx.workspaceRoot;
    if (args.cwd && args.cwd.trim()) {
      cwdAbs = isAbsolute(args.cwd)
        ? resolvePath(args.cwd)
        : resolvePath(ctx.workspaceRoot, args.cwd);
      let cwdReal: string;
      try {
        cwdReal = await fs.realpath(cwdAbs);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          return fail(ErrorCodes.TOOL_PATH_INVALID, `cwd 不存在：${args.cwd}`);
        }
        return fail(
          ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
          `cwd 访问失败：${(e as Error).message}`,
        );
      }
      const relCwd = relative(rootReal, cwdReal);
      if (relCwd.startsWith('..') || isAbsolute(relCwd)) {
        return fail(
          ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
          `拒绝在工作区外执行：cwd=${args.cwd}`,
        );
      }
      cwdAbs = cwdReal;
    }

    if (ctx.signal.aborted) {
      return fail(ErrorCodes.TASK_LOOP_ABORTED, '任务已取消');
    }

    // 4. is_background 分支：走 VscodeTerminalManager 立即返回
    if (args.is_background === true) {
      if (!this.terminalManager) {
        return fail(
          ErrorCodes.TOOL_EXEC_FAILED,
          'is_background=true 需 VscodeTerminalManager 注入；当前未启用。请改用 is_background=false。',
        );
      }
      const timeoutOpt =
        typeof args.timeout_ms === 'number' && Number.isInteger(args.timeout_ms)
          ? Math.max(1000, args.timeout_ms)
          : undefined;
      const snapshot = await this.terminalManager.spawn({
        command,
        cwd: cwdAbs,
        ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
        // WP-10 · OS 级沙箱：未升级（普通沙箱模式）时启用；required_permissions='all'
        // 经用户批准后绕过 OS 沙箱但仍走黑名单/审计。
        sandbox: !escalationApproved,
        ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
        ...(timeoutOpt !== undefined ? { timeoutMs: timeoutOpt } : {}),
        signal: ctx.signal,
      });
      const header =
        `$ ${preview(command)}\n` +
        `[background] terminal_id=${snapshot.id} status=${snapshot.status}\n` +
        (hasMultilineCommand(command)
          ? '[note] 含内嵌换行 → 已用 child_process 降级执行（shell integration 多行不可靠）\n'
          : '') +
        `使用 get_terminal_output({ terminal_id: "${snapshot.id}" }) 读取输出。\n`;
      return {
        ok: true,
        content: header,
        display: {
          command,
          isBackground: true,
          terminalId: snapshot.id,
          status: snapshot.status,
          classify: snapshot.classify,
        },
      };
    }

    // 5. 前台执行：使用 VS Code 真实终端
    if (!this.terminalManager) {
      return fail(ErrorCodes.TOOL_EXEC_FAILED, '终端管理器未注入');
    }

    // 5a. terminalMode 分派：user_visible 走用户可见终端，sandbox（或缺省）走沙箱终端
    const useUserTerminal = args.terminalMode === 'user_visible';

    log.debug(
      { cmd: command, cwd: cwdAbs, timeout, terminalMode: useUserTerminal ? 'user_visible' : 'sandbox' },
      'bash tool executing in VS Code terminal',
    );

    try {
      const runOpts = {
        command,
        cwd: cwdAbs,
        ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
        // WP-10 · 用户可见终端/已批准升级不套 OS 沙箱；普通沙箱命令启用
        sandbox: !useUserTerminal && !escalationApproved,
        ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
        timeoutMs: timeout,
        signal: ctx.signal,
        onLine: ctx.emitOutput ? (line: string) => ctx.emitOutput!(line + '\n') : undefined,
      };
      const result = useUserTerminal
        ? await this.terminalManager.runCommandOnUserTerminal(runOpts)
        : await this.terminalManager.runCommand(runOpts);

      if (ctx.signal.aborted) {
        return fail(ErrorCodes.TASK_LOOP_ABORTED, '任务已取消');
      }

      // exitCode 缺失且无 signal 时（流自然结束但 exitCode 未捕获到）不判失败
      // 有 signal (SIGTERM等) 时判为超时/被杀死
      const exitCode = result.exitCode;
      const hasSignal = result.signal !== null && result.signal !== undefined;
      // 超时（timeoutMs 上限触发，进程未杀）：与管理层区分「超时未返回」与「失败/被信号杀死」，
      // 使用专属 errorCode TOOL.EXEC.TIMEOUT + 提示（模型据此 poll 而非盲目重跑）
      const timedOut = result.timedOut === true;
      const ok = hasSignal
        ? false
        : (exitCode === 0 || exitCode === null || exitCode === undefined);

      // W9.13 沙箱遇黑判定
      const sandboxingDetected = !ok && !timedOut && !escalationApproved && detectSandboxingError(result.output);

      const exitCodeStr = exitCode !== null && exitCode !== undefined ? String(exitCode) : 'unknown';
      // 多行命令经 child_process 降级：显式说明执行路径；
      // user_visible（用户选择“终端运行”）时明确“未在终端面板展示”，避免与审批卡的“在终端中执行”预期冲突
      const multilineNote = hasMultilineCommand(command)
        ? useUserTerminal
          ? '[note] 含内嵌换行 → 已用 child_process 降级执行（未在终端面板展示；shell integration 多行不可靠）\n'
          : '[note] 含内嵌换行 → 已用 child_process 降级执行（shell integration 多行不可靠）\n'
        : '';
      const timeoutNote = timedOut
        ? `[timeout] 命令 ${Math.round(timeout / 1000)}s 未返回（进程未杀，可能仍在终端运行/等待输入）。` +
          `若零输出且本应秒回，常见原因是命令含未闭合的引号/反引号，shell 卡在续行等待（PS2）——` +
          `系统会在下一条命令执行前自动清理终端残留输入。重试前请先修正引号/反引号配对；` +
          `长任务请用 is_background=true + get_terminal_output 轮询，不要重复执行。\n`
        : '';
      // 结果性退出码诊断（2026-09-29 实证）：grep 无匹配（exit=1）等“语义性失败”被反复
      // 误读为命令异常，模型重试浪费轮次。exit=1 非异常信号时附注解释与惯用修法。
      const exitCodeNote =
        !ok && !timedOut && !hasSignal && !sandboxingDetected && exitCode === 1
          ? /\bgrep\b/.test(command)
            ? `[exit] 退出码 1：命令含 grep —— 很可能是「无匹配」（grep 约定：0=有匹配 / 1=无匹配 / 2=错误），并非命令异常。\n` +
              `如需无匹配也按成功返回，可写 \`grep -c PATTERN FILE || true\`（或命令末尾追加 \` || true\`）。\n`
            : `[exit] 退出码 1 属于「结果性」退出码（如条件判断为假 / 无匹配 / diff 有差异），不代表命令未执行。\n` +
              `若该结果并非错误，可在命令末尾追加 \` || true\` 使其按成功返回。\n`
          : '';
      // 路径不存在提示：大仓/工作区迁移后模型容易反复探测旧绝对路径，
      // `ls -d` 对不存在路径返回非 0，整条命令被记为失败 → 无限换写法重试。
      const pathMissing = !ok && !timedOut && !hasSignal && !sandboxingDetected
        && /No such file or directory|cannot access|not found/i.test(result.output);
      const pathNote = pathMissing && ctx.workspaceRoot
        ? `[path] 命令中的路径不存在。当前工作区根是 ${ctx.workspaceRoot}；cwd 默认就是该根，`
          + `请直接使用其下的相对路径，不要反复探测旧路径（如 workplace / media 下的历史路径）。\n`
        : '';
      const header =
        `$ ${preview(command)}\n` +
        `exit=${exitCodeStr}${result.signal ? ` signal=${result.signal}` : ''}` +
        `${escalationApproved ? ' [escalated]' : ''}\n` +
        multilineNote +
        timeoutNote +
        exitCodeNote +
        pathNote +
        `---\n`;
      // 宿主未注入 sandboxGate 时不要诱导模型重试升级：那只会得到
      // "审批门未配置" 的死循环。只有升级通道真实可用时才给出提示。
      const sandboxHint = sandboxingDetected && this.sandboxGate
        ? `\n---\n> SANDBOXING suspected. If this failure is caused by sandbox restrictions (and NOT a syntax/dependency/logic error), you MAY retry the same command with required_permissions='all' to request a user approval.\n`
        : '';

      return {
        ok,
        content: header + result.output + sandboxHint,
        display: {
          command,
          exitCode,
          signal: result.signal as string | null,
          truncated: false,
          byteCount: result.output.length,
          ...(escalationApproved ? { escalated: true } : {}),
          ...(timedOut ? { timedOut: true } : {}),
          ...(sandboxingDetected ? { sandboxingSuggested: true } : {}),
        },
        ...(ok
          ? {}
          : {
              errorCode: timedOut
                ? ErrorCodes.TOOL_EXEC_TIMEOUT
                : sandboxingDetected
                  ? ErrorCodes.TOOL_SANDBOXING_DETECTED
                  : ErrorCodes.TOOL_EXEC_FAILED,
            }),
      };
    } catch (err) {
      return fail(
        ErrorCodes.TOOL_EXEC_FAILED,
        `命令执行失败：${(err as Error).message}`,
      );
    }
  }
}

// ─────────── helpers ───────────

/**
 * 不完整解析类错误特征（bash/zsh/dash/fish 常见中英 locale）。
 * 此类命令在交互终端会卡在 PS2 续行等待（2026-09-29 实证），必须拦截。
 */
const INCOMPLETE_PARSE_RE =
  /unexpected EOF|EOF in backquote|end of file unexpected|unexpected end of file|unexpected end of string|unterminated|unclosed|unmatched|here-document|delimited by end-of-file|未预期的 EOF|寻找匹配|未找到匹配/i;

/**
 * 命令解析完整性自检（POSIX only，noexec）：
 * 用与终端一致的 shell 做 `-n` 语法解析，只拦截「解析不完整（EOF 类）」命令——
 * 它们在交互终端会卡在 PS2 等待输入，导致工具超时并污染后续命令。
 * 其它语法错误放行（执行时立即退出、不会卡死）；检查机制自身失败一律放行（fail-open）。
 *
 * 导出供其他向交互终端发送命令的入口复用（如 panel「↪终端」重放），
 * 防止历史会话中的坏命令绕过工具层预检直接卡死用户终端。
 */
export async function checkCommandParseComplete(
  command: string,
): Promise<{ incomplete: false } | { incomplete: true; detail: string }> {
  if (process.platform === 'win32') return { incomplete: false };
  const shell = fallbackShell();
  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    const settle = (r: { incomplete: false } | { incomplete: true; detail: string }) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    try {
      const child = spawn(shell, ['-n', '-c', command], { windowsHide: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        settle({ incomplete: false });
      }, 2_000);
      timer.unref?.();
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('error', () => { clearTimeout(timer); settle({ incomplete: false }); });
      child.on('close', () => {
        clearTimeout(timer);
        if (INCOMPLETE_PARSE_RE.test(stderr)) {
          const detail = stderr.trim().split('\n').pop() ?? '';
          settle({ incomplete: true, detail });
        } else {
          settle({ incomplete: false });
        }
      });
    } catch {
      settle({ incomplete: false });
    }
  });
}

async function safeRealpath(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return resolvePath(p);
  }
}

function preview(cmd: string): string {
  return cmd.length <= 200 ? cmd : cmd.slice(0, 200) + '…';
}

function fail(code: string, message: string): ToolResult {
  return { ok: false, content: `Error: ${message}`, errorCode: code };
}
