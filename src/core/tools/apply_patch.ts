/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * apply_patch 工具（WP-06）：一次调用完成多文件 Add / Update / Delete。
 *
 * 格式说明见 patch-format.ts。相比逐文件 write_file/search_replace：
 * - 多文件变更一次完成，减少轮次与 JSON 转义体积；
 * - 先全量解析 + 内存求值 + 路径安全校验，再落盘；写入失败时尽力回滚已改文件；
 * - display.editedFiles / removedFiles 供验证门、checkpoint、协作作用域与 UI 复用。
 */

import { promises as fs } from 'node:fs';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';
import { getLogger } from '../../infra/logger.js';
import { isInsideWorkspace, safeRealpath } from './workspace-path.js';
import {
  parseApplyPatch,
  applyParsedPatch,
  PatchFormatError,
  PatchApplyError,
  type PatchFileChange,
} from './patch-format.js';

const log = getLogger('tool.apply_patch');

const MAX_PATCH_FILES = 50;
const MAX_PATCH_CHARS = 1024 * 1024;

export interface ApplyPatchArgs {
  patch: string;
}

const parameters = {
  type: 'object',
  properties: {
    patch: {
      type: 'string',
      description: [
        '多文件补丁文本，格式：',
        '*** Begin Patch',
        '*** Add File: <相对路径>',
        '+新文件每一行内容（行首必须带 +）',
        '*** Update File: <相对路径>',
        '@@ 可选上下文说明',
        ' 保留的上下文行（行首一个空格）',
        '-要删除的行',
        '+要新增的行',
        '*** Delete File: <相对路径>',
        '*** End Patch',
        '路径必须是工作区内相对路径；禁止绝对路径与 ..。同一文件可含多个 @@ hunk。',
      ].join('\n'),
    },
  },
  required: ['patch'],
  additionalProperties: false,
} as const;

function fail(code: string, message: string): ToolResult {
  return { ok: false, content: `Error: ${message}`, errorCode: code };
}

async function resolveSafeTarget(workspaceRoot: string, relPath: string): Promise<{ abs: string; rel: string }> {
  const posix = relPath.replace(/\\/g, '/').trim();
  if (!posix) throw new PatchFormatError('路径不能为空');
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix) || isAbsolute(relPath)) {
    throw new PatchFormatError(`路径必须是工作区内相对路径：${relPath}`);
  }
  if (posix.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new PatchFormatError(`路径禁止包含 . 或 ..：${relPath}`);
  }
  const rootReal = await safeRealpath(workspaceRoot);
  const abs = resolvePath(rootReal, posix);
  // symlink 逃逸检查：向上找到最近存在的父目录做 realpath 再拼回缺失尾段，
  // 覆盖「符号链接目录 + 尚未存在的多级子目录」这一路径逃逸（旧实现只查直接父目录）。
  const checked = await safeRealpath(abs);
  if (!isInsideWorkspace(rootReal, checked)) {
    throw new PatchFormatError(`路径越出工作区：${relPath}`);
  }
  return { abs: checked, rel: posix };
}

async function readTextOrNull(abs: string, rel: string): Promise<string | null> {
  try {
    const st = await fs.stat(abs);
    if (!st.isFile()) throw new PatchApplyError(`${rel} 不是普通文件`);
    return await fs.readFile(abs, 'utf-8');
  } catch (e) {
    if (e instanceof PatchApplyError) throw e;
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new PatchApplyError(`读取 ${rel} 失败：${(e as Error).message}`);
  }
}

function summarizeChanges(changes: readonly PatchFileChange[]): string {
  const lines = [`Applied patch to ${changes.length} file(s):`];
  for (const ch of changes) {
    const tag = ch.kind === 'add' ? 'A' : ch.kind === 'update' ? 'M' : 'D';
    lines.push(`- ${tag} ${ch.path}`);
  }
  return lines.join('\n');
}

export class ApplyPatchTool implements ITool<ApplyPatchArgs, ToolResult> {
  readonly name = 'apply_patch';
  readonly description =
    '一次调用完成多文件的创建/修改/删除（*** Begin Patch ... *** End Patch 补丁格式）。' +
    '适合跨文件重构或多文件改动：先用 read_file 确认目标行内容，再在 Update File hunk 中给出上下文/删除/新增行。' +
    '路径必须为工作区内相对路径；Add 要求文件不存在，Update/Delete 要求文件存在。';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'workspace_write';
  readonly executionTimeoutMs = 120_000;

  async execute(args: ApplyPatchArgs, ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args.patch !== 'string' || !args.patch.trim()) {
      return fail(ErrorCodes.TOOL_ARGS_INVALID, 'patch 不能为空');
    }
    if (!ctx.workspaceRoot) {
      return fail(ErrorCodes.TOOL_EXEC_PERMISSION_DENIED, '未打开工作区，无法应用补丁');
    }
    if (args.patch.length > MAX_PATCH_CHARS) {
      return fail(ErrorCodes.TOOL_ARGS_INVALID, `patch 过大（上限 ${MAX_PATCH_CHARS} 字符）`);
    }
    if (ctx.signal.aborted) {
      return fail(ErrorCodes.TASK_LOOP_ABORTED, '任务已取消');
    }

    let parsed;
    try {
      parsed = parseApplyPatch(args.patch);
    } catch (e) {
      const msg = e instanceof PatchFormatError ? e.message : String(e);
      return fail(ErrorCodes.TOOL_ARGS_INVALID, `补丁格式错误：${msg}`);
    }
    if (parsed.operations.length > MAX_PATCH_FILES) {
      return fail(ErrorCodes.TOOL_ARGS_INVALID, `单次 patch 最多操作 ${MAX_PATCH_FILES} 个文件`);
    }

    // 1. 路径安全校验（并拒绝不同写法指向同一物理文件的重复操作）
    const resolved = new Map<string, { abs: string; rel: string }>();
    const seenAbs = new Map<string, string>();
    try {
      for (const op of parsed.operations) {
        const target = await resolveSafeTarget(ctx.workspaceRoot, op.path);
        const existing = seenAbs.get(target.abs);
        if (existing) {
          throw new PatchFormatError(`同一文件在 patch 中以不同路径重复出现：${existing} / ${op.path}`);
        }
        seenAbs.set(target.abs, op.path);
        resolved.set(op.path, target);
      }
    } catch (e) {
      const msg = e instanceof PatchFormatError ? e.message : String(e);
      return fail(ErrorCodes.TOOL_PATH_INVALID, msg);
    }

    // 2. 读取当前内容并内存求值
    let changes: PatchFileChange[];
    try {
      const contents = new Map<string, string | null>();
      for (const op of parsed.operations) {
        const target = resolved.get(op.path)!;
        contents.set(op.path, await readTextOrNull(target.abs, target.rel));
      }
      changes = applyParsedPatch(parsed, (rel) => contents.get(rel) ?? null);
    } catch (e) {
      const msg = e instanceof PatchApplyError || e instanceof PatchFormatError ? e.message : String(e);
      return fail(ErrorCodes.TOOL_PATCH_NO_MATCH, msg);
    }

    // 3. 落盘（失败时尽力回滚已应用变更）
    const applied: PatchFileChange[] = [];
    try {
      for (const ch of changes) {
        const target = resolved.get(ch.path)!;
        if (ch.kind === 'delete') {
          await fs.unlink(target.abs);
        } else {
          await fs.mkdir(dirname(target.abs), { recursive: true });
          await fs.writeFile(target.abs, ch.after ?? '', 'utf-8');
        }
        applied.push(ch);
      }
    } catch (e) {
      log.warn({ err: String(e), applied: applied.map((c) => c.path) }, 'apply_patch write failed; rolling back');
      for (const ch of [...applied].reverse()) {
        const target = resolved.get(ch.path)!;
        try {
          if (ch.before === null) await fs.unlink(target.abs);
          else await fs.writeFile(target.abs, ch.before, 'utf-8');
        } catch (rollbackErr) {
          log.warn({ path: ch.path, err: String(rollbackErr) }, 'apply_patch rollback failed');
        }
      }
      return fail(ErrorCodes.TOOL_EXEC_FAILED, `写入失败：${(e as Error).message}`);
    }

    const editedFiles = changes.map((c) => c.path);
    const removedFiles = changes.filter((c) => c.kind === 'delete').map((c) => c.path);
    return {
      ok: true,
      content: summarizeChanges(changes),
      display: {
        editedFiles,
        removedFiles,
        fileChanges: changes.map((c) => ({
          path: c.path,
          kind: c.kind,
          beforeLines: c.before === null ? 0 : c.before.split('\n').length,
          afterLines: c.after === null ? 0 : c.after.split('\n').length,
        })),
      },
    };
  }
}
