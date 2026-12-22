/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 可选的 LLM 模块摘要（默认关闭）
 *
 * 为什么默认关（方案 §C.3.4 的理由，这里再固化一次）：
 * 全仓摘要 = O(模块数) 次调用，每次还必须带文件内容，token 成本与主对话同量级；
 * 而"结构 + 上下游 + 热点符号"已经回答了 80% 的"这仓库怎么组织的"。
 *
 * 因此本模块的纪律：
 *   - 只对 **TOP N 模块**（默认 10，按热度）各调一次，`maxTokens` 默认 300；
 *   - **任何失败都静默降级**为纯结构（不抛错、不阻断生成、不写空摘要）；
 *   - 显式 `thinking:'off' + reasoningEffort:'low'`：不传会走 Provider 自身配置，
 *     reasoner 档会把 300 token 全烧在思考上（行内补全那边踩过同一个坑）。
 */

import type { IProvider } from '../../providers/base.js';
import type { CreateMessageOptions, StreamEvent } from '../../providers/types.js';
import type { WikiModel } from './types.js';

export interface WikiSummarizeOptions {
  resolveProvider(): { provider: IProvider; model?: string } | undefined;
  /** 读模块代表文件（绝对路径）；调用方传真实 fs，测试可注入 */
  readFile(absPath: string): Promise<string>;
  workspaceRoot: string;
  /** 最多给几个模块写摘要（默认 10） */
  maxModules?: number;
  /** 每个模块最多带多少字符的代码（默认 3000） */
  maxCharsPerModule?: number;
  /** 单次摘要的输出上限（默认 300 token） */
  maxTokens?: number;
  /** 单模块超时（默认 20s） */
  timeoutMs?: number;
  record?(info: {
    provider: IProvider;
    model?: string;
    promptTokens: number;
    completionTokens: number;
  }): void;
  notify?(text: string): void;
}

const SYSTEM_PROMPT =
  '你是代码架构助手。根据给出的文件片段，用一句话（不超过 80 个汉字）说明这个模块负责什么。' +
  '只输出这句话本身：不要 markdown、不要标题、不要复述文件路径、不要列举文件名。';

/** 每个模块最多读几个代表文件（取模块文件清单的前 N 个） */
const FILES_PER_MODULE = 3;

/**
 * 为 TOP N 模块生成摘要。
 *
 * 返回 `{ [modulePath]: summary }`；未生成的模块**不出现在**结果里
 * （`buildWikiModel` 据此决定是否渲染"模块职责"一节）。
 */
export async function summarizeModules(
  model: WikiModel,
  opts: WikiSummarizeOptions,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const maxModules = Math.max(1, Math.min(50, opts.maxModules ?? 10));
  const maxChars = Math.max(200, Math.min(20_000, opts.maxCharsPerModule ?? 3000));
  const maxTokens = Math.max(32, Math.min(2000, opts.maxTokens ?? 300));
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? 20_000);

  const resolved = opts.resolveProvider();
  if (!resolved) {
    opts.notify?.('未找到可用模型，Wiki 按纯结构生成');
    return out;
  }

  for (const mod of model.modules.slice(0, maxModules)) {
    try {
      const snippet = await collectSnippet(mod.files, opts, maxChars);
      if (snippet.length === 0) continue;

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      let text = '';
      let promptTokens = 0;
      let completionTokens = 0;
      try {
        const options: CreateMessageOptions = {
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: `模块：${mod.path}\n\n${snippet}` },
          ],
          maxTokens,
          temperature: 0,
          thinking: 'off',
          reasoningEffort: 'low',
          signal: ac.signal,
        };
        for await (const ev of resolved.provider.createMessage(options) as AsyncIterable<StreamEvent>) {
          if (ev.type === 'text_delta') text += ev.text;
          else if (ev.type === 'stream_restart') {
            text = '';
            promptTokens = 0;
            completionTokens = 0;
          } else if (ev.type === 'usage') {
            promptTokens = ev.promptTokens;
            completionTokens = ev.completionTokens;
          } else if (ev.type === 'error') {
            // 单模块失败 → 静默跳过（不写半截摘要）
            text = '';
            break;
          }
        }
      } finally {
        clearTimeout(timer);
      }

      // 超时后 provider 可能只是“忽略 signal 继续跑完”：那种文本是半截句，
      // 写进页面会变成假的“模块职责”，所以一律当失败处理（不写、不记账）。
      if (ac.signal.aborted) continue;

      const clean = normalizeSummary(text);
      if (clean.length > 0) {
        out[mod.path] = clean;
        if (promptTokens > 0 || completionTokens > 0) {
          opts.record?.({
            provider: resolved.provider,
            model: resolved.model,
            promptTokens,
            completionTokens,
          });
        }
      }
    } catch {
      // 任何异常都不影响 Wiki 主体：该模块没有摘要而已
    }
  }
  return out;
}

/** 拼接模块代表文件（每个截断到 maxChars / FILES_PER_MODULE，总量不超 maxChars） */
async function collectSnippet(
  files: string[],
  opts: WikiSummarizeOptions,
  maxChars: number,
): Promise<string> {
  const perFile = Math.max(200, Math.floor(maxChars / FILES_PER_MODULE));
  const parts: string[] = [];
  let used = 0;
  for (const rel of files.slice(0, FILES_PER_MODULE)) {
    try {
      const abs = joinSafe(opts.workspaceRoot, rel);
      const raw = await opts.readFile(abs);
      const body = raw.slice(0, perFile);
      parts.push(`--- ${rel} ---\n${body}`);
      used += body.length;
      if (used >= maxChars) break;
    } catch {
      // 读不到就跳过该文件（例如索引里残留的已删文件）
    }
  }
  return parts.join('\n\n');
}

function joinSafe(root: string, rel: string): string {
  const r = root.replace(/[\\/]+$/, '');
  const p = rel.replace(/^[\\/]+/, '');
  return `${r}/${p}`;
}

/** 去掉代码块围栏/多余空行，压成一行（摘要要能塞进面板一行） */
export function normalizeSummary(raw: string): string {
  return raw
    .replace(/```[a-zA-Z]*\n?/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .trim()
    .slice(0, 300);
}
