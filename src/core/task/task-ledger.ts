/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 任务台账（Task Ledger）
 *
 * 背景：请求体字节预算触发机械折叠时，旧轮次里的“已读文件、已改文件、失败命令”
 * 会被整段丢弃。模型不知道这些事实已经发生过，只能重新 read/grep/试错，长任务
 * 因此反复打转。台账把这类**高价值状态**独立保存，并在每轮请求尾部重新注入：
 *
 * - 不写入 history，避免被 Compression/折叠；
 * - 不修改 system prompt，遵守前缀缓存纪律；
 * - 只记录路径/命令/错误码等短事实，控制在 4KB 内。
 */

import { EDIT_TOOL_NAMES, extractEditTargets } from '../tools/edit-tools.js';
import { normalizeCommandForFingerprint } from './repeat-guard.js';

/** 路径型只读工具：成功后把路径记入 files_read */
const READ_PATH_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'grep_code',
  'search_codebase',
  'get_repo_map',
  'lsp',
  'find_references',
  'goto_definition',
  'call_hierarchy',
  'document_symbol',
  'get_problems',
  'fetch_content',
  'read_url',
]);

/** 工具参数里可能承载文件路径的键（不同工具命名不一致） */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'file'] as const;

const MAX_OBJECTIVE_CHARS = 600;
const MAX_COMMAND_CHARS = 160;
/**
 * 台账会被追加到 tool 结果尾部，而工具结果截断/轻压缩通常只保留尾部 1–2.4KB。
 * 控制在 1KB 内，确保 `<task_state>` 整块落在被保留的尾部区域。
 */
const MAX_RENDER_BYTES = 1000;

interface FailureRecord {
  code: string;
  count: number;
  turn: number;
  /** 渲染用的人类可读命令（与计数指纹分离，避免把 $WS 展示给模型）。 */
  display: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** 按 UTF-8 字节裁剪（CJK 一字 3 字节，按字符 clip 可能仍超预算） */
function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

/** 在 UTF-8 字节上限内保留 header/重要字段/task_state 闭合标签 */
function enforceTaskStateByteBudget(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const lines = text.split('\n');
  if (lines.length < 2) return clipUtf8(text, maxBytes);
  const header = lines[0]!;
  const closing = lines[lines.length - 1]!;
  const body = lines.slice(1, -1);
  let budget = maxBytes - Buffer.byteLength(header, 'utf8') - Buffer.byteLength(closing, 'utf8') - 1;
  if (budget <= 0) return clipUtf8(`${header}\n${closing}`, maxBytes);
  const kept: string[] = [];
  for (const line of body) {
    const cost = Buffer.byteLength(line, 'utf8') + 1;
    if (cost <= budget) {
      kept.push(line);
      budget -= cost;
      continue;
    }
    // 用户原始需求优先级最高：其余字段放不下时优先裁剪它们，约束/目标可半截保留
    if (/^(?:workspace_root|objective|constraints):/.test(line) && budget > 8) {
      const clipped = clipUtf8(line, budget - 1);
      if (clipped) {
        kept.push(clipped);
        budget -= Buffer.byteLength(clipped, 'utf8') + 1;
      }
    }
  }
  return [header, ...kept, closing].join('\n');
}

function pickPath(args: Record<string, unknown>): string | undefined {
  for (const key of PATH_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** 失败命令归一化：去掉不影响语义的重定向/分隔符差异，避免同一命令被记成多条。 */
function normalizeCommandKey(command: string): string {
  let s = oneLine(command);
  s = s.replace(/\s*2>\s*\/dev\/null/g, '');
  s = s.replace(/\s*2>&1/g, '');
  s = s.replace(/\s*\|\|\s*true\b/g, '');
  s = s.replace(/\s*&&\s*/g, '; ');
  s = s.replace(/\s*;\s*/g, '; ');
  return clip(s, MAX_COMMAND_CHARS);
}

const ROOT_TAIL_RE = /[\\/]+$/;

/**
 * 每个 TaskLoop 实例持有一份；send() 新任务时 reset。
 */
export class TaskLedger {
  private workspaceRoot?: string;
  private objective = '';
  private nextStep = '';
  private turn = 0;
  private readonly readFiles = new Map<string, number>();
  private readonly editedFiles = new Map<string, number>();
  private readonly failures = new Map<string, FailureRecord>();
  /** WP-08 · 结构化任务状态（跨压缩保留的关键事实） */
  private readonly constraints: string[] = [];
  private readonly assumptions: string[] = [];
  private readonly decisions: string[] = [];
  private readonly openQuestions: string[] = [];
  private readonly evidence: string[] = [];

  constructor(workspaceRoot?: string) {
    this.workspaceRoot = workspaceRoot ? workspaceRoot.replace(ROOT_TAIL_RE, '') : undefined;
  }

  reset(workspaceRoot?: string): void {
    if (workspaceRoot) this.workspaceRoot = workspaceRoot.replace(ROOT_TAIL_RE, '');
    this.objective = '';
    this.nextStep = '';
    this.turn = 0;
    this.readFiles.clear();
    this.editedFiles.clear();
    this.failures.clear();
    this.constraints.length = 0;
    this.assumptions.length = 0;
    this.decisions.length = 0;
    this.openQuestions.length = 0;
    this.evidence.length = 0;
  }

  setTurn(turn: number): void {
    this.turn = Math.max(0, Math.floor(turn));
  }

  setObjective(text: string): void {
    this.objective = clip(oneLine(text), MAX_OBJECTIVE_CHARS);
  }

  setNextStep(text: string): void {
    this.nextStep = clip(oneLine(text), 300);
  }

  /** WP-08 · 从用户需求中确定性提取约束（禁止/必须/仅/保持兼容等） */
  setConstraintsFromInput(input: string): void {
    const text = String(input ?? '');
    const candidates = text
      .split(/\r?\n|[。；;]/)
      .map((s) => s.replace(/^\s*[-*•\d.)、]+\s*/, '').trim())
      .filter(Boolean);
    const constraintRe = /不要|禁止|不能|不得|必须|仅|只|保持|兼容|避免|注意|限制|must|never|do not|don't|only|avoid|keep|preserve|require/i;
    for (const c of candidates) {
      if (!constraintRe.test(c)) continue;
      this.pushUnique(this.constraints, clip(oneLine(c), 140), 5, true);
    }
  }

  addConstraint(text: string): void {
    const v = clip(oneLine(text), 140);
    if (v) this.pushUnique(this.constraints, v, 5, true);
  }

  addAssumption(text: string): void {
    const v = clip(oneLine(text), 160);
    if (v) this.pushUnique(this.assumptions, v, 4);
  }

  addDecision(text: string): void {
    const v = clip(oneLine(text), 160);
    if (v) this.pushUnique(this.decisions, v, 4);
  }

  addOpenQuestion(text: string): void {
    const v = clip(oneLine(text), 160);
    if (v) this.pushUnique(this.openQuestions, v, 4);
  }

  setOpenQuestions(questions: readonly string[]): void {
    this.openQuestions.length = 0;
    for (const q of questions) this.addOpenQuestion(q);
  }

  clearOpenQuestions(): void {
    this.openQuestions.length = 0;
  }

  /**
   * WP-08 · 从 assistant 文本中提取结构化笔记（假设/决策/开放问题）。
   * 仅认行首项目符号 + 标签，避免把普通正文误记为事实。
   */
  recordAssistantText(text: string): void {
    if (!text) return;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      const m = /^(?:[-*•]\s*)?(假设|assumption|决定|决策|decision|待确认|开放问题|open question)\s*[:：]\s*(.+)$/i.exec(line);
      if (!m) continue;
      const label = m[1]!.toLowerCase();
      const content = m[2]!.trim();
      if (!content) continue;
      if (/假设|assumption/.test(label)) this.addAssumption(content);
      else if (/决定|决策|decision/.test(label)) this.addDecision(content);
      else this.addOpenQuestion(content);
    }
  }

  /** WP-08 · 记录已读证据（path#Lx-Ly 形式），供压缩后仍可追溯引用 */
  addEvidence(relPath: string, startLine?: number, endLine?: number): void {
    const rel = this.rel(relPath);
    if (!rel) return;
    let ref = rel;
    if (typeof startLine === 'number' && Number.isFinite(startLine) && startLine > 0) {
      const start = Math.floor(startLine);
      if (typeof endLine === 'number' && Number.isFinite(endLine) && Math.floor(endLine) > start) {
        ref = `${rel}#L${start}-L${Math.floor(endLine)}`;
      } else {
        ref = `${rel}#L${start}`;
      }
    }
    this.pushUnique(this.evidence, clip(ref, 180), 8);
  }

  private pushUnique(list: string[], value: string, max: number, keepFirst = false): void {
    if (!value) return;
    if (list.includes(value)) return;
    if (list.length >= max) {
      if (keepFirst) return; // 约束优先保留最早（通常是任务最原始的硬要求）
      list.shift();
    }
    list.push(value);
  }

  /** 记录一次工具结果（成功/失败都记；失败命令会累计次数）。 */
  recordToolOutcome(input: {
    name: string;
    args: Record<string, unknown>;
    ok: boolean;
    errorCode?: string;
    content?: string;
    turn?: number;
  }): void {
    const turn = input.turn ?? this.turn;
    const path = pickPath(input.args);

    // 从 todo_write 快照提取“下一步”，让折叠后仍能看到当前计划。
    if (input.name === 'todo_write' && input.ok) {
      const todos = input.args.todos;
      if (Array.isArray(todos)) {
        const active = todos.find((t) => t && (t as { status?: string }).status === 'IN_PROGRESS')
          ?? todos.find((t) => t && (t as { status?: string }).status === 'PENDING');
        const content = active && typeof (active as { content?: unknown }).content === 'string'
          ? (active as { content: string }).content
          : '';
        this.nextStep = content ? clip(oneLine(content), 300) : '';
      }
    }

    if (input.name === 'bash') {
      const command = typeof input.args.command === 'string' ? input.args.command : '';
      if (command) {
        // 计数用归一化指纹（路径排序/重定向差异视为同一命令），展示用原始命令。
        const key = normalizeCommandForFingerprint(command, this.workspaceRoot);
        const display = normalizeCommandKey(command);
        if (input.ok) {
          this.failures.delete(key);
        } else {
          const prev = this.failures.get(key);
          this.failures.set(key, {
            code: input.errorCode ?? 'EXIT',
            count: (prev?.count ?? 0) + 1,
            turn,
            display,
          });
        }
      }
      return;
    }

    if (path) {
      const rel = this.rel(path);
      if (EDIT_TOOL_NAMES.has(input.name)) {
        if (input.ok) this.editedFiles.set(rel, turn);
      } else if (READ_PATH_TOOLS.has(input.name)) {
        if (input.ok) this.readFiles.set(rel, turn);
      }
    }

    // WP-06/08 · 多文件编辑工具记录全部目标（含 apply_patch）；read_file 成功时记录证据引用
    if (input.ok && EDIT_TOOL_NAMES.has(input.name)) {
      for (const target of extractEditTargets(input.name, input.args)) {
        const rel = this.rel(target);
        if (rel) this.editedFiles.set(rel, turn);
      }
    }
    if (input.ok && input.name === 'read_file' && path) {
      const start = typeof input.args.start_line === 'number' ? input.args.start_line : undefined;
      const end = typeof input.args.end_line === 'number' ? input.args.end_line : undefined;
      this.addEvidence(path, start, end);
    }

    if (!input.ok) {
      const key = `${input.name}${path ? ` ${this.rel(path)}` : ''}`;
      const prev = this.failures.get(key);
      this.failures.set(key, {
        code: input.errorCode ?? 'FAILED',
        count: (prev?.count ?? 0) + 1,
        turn,
        display: key,
      });
    }
  }

  /** 同一命令在本任务内累计失败次数（供硬拦截）。 */
  getFailureCount(command: string): number {
    if (!command) return 0;
    return this.failures.get(normalizeCommandForFingerprint(command, this.workspaceRoot))?.count ?? 0;
  }

  /** 代码已成功修改：清除失败计数，允许重新运行之前的测试/构建命令。 */
  clearFailures(): void {
    this.failures.clear();
  }

  /** 是否有值得注入的信息（首轮尚未产生工具结果时返回 false，避免干扰任务 prompt）。 */
  hasUsefulState(): boolean {
    return this.readFiles.size > 0
      || this.editedFiles.size > 0
      || this.failures.size > 0
      || !!this.nextStep
      || this.constraints.length > 0
      || this.assumptions.length > 0
      || this.decisions.length > 0
      || this.openQuestions.length > 0
      || this.evidence.length > 0
      || this.turn > 1;
  }

  /** 渲染成一段尾部注入文本；无有效状态时返回空串。 */
  render(): string {
    if (!this.hasUsefulState()) return '';
    let text = this.renderWithLimits(24, 6, MAX_OBJECTIVE_CHARS);
    if (Buffer.byteLength(text, 'utf8') > MAX_RENDER_BYTES) {
      text = this.renderWithLimits(12, 3, 300);
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_RENDER_BYTES) {
      text = this.renderWithLimits(6, 2, 200);
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_RENDER_BYTES) {
      text = this.renderWithLimits(2, 1, 120);
    }
    return enforceTaskStateByteBudget(text, MAX_RENDER_BYTES);
  }

  private renderWithLimits(maxFiles: number, maxFailures: number, maxObjective: number): string {
    const lines: string[] = [
      '<task_state note="runtime-maintained state; not a user request">',
    ];
    if (this.workspaceRoot) lines.push(`workspace_root: ${this.workspaceRoot}`);
    if (this.objective) lines.push(`objective: ${clip(this.objective, maxObjective)}`);
    if (this.constraints.length > 0) {
      lines.push(`constraints: ${this.formatList(this.constraints, this.constraints.length, 500)}`);
    }
    if (this.readFiles.size > 0) {
      lines.push(`files_read: ${this.formatMap(this.readFiles, maxFiles)}`);
    }
    if (this.editedFiles.size > 0) {
      lines.push(`files_edited: ${this.formatMap(this.editedFiles, maxFiles)}`);
    }
    if (this.evidence.length > 0) {
      lines.push(`evidence: ${this.formatList(this.evidence, 4, 220)}`);
    }
    if (this.assumptions.length > 0) {
      lines.push(`assumptions: ${this.formatList(this.assumptions, 2, 200)}`);
    }
    if (this.decisions.length > 0) {
      lines.push(`decisions: ${this.formatList(this.decisions, 2, 200)}`);
    }
    if (this.openQuestions.length > 0) {
      lines.push(`open_questions: ${this.formatList(this.openQuestions, 2, 200)}`);
    }
    if (this.failures.size > 0) {
      lines.push(`failed_calls: ${this.formatFailures(maxFailures)}`);
    }
    if (this.nextStep) lines.push(`next_step: ${this.nextStep}`);
    lines.push('</task_state>');
    return lines.join('\n');
  }

  private formatList(list: readonly string[], max: number, maxChars: number): string {
    const kept = list.slice(-max);
    const rest = list.length - kept.length;
    return clip(kept.join('; '), maxChars) + (rest > 0 ? ` (+${rest} earlier)` : '');
  }

  private formatMap(map: Map<string, number>, max: number): string {
    const items = [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([file]) => file);
    const kept = items.slice(0, max);
    const rest = items.length - kept.length;
    return kept.join(', ') + (rest > 0 ? ` (+${rest} more)` : '');
  }

  private formatFailures(max: number): string {
    const items = [...this.failures.entries()]
      .sort((a, b) => b[1].turn - a[1].turn)
      .slice(0, max)
      .map(([, rec]) => `${rec.display} → ${rec.code}${rec.count > 1 ? ` ×${rec.count}` : ''}`);
    const rest = this.failures.size - items.length;
    return items.join('; ') + (rest > 0 ? ` (+${rest} more)` : '');
  }

  /** 绝对路径转工作区相对路径；工作区外路径保持原样。 */
  private rel(filePath: string): string {
    const root = this.workspaceRoot;
    if (!root) return filePath;
    if (filePath === root) return '.';
    if (filePath.startsWith(`${root}/`) || filePath.startsWith(`${root}\\`)) {
      return filePath.slice(root.length + 1);
    }
    return filePath;
  }
}
