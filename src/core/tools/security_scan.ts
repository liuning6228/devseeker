/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-5 · security_scan 工具（read_only）
 *
 * 职责：对「待提交内容（staged diff）/ 工作区跟踪文件」做本地安全扫描，
 * 输出 findings 表格（密钥 / 静态提示 / 依赖 CVE），而不是笼统的 pass/fail。
 *
 * 设计约束：
 * - safetyLevel='read_only'：只读 git 与工作区文件，绝不写、绝不上传；
 * - `.devseekerignore`（.gitignore 简化语法）+ 内置默认排除，控制噪声与扫描量；
 * - git runner 可注入（白盒测试喂 fixture，不依赖真仓库）；
 * - 单文件与总量双重截断，超限显式标注"未扫描 N 个文件"，绝不静默丢内容。
 */

import { readFile, stat } from 'node:fs/promises';
import { join as pathJoin } from 'node:path';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';
import { defaultGitRunner, type GitRunner } from './git.js';
import { createIgnoreMatcher, DEVSEEKERIGNORE_FILE, isIgnoredPath } from '../security/ignore-rules.js';
import { formatFindingsTable, scanDiff, scanFileContent, type SecretFinding } from '../security/secret-scan.js';
import { formatHintsTable, scanFileHints, type StaticHint } from '../security/static-hints.js';
import { runDependencyAudit, formatAuditTable, type AuditRunner, type AuditResult } from '../security/dependency-audit.js';
import { formatTaintTable, scanFileTaint, scanTaintDiff, type TaintFinding } from '../security/taint-rules.js';
import { buildSbom, formatSbom } from '../security/sbom.js';

export interface SecurityScanArgs {
  /** 扫描范围：staged=待提交 diff（默认）；worktree=工作区跟踪文件 */
  scope?: 'staged' | 'worktree';
  /** 要跑的检查器，缺省 = secrets + static + taint + deps + sbom 全跑 */
  targets?: Array<'secrets' | 'static' | 'taint' | 'deps' | 'sbom'>;
}

export interface SecurityScanDeps {
  /** git runner 注入点（默认 git CLI） */
  gitRunner?: GitRunner;
  /** npm audit runner 注入点 */
  auditRunner?: AuditRunner;
}

const parameters = {
  type: 'object',
  properties: {
    scope: {
      type: 'string',
      enum: ['staged', 'worktree'],
      description: 'staged=只扫待提交 diff 的新增行（默认，提交前检查用）；worktree=扫 git 跟踪的工作区文件内容。',
    },
    targets: {
      type: 'array',
      items: { type: 'string', enum: ['secrets', 'static', 'taint', 'deps', 'sbom'] },
      description:
        '检查器子集：secrets=密钥凭证；static=代码注入/误删提示；taint=污点(source→sink)五类注入/越权漏洞分级；deps=npm audit CVE；sbom=CycloneDX 组件清单+漏洞交叉核对。缺省全跑。',
    },
  },
  required: [],
  additionalProperties: false,
} as const;

/** 单文件大小上限（超过则跳过并标注，防止把巨型文件读进内存） */
const MAX_FILE_BYTES = 1024 * 1024;
/** 文本扫描文件数上限（噪声预算 + 性能护栏） */
const MAX_SCANNED_FILES = 800;
/** 静态提示只扫代码/脚本类扩展名（密钥扫描不限扩展名） */
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.rb', '.sh', '.ps1']);

function hasCodeExt(p: string): boolean {
  const dot = p.lastIndexOf('.');
  return dot >= 0 && CODE_EXT.has(p.slice(dot).toLowerCase());
}

/**
 * 总体严重度归并：把各检查器异构的分级词（taint=critical/high/medium/low、
 * deps=critical/high/moderate/low、secrets=high/medium/info、static=hint/medium）
 * 折算到统一档位，取最坏，用于交接门禁的总体风险头。
 */
type CoarseSev = 'critical' | 'high' | 'medium' | 'low' | 'none';
const COARSE_RANK: Record<string, number> = {
  critical: 4, high: 3, moderate: 2, medium: 2, low: 1, hint: 1, info: 1,
};
const COARSE_LABEL: Record<number, CoarseSev> = { 4: 'critical', 3: 'high', 2: 'medium', 1: 'low', 0: 'none' };

function coarseWorst(...severities: readonly string[]): CoarseSev {
  let top = 0;
  for (const s of severities) {
    const r = COARSE_RANK[s.toLowerCase()] ?? 0;
    if (r > top) top = r;
  }
  return COARSE_LABEL[top] ?? 'none';
}

export class SecurityScanTool implements ITool<SecurityScanArgs, ToolResult> {
  readonly name = 'security_scan';
  readonly description =
    'Local security scan (read-only, never uploads): detects secrets/credentials (private keys, AWS/Aliyun AK, PAT/JWT, .env), static risk hints (command concat, eval, unguarded recursive rm), taint/source-to-sink injections (SQL/command injection, XSS, unsafe deserialization, path traversal) with unified severity, npm audit CVEs, and a CycloneDX SBOM cross-checked against those CVEs. scope="staged" checks the to-be-committed diff, scope="worktree" the tracked files. Output includes an overall risk rollup — run this BEFORE commit/push/publish/release handoffs and report findings verbatim.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  private readonly gitRunner: GitRunner;
  private readonly auditRunner?: AuditRunner;

  constructor(deps: SecurityScanDeps = {}) {
    this.gitRunner = deps.gitRunner ?? defaultGitRunner;
    this.auditRunner = deps.auditRunner;
  }

  async execute(args: SecurityScanArgs, ctx: ToolContext): Promise<ToolResult> {
    const root = ctx.workspaceRoot;
    if (!root) {
      return { ok: false, content: 'Error: 未打开工作区，security_scan 无法执行。', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const scope = args.scope ?? 'staged';
    const targets = new Set(args.targets?.length ? args.targets : ['secrets', 'static', 'taint', 'deps', 'sbom']);

    // 忽略规则：内置默认 + .devseekerignore（存在才叠加）
    let ignoreContent = '';
    try {
      ignoreContent = await readFile(pathJoin(root, DEVSEEKERIGNORE_FILE), 'utf8');
    } catch {
      /* 无 ignore 文件 → 仅默认规则 */
    }
    const matcher = createIgnoreMatcher(ignoreContent);

    const sections: string[] = [];
    const header = `security_scan（scope=${scope}, 本地执行·不上传任何内容）`;

    // 各检查器严重度收集，末尾归并成总体风险头（供交接门禁判定）
    const severitySignals: string[] = [];

    // ── 密钥 / 静态提示 / 污点（共用一次 diff 或文件遍历）──
    if (targets.has('secrets') || targets.has('static') || targets.has('taint')) {
      const secretFindings: SecretFinding[] = [];
      const staticHints: StaticHint[] = [];
      const taintFindings: TaintFinding[] = [];
      let scannedFiles = 0;
      let skippedBig = 0;
      let truncatedByCount = false;

      if (scope === 'staged') {
        const diff = await this.gitRunner(['diff', '--cached', '--unified=0'], {
          cwd: root,
          signal: ctx.signal,
          timeoutMs: 20_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        if (diff.code !== 0 && !diff.stdout) {
          return { ok: false, content: `Error: git diff --cached 失败：${diff.stderr.slice(0, 200)}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
        }
        if (targets.has('secrets')) secretFindings.push(...scanDiff(diff.stdout));
        if (targets.has('taint')) taintFindings.push(...scanTaintDiff(diff.stdout));
        scannedFiles = (diff.stdout.match(/^diff --git /gm) ?? []).length;
      } else {
        const ls = await this.gitRunner(['ls-files'], { cwd: root, signal: ctx.signal, timeoutMs: 20_000 });
        if (ls.code !== 0 && !ls.stdout) {
          return { ok: false, content: `Error: git ls-files 失败：${ls.stderr.slice(0, 200)}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
        }
        const files = ls.stdout.split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
        for (const rel of files) {
          if (ctx.signal.aborted) return { ok: false, content: '任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
          if (isIgnoredPath(matcher, rel)) continue;
          if (scannedFiles >= MAX_SCANNED_FILES) {
            truncatedByCount = true;
            break;
          }
          let content: string;
          try {
            const st = await stat(pathJoin(root, rel));
            if (st.size > MAX_FILE_BYTES) {
              skippedBig++;
              // 大文件仍允许文件名级 env 提醒
              if (targets.has('secrets')) secretFindings.push(...scanFileContent('', rel, matcher).filter((f) => f.kind === 'env-filename'));
              continue;
            }
            content = await readFile(pathJoin(root, rel), 'utf8');
          } catch {
            continue; // 符号链接/权限问题跳过
          }
          scannedFiles++;
          if (targets.has('secrets')) secretFindings.push(...scanFileContent(content, rel, matcher));
          if (targets.has('static') && hasCodeExt(rel)) staticHints.push(...scanFileHints(content, rel, matcher));
          if (targets.has('taint') && hasCodeExt(rel)) taintFindings.push(...scanFileTaint(content, rel, matcher));
        }
      }

      // review-fix#5 · 覆盖度披露独立成段：任何 target 组合都必须可见（少扫/截断不得静默）
      sections.push(`## 覆盖度\n\n范围：${scope}，实际检查 ${scannedFiles} 个文件`
        + (skippedBig > 0 ? `，跳过 ${skippedBig} 个超大文件（>${MAX_FILE_BYTES / 1024}KB，仅保留文件名提醒）` : '')
        + (truncatedByCount ? `，超出 ${MAX_SCANNED_FILES} 文件上限后截断` : '')
        + '。');

      if (targets.has('secrets')) {
        sections.push(`## 密钥/凭证（${secretFindings.length} findings）\n\n${formatFindingsTable(secretFindings)}`);
        severitySignals.push(...secretFindings.map((f) => f.severity));
      }
      if (targets.has('static')) {
        if (scope === 'worktree') {
          sections.push(`## 静态提示（${staticHints.length} findings）\n\n${formatHintsTable(staticHints)}`);
          severitySignals.push(...staticHints.map((h) => h.severity));
        } else {
          // review-fix#4 · staged 范围没有静态提示的 diff 级扫描：如实披露，绝不输出假干净的 0 findings
          sections.push('## 静态提示：不适用\n\nstaged 范围不支持静态提示扫描（≠ 0 findings）；需要请使用 scope="worktree"。');
        }
      }
      if (targets.has('taint')) {
        sections.push(`## 污点/注入分析（${taintFindings.length} findings）\n\n${formatTaintTable(taintFindings)}`);
        severitySignals.push(...taintFindings.map((f) => f.severity));
      }
    }

    // ── 依赖 CVE（audit 结果复用给 SBOM 交叉核对，避免二次 npm audit）──
    let audit: AuditResult | undefined;
    if (targets.has('deps') || targets.has('sbom')) {
      audit = await runDependencyAudit({
        workspaceRoot: root,
        signal: ctx.signal,
        ...(this.auditRunner ? { runner: this.auditRunner } : {}),
      });
    }
    if (targets.has('deps') && audit) {
      sections.push(`## 依赖漏洞\n\n${formatAuditTable(audit)}`);
      if (audit.status === 'ok') severitySignals.push(...audit.vulnerabilities.map((v) => v.severity));
    }

    // ── SBOM（CycloneDX 组件清单 + 漏洞交叉核对）──
    if (targets.has('sbom')) {
      let packageJsonRaw = '';
      try {
        packageJsonRaw = await readFile(pathJoin(root, 'package.json'), 'utf8');
      } catch {
        /* 缺失 → buildSbom 返回 unavailable */
      }
      // review-fix#6 · 仅 audit 成功时传入交叉核对；unavailable 必须在 SBOM 段如实披露
      const sbom = buildSbom({ packageJsonRaw, ...(audit && audit.status === 'ok' ? { audit } : {}) });
      sections.push(`## 软件物料清单 SBOM\n\n${formatSbom(sbom)}`);
      if (sbom.status === 'ok' && sbom.vulnerableCount > 0) severitySignals.push('high');
      // sbom-only 组合也要吃 audit 严重度（deps 段缺席时其信号不能丢；含传递依赖漏洞）
      if (audit && audit.status === 'ok' && !targets.has('deps')) {
        severitySignals.push(...audit.vulnerabilities.map((v) => v.severity));
      }
    }

    const overall = coarseWorst(...severitySignals);
    const total = sections.length;
    const rollup = `总体风险：${overall.toUpperCase()}（归并 密钥/静态/污点/依赖/SBOM 全部命中项）`;
    const body = `${header}\n\n${rollup}\n\n${sections.join('\n\n')}\n\n边界口径：扫描全程本地执行；云端扫描（若另行使用）不会上传 .env/密钥/证书，凭证类文件默认排除。`;
    return {
      ok: true,
      content: body,
      display: { scope, sections: total, overall },
    };
  }
}
