/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * W14.3 · create_skill 工具
 *
 * 职责：让 Agent/用户通过对话沉淀自定义技能。
 *   - scope=workspace（默认）：`.devseeker/skills/<slug>/SKILL.md`，仅当前工作区
 *   - scope=global：用户级目录（默认 `~/.devseeker/skills`，可用 devSeeker.skills.globalDir 覆盖），本机所有工作区共享
 *
 * 参数：
 *   - name: 人类可读的 skill 标识（会被 slugify 成目录名）
 *   - description: 简述（写入 frontmatter.description）
 *   - instructions: SKILL.md 正文（完整 markdown，Agent 下次 load 时按此执行）
 *   - arguments_hint?: 命令参数格式提示（frontmatter.arguments）
 *   - overwrite?: 是否覆盖已存在 SKILL.md（默认 false，冲突即 hard fail）
 *
 * 安全：workspace_write（属于本机文件落盘）；未打开工作区时 hard fail。
 *
 * 副作用：写完后调 `skillLoader.invalidate()`，下一次 `skill` 工具调用就能命中新 skill。
 *
 * 设计要点：
 *   - slug：[a-z0-9-]，长度 1-64，非 ascii 字符剥离（避免 FS 兼容问题）
 *   - frontmatter：`description: "..."` + `arguments: "..."`（YAML-lite，与 SkillLoader 解析器对齐）
 *   - 路径前缀白名单：只允许落盘在 `<skillsRoot>/<slug>/` 下（skillsRoot = 工作区
 *     `.devseeker/skills` 或用户级目录），防越权
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface CreateSkillArgs {
  name: string;
  description: string;
  instructions: string;
  arguments_hint?: string;
  overwrite?: boolean;
  /**
   * 落盘范围：
   * - `workspace`（默认）：当前项目 `.devseeker/skills/<slug>/`，仅本工作区可用
   * - `global`：用户级目录（默认 `~/.devseeker/skills`），本机所有工作区共享
   */
  scope?: 'workspace' | 'global';
}

/**
 * 构造参数 schema。
 *
 * `scope` 的描述必须**动态**反映当前实际默认值：模型只读 schema 文本，
 * 若这里写死"默认 workspace"，模型会显式传 scope="workspace"，
 * 从而绕过用户设置（devSeeker.skills.defaultScope / enableGlobal）。
 */
function buildParameters(
  defaultScope: 'workspace' | 'global',
  globalRoot: string | undefined,
): Record<string, unknown> {
  const workspaceDefault = defaultScope === 'workspace';
  const scopeHint = workspaceDefault
    ? 'workspace=当前项目 `.devseeker/skills`（当前默认，仅本工作区可用）；global=用户级目录，本机所有工作区共享。跨项目复用的通用流程应选 global。'
    : `workspace=当前项目 \`.devseeker/skills\`（仅本工作区可用）；global=用户级目录${globalRoot ? `（\`${globalRoot}\`）` : ''}（当前默认，本机所有工作区共享）。`;
  return {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          '技能名（人类可读）。将被 slugify 为目录名 `<slug>`，文件落于所选范围的 skills 目录下 `<slug>/SKILL.md`。示例："commit" / "review-pr" / "deploy-staging"。',
      },
      description: {
        type: 'string',
        description: '简述该 skill 的作用。写入 SKILL.md frontmatter.description。',
      },
      instructions: {
        type: 'string',
        description:
          'SKILL.md 正文（完整 markdown）。下次用户用 `/<slug>` 触发此 skill 时，该正文将作为权威任务指令发给 Agent。',
      },
      arguments_hint: {
        type: 'string',
        description: '可选：命令行参数格式提示，写入 frontmatter.arguments。',
      },
      overwrite: {
        type: 'boolean',
        description: '可选：默认 false。若 SKILL.md 已存在且 overwrite=false → 返回冲突错误。',
      },
      scope: {
        type: 'string',
        enum: ['workspace', 'global'],
        description: `可选：落盘范围。省略时使用当前默认值 ${defaultScope}。${scopeHint}`,
      },
    },
    required: ['name', 'description', 'instructions'],
    additionalProperties: false,
  };
}

export interface CreateSkillDeps {
  /** 工作区根（懒绑定；panel 注入 `() => getPrimaryRootPath()`） */
  getWorkspaceRoot(): string | undefined;
  /** 用户级 skills 根（panel 注入 `~/.devseeker/skills` 或 globalDir 覆盖值；关闭开关时返回 undefined） */
  getGlobalSkillsRoot?(): string | undefined;
  /** 未显式传 scope 时的默认值（来自设置 devSeeker.skills.defaultScope） */
  getDefaultScope?(): 'workspace' | 'global' | undefined;
  /** 写完后刷新 SkillLoader 缓存 */
  onSkillCreated?(absPath: string, slug: string): void;
}

export class CreateSkillTool implements ITool<CreateSkillArgs, ToolResult> {
  readonly name = 'create_skill';
  readonly safetyLevel: ToolSafetyLevel = 'workspace_write';

  constructor(private readonly deps: CreateSkillDeps) {}

  /**
   * 解析"未显式传 scope"时的实际默认落盘范围。
   *
   * 优先级：
   * 1. `devSeeker.skills.defaultScope` 的显式取值（panel 注入，已把 auto 解析成具体值）；
   * 2. 回退：用户级目录可用（enableGlobal 开启）→ global，否则 workspace。
   *    即"启用用户级技能目录"本身就意味着默认落到用户级目录，而不是仅在 workspace 落盘。
   */
  resolveDefaultScope(): 'workspace' | 'global' {
    const configured = this.deps.getDefaultScope?.();
    if (configured === 'workspace') return 'workspace';
    // 用户级目录不可用时（enableGlobal 关闭）隐式默认回落工作区；
    // 显式 scope="global" 仍由 execute 明确报权限错误。
    return this.deps.getGlobalSkillsRoot?.() ? 'global' : 'workspace';
  }

  /** 动态描述：向模型显式声明当前默认落盘范围与用户级目录路径 */
  get description(): string {
    const def = this.resolveDefaultScope();
    const globalRoot = this.deps.getGlobalSkillsRoot?.();
    if (def === 'global' && globalRoot) {
      return `创建一个 skill（工作流模板）：默认写入用户级目录 \`${globalRoot}/<slug>/SKILL.md\`（本机所有工作区共享）；传 scope="workspace" 则写入当前项目 \`.devseeker/skills/<slug>/SKILL.md\`。下一次对话中用户或 Agent 通过 \`skill\` 工具按 name 触发即可复用该指令集。适合把对话中反复出现的"固定套路"沉淀为可复用模板。`;
    }
    return '创建一个 skill（工作流模板）：默认写入项目级 `.devseeker/skills/<slug>/SKILL.md`；传 scope="global" 则写入用户级目录，本机所有工作区共享。下一次对话中用户或 Agent 通过 `skill` 工具按 name 触发即可复用该指令集。适合把对话中反复出现的"固定套路"沉淀为可复用模板。';
  }

  get parameters(): Record<string, unknown> {
    return buildParameters(this.resolveDefaultScope(), this.deps.getGlobalSkillsRoot?.());
  }

  async execute(args: CreateSkillArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return fail(ErrorCodes.TASK_LOOP_ABORTED, '任务已取消');
    }

    const valErr = validateArgs(args);
    if (valErr) return fail(ErrorCodes.TOOL_ARGS_INVALID, valErr);

    // 必须走 resolveDefaultScope()：未显式传 scope 时按"设置 → enableGlobal"推导，
    // 直接兜底 'workspace' 会让"启用用户级目录"的用户仍落工作区（与 schema 描述不一致）。
    const scope: 'workspace' | 'global' = args.scope ?? this.resolveDefaultScope();

    let ws: string | undefined;
    let skillsRoot: string;
    if (scope === 'global') {
      const globalRoot = this.deps.getGlobalSkillsRoot?.();
      if (!globalRoot) {
        return fail(
          ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
          '全局 skill 目录不可用（未启用 devSeeker.skills.enableGlobal）',
        );
      }
      skillsRoot = globalRoot;
    } else {
      ws = this.deps.getWorkspaceRoot();
      if (!ws) {
        return fail(
          ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
          '未打开工作区，无法创建项目级 skill。跨项目复用请传 scope="global"。',
        );
      }
      skillsRoot = path.join(ws, '.devseeker', 'skills');
    }

    const slug = slugifySkillName(args.name);
    if (!slug) {
      return fail(
        ErrorCodes.TOOL_ARGS_INVALID,
        `name "${args.name}" 无法生成合法 slug（需包含至少一个 [a-z0-9] 字符）`,
      );
    }

    const skillDir = path.join(skillsRoot, slug);
    const skillFile = path.join(skillDir, 'SKILL.md');

    // 路径越权保护：确保 skillFile 严格位于 skillsRoot 下
    const normSkillFile = path.resolve(skillFile);
    const normSkillsRoot = path.resolve(skillsRoot);
    if (!normSkillFile.startsWith(normSkillsRoot + path.sep)) {
      return fail(
        ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
        `路径越权：${normSkillFile}（必须位于 ${normSkillsRoot}/）`,
      );
    }

    // 冲突检查
    let exists = false;
    try {
      await fs.stat(skillFile);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists && !args.overwrite) {
      return fail(
        ErrorCodes.TOOL_EXEC_FAILED,
        `SKILL.md 已存在：${skillFile}。如需覆盖请显式传 overwrite=true。`,
      );
    }

    // 构造 markdown 内容
    const md = renderSkillMd({
      description: args.description,
      argumentsHint: args.arguments_hint,
      body: args.instructions,
    });

    try {
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(skillFile, md, 'utf-8');
    } catch (e) {
      return fail(ErrorCodes.TOOL_EXEC_FAILED, `写入 SKILL.md 失败：${(e as Error).message}`);
    }

    // 通知 panel 刷新 SkillLoader 缓存
    try {
      this.deps.onSkillCreated?.(skillFile, slug);
    } catch {
      /* 刷新失败不阻断返回 */
    }

    const action = exists ? 'overwritten' : 'created';
    const relPath = scope === 'global' ? skillFile : path.relative(ws as string, skillFile);
    const scopeNote =
      scope === 'global'
        ? '范围：用户级（本机所有工作区共享）'
        : '范围：项目级（仅当前工作区）';
    return {
      ok: true,
      content: [
        `Skill ${action}: ${slug}`,
        `File: ${relPath}`,
        scopeNote,
        '',
        `用户下次用 \`skill\` 工具传 \`{ "skill": "${slug}" }\` 即可触发本 skill。`,
      ].join('\n'),
      display: {
        slug,
        filePath: skillFile,
        relPath,
        scope,
        action,
        bytes: Buffer.byteLength(md, 'utf-8'),
      },
    };
  }
}

// ─────────── public helpers（供单测复用 / 将来 create_agent 借鉴） ───────────

/**
 * 把人类可读 name 转成 FS 友好的 slug：
 *  - lowercase
 *  - 非 [a-z0-9] 字符替换为 '-'
 *  - 多个 '-' 压缩为单个
 *  - 去首尾 '-'
 *  - 长度限制 1-64
 *
 * 示例：
 *  - "Review PR" → "review-pr"
 *  - "deploy_staging" → "deploy-staging"
 *  - "Commit!!!" → "commit"
 *  - "   " → ""
 *  - 中文 name "提交代码" → "" （全部被剥离，调用方应 hard fail）
 */
export function slugifySkillName(name: string): string {
  const s = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return s.slice(0, 64);
}

export function renderSkillMd(opts: {
  description: string;
  argumentsHint?: string;
  body: string;
}): string {
  const fm: string[] = ['---'];
  fm.push(`description: ${yamlEscape(opts.description)}`);
  if (opts.argumentsHint && opts.argumentsHint.trim()) {
    fm.push(`arguments: ${yamlEscape(opts.argumentsHint.trim())}`);
  }
  fm.push('---');
  fm.push('');
  const body = opts.body.endsWith('\n') ? opts.body : opts.body + '\n';
  return fm.join('\n') + '\n' + body;
}

// ─────────── internal ───────────

function validateArgs(args: CreateSkillArgs): string | undefined {
  if (!args || typeof args !== 'object') return 'args 必须是对象';
  if (typeof args.name !== 'string' || !args.name.trim()) return 'name 必须是非空字符串';
  if (typeof args.description !== 'string' || !args.description.trim())
    return 'description 必须是非空字符串';
  if (typeof args.instructions !== 'string' || !args.instructions.trim())
    return 'instructions 必须是非空字符串';
  if (args.arguments_hint !== undefined && typeof args.arguments_hint !== 'string')
    return 'arguments_hint 必须是字符串';
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean')
    return 'overwrite 必须是布尔值';
  if (args.scope !== undefined && args.scope !== 'workspace' && args.scope !== 'global')
    return 'scope 只能是 "workspace" 或 "global"';
  // 防爆：instructions 上限 100KB（远大于常规 SKILL.md）
  if (args.instructions.length > 100_000) return 'instructions 过长（>100KB）';
  if (args.description.length > 500) return 'description 过长（>500 chars）';
  return undefined;
}

function yamlEscape(s: string): string {
  const needsQuote = /[:#\-&*!|>{}[\]"'`,\n]/.test(s) || s.trim() !== s;
  if (!needsQuote) return s;
  // 用双引号 + 反斜杠转义
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

function fail(code: string, message: string): ToolResult {
  return { ok: false, content: `Error: ${message}`, errorCode: code };
}
