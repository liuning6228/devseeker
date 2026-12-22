/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11/12 · Panel 纯/半纯辅助函数（从 panel.ts 拆出）。
 */

import * as vscode from 'vscode';
import { exec } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import type { Message } from '../providers/types.js';
import type { VscodeTerminalManager } from '../core/tools/vscode-terminal.js';
import type { PlanPhase } from '../core/task/plan-orchestrator.js';

// ─────────── W7b4b · helpers ───────────

/**
 * T1 · 带超时的 Promise 包装：超时 reject 交由调用方 catch（原 promise 结果丢弃）。
 * 用于检索提示注入的护栏：e5-small query 向量化冷启动不应拖慢首轮构建。
 */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** 读取文件指定行范围的内容（1-based，闭区间）；缺失/失败给友好 fallback 文本 */
export async function readHintText(filePath: string, startLine: number, endLine: number): Promise<string> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const lines = content.split(/\r?\n/);
    if (startLine < 1 || startLine > lines.length) {
      return `[invalid line range: ${startLine}-${endLine}, file has ${lines.length} lines]`;
    }
    const selected = lines.slice(startLine - 1, endLine);
    return selected.join('\n');
  } catch (e: unknown) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return `[file deleted: ${filePath}]`;
    }
    return `[error reading ${filePath}: ${err.message}]`;
  }
}

/**
 * P1-4 · 从用户输入中提取候选报错文件路径（相对/绝对，常见源码扩展名）。
 * 用于 IDE 诊断升级 L1 判定；无命中返回空数组。
 */
export function extractFilePathCandidates(text: string): string[] {
  const RE =
    /(?:^|[\s"'`(:])([\w./@-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|swift|cs|c|cpp|h|hpp|php|rb|vue|svelte))\b/gi;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = RE.exec(text)) !== null) {
    const p = m[1];
    // 过滤 URL 路径（http/https 开头）与明显的模板噪音
    if (!/^(?:https?:|www\.)/i.test(p) && !out.includes(p)) {
      out.push(p);
    }
    if (out.length >= 10) break;
  }
  return out;
}

/** P0-3 · 活跃文件光标附近 ±30 行（用户正在看的文件最可能相关；超大文件跳过） */
export function collectActiveFileContext(): string | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return undefined;
  const doc = editor.document;
  const total = doc.lineCount;
  if (total > 5000) return undefined;
  const cursorLine = editor.selection.active.line;
  const start = Math.max(0, cursorLine - 30);
  const end = Math.min(total - 1, cursorLine + 30);
  const rel = vscode.workspace.asRelativePath(doc.uri, false);
  const lines: string[] = [];
  for (let i = start; i <= end; i++) {
    lines.push(`${i + 1}\t${doc.lineAt(i).text}`);
  }
  return `<debug_active_file>${rel}（光标行 ${cursorLine + 1}，此处 ±30 行）\n${lines.join('\n')}</debug_active_file>`;
}

/** P0-3 · 最近一次提交的 diff（git diff HEAD~1）前 50 行；无提交/非 git 仓库返回 undefined */
export function collectRecentGitDiff(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    exec('git diff HEAD~1', { cwd, timeout: 3000, maxBuffer: 128 * 1024 }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        resolve(undefined);
        return;
      }
      const lines = stdout.split('\n').slice(0, 50);
      resolve(
        `<debug_git_diff>最近一次提交（HEAD~1）改动，前 ${lines.length} 行\n${lines.join('\n')}</debug_git_diff>`,
      );
    });
  });
}

/** P0-3 · 后台终端最近输出尾部 30 行（复现命令的错误日志）；无输出返回 undefined */
export function collectTerminalTail(manager: VscodeTerminalManager): string | undefined {
  try {
    const snaps = manager.list();
    if (snaps.length === 0) return undefined;
    const parts: string[] = [];
    for (const s of snaps.slice(-3)) {
      const tail = (s.output ?? '').split('\n').slice(-30).join('\n');
      if (tail.trim()) {
        parts.push(`--- terminal ${s.id} [${s.status}] ${s.command || 'unknown'} ---\n${tail}`);
      }
    }
    return parts.length > 0
      ? `<debug_terminal>后台终端最近输出（尾部）\n${parts.join('\n')}</debug_terminal>`
      : undefined;
  } catch {
    return undefined;
  }
}

/** 同步读 before 快照；文件不存在 → undefined；超过 2MB → undefined（避免大文件内存占用） */
export function readBeforeSync(absPath: string): string | undefined {
  try {
    const stat = fsSync.statSync(absPath);
    if (!stat.isFile()) return undefined;
    if (stat.size > 2 * 1024 * 1024) return undefined;
    return fsSync.readFileSync(absPath, 'utf-8');
  } catch {
    return undefined;
  }
}


// ─────────── Vision by SubAgent · helpers ───────────

/**
 * 从 Message['content'] 中移除所有 image_url 类型的 ContentPart，
 * 返回仅含 text 部分的内容。若全部是图片，返回占位符文本。
 */
export function stripImagesFromContent(content: Message['content']): Message['content'] {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content;
  const textParts = content.filter(p => p.type !== 'image_url');
  if (textParts.length === 0) {
    return '[用户上传了图片，等待分析...]';
  }
  // 合并相邻的 text part（避免冗余）
  const merged: Array<{ type: 'text'; text: string }> = [];
  for (const p of textParts) {
    if (p.type === 'text') {
      const last = merged[merged.length - 1];
      if (last) {
        last.text += '\n' + p.text;
      } else {
        merged.push({ type: 'text', text: p.text });
      }
    }
  }
  return merged.length === 1 ? merged[0].text : merged;
}

/**
 * 从 messages 数组中移除所有 image_url content parts，
 * 使 LLM 主线程（deepseek）不会收到不支持的内容类型。
 * 图片由 LLM 主动调 Agent(type: "Vision") 子代理处理。
 */
export function stripImagesFromMessages(messages: Message[]): Message[] {
  return messages.map(m => {
    if (m.role !== 'user') return m;
    if (typeof m.content === 'string') return m;
    if (!Array.isArray(m.content)) return m;
    const hasImage = m.content.some(p => p.type === 'image_url');
    if (!hasImage) return m;
    return { ...m, content: stripImagesFromContent(m.content) };
  });
}

// ─────────── M7-1 · steering 分流 ───────────

/**
 * 运行中收到的输入应否作为「追加指令（steering）」入队，而不是中止任务重开一轮。
 *
 * 判据（纯函数，白盒用例直接锁定）：
 * - 任务仍在跑（`isRunning()`）—— 空闲时的输入是普通新任务；
 * - 没有图片附件 —— steering 队列只收文本，带图的输入退回"中止 + 重开"旧语义；
 * - 文本非空 —— 空输入不该进队列（也不该开新任务）。
 *
 * 用户想真正打断走 `abort` 消息分支，不经过这里。
 */
export function shouldQueueAsSteering(input: {
  running: boolean;
  images?: readonly string[];
  text: string;
}): boolean {
  return input.running && (input.images?.length ?? 0) === 0 && input.text.trim().length > 0;
}

/**
 * P1 · 根据 Spec 编排阶段生成提示文本。
 * 告诉 LLM 当前处于 Spec 工作流的哪个阶段，下一步应该做什么。
 */
export function buildSpecPhaseHint(phase: PlanPhase): string {
  const hints: Record<string, string> = {
    requirement: '[Spec Stage 1/5] 当前阶段：需求梳理。请使用 AskUserQuestion 收集需求细节，然后写入 spec.md 的「需求」部分。',
    explore: '[Spec Stage 2/5] 当前阶段：代码探索。请使用 Agent(preset:"explorer") 探索代码库，了解受影响模块和接口。',
    plan: '[Spec Stage 3/5] 当前阶段：方案设计。请综合探索结果，设计实现方案，更新 spec.md 的「方案」部分。',
    task_split: '[Spec Stage 4/5] 当前阶段：任务拆分。请将方案拆解为离散任务列表，更新 spec.md 的「任务」部分。',
    verify: '[Spec Stage 5/5] 当前阶段：校验。请使用 Agent(preset:"verifier") 验证 spec 中引用的文件/符号是否存在。',
    complete: '[Spec] 所有阶段已完成。可以开始按任务列表执行实现。',
  };
  return hints[phase] ?? '';
}
