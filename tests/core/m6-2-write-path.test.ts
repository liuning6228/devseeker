/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M6-2 白盒回归 · 写路径正确性（CODE-REVIEW-0.9.9 D-03 / D-04 / D-07 / D-08）
 *
 * - D-03：search_replace 回退匹配用 `.replace(matchedText)` 只按「首次出现」替换，
 *         可能改错位置；精确路径的 `.replace` 会展开 `$&`；回退分支绕过 settings 校验。
 * - D-04：write_file 的 settings 校验只拿 append 片段去 JSON.parse，合法追加被误拒。
 * - D-07：路径锁 key 未归一（相对/绝对路径各占一把锁）；超时后底层写入仍在进行时锁已释放。
 * - D-08：write_file 冲突检测用 absPath 查以 realpath 为 key 的缓存，软链/大小写场景静默跳过。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SearchReplaceTool } from '../../src/core/tools/search_replace.js';
import { WriteFileTool } from '../../src/core/tools/write_file.js';
import { FileStateCache } from '../../src/core/tools/file-state-cache.js';
import { resetPathLocks, resolveLockPath } from '../../src/core/tools/path-lock.js';
import { ToolRegistry, ToolRunner } from '../../src/core/tools/registry.js';
import type { ITool, ToolResult } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';
import { initLogger } from '../../src/infra/logger.js';
import { makeTempDir } from '../helpers/tmp.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let ws: string;

beforeEach(async () => {
  initLogger({ logDir: path.join(os.tmpdir(), 'devseeker-test-logs'), level: 'error', dev: false });
  ws = await makeTempDir('m6-2-');
  resetPathLocks();
});

afterEach(() => resetPathLocks());

function ctx(extra: Record<string, unknown> = {}) {
  return {
    workspaceRoot: ws,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
    ...extra,
  };
}

describe('D-03 · search_replace 回退/精确路径', () => {
  const tool = new SearchReplaceTool();

  it('行 trim 回退：按匹配下标替换，不误改前文中相同子串', async () => {
    const fp = path.join(ws, 'a.ts');
    // 第 1 行包含子串 "  foo();"，但整行 trim 后不等于 "foo();"；真正命中的是第 2 行
    await fs.writeFile(fp, '//  foo(); old\n  foo();\nend\n', 'utf-8');
    const res = await tool.execute({ file_path: 'a.ts', old_string: 'foo();   ', new_string: '  bar();' }, ctx());
    expect(res.ok).toBe(true);
    expect(await fs.readFile(fp, 'utf-8')).toBe('//  foo(); old\n  bar();\nend\n');
  });

  it('精确路径：new_string 中的 $& / $$ 原样写入，不被展开', async () => {
    const fp = path.join(ws, 'b.ts');
    await fs.writeFile(fp, 'const x = PLACEHOLDER;\n', 'utf-8');
    const res = await tool.execute(
      { file_path: 'b.ts', old_string: 'PLACEHOLDER', new_string: "'$&-$$-$`'" },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(await fs.readFile(fp, 'utf-8')).toBe("const x = '$&-$$-$`';\n");
  });

  it('回退路径同样经过 settings 校验：替换后非法 JSON 被拒且原文件不变', async () => {
    await fs.mkdir(path.join(ws, '.vscode'));
    const fp = path.join(ws, '.vscode', 'settings.json');
    const original = '{\n  "a": 1\n}\n';
    await fs.writeFile(fp, original, 'utf-8');
    // old_string 带行尾空白 → 精确匹配失败，走行 trim 回退
    const res = await tool.execute(
      { file_path: '.vscode/settings.json', old_string: '"a": 1   ', new_string: '"a": 1,,' },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect(await fs.readFile(fp, 'utf-8')).toBe(original);
  });
});

describe('D-04 · write_file settings 校验用写后全文', () => {
  const tool = new WriteFileTool();

  beforeEach(async () => {
    await fs.mkdir(path.join(ws, '.vscode'));
    await fs.writeFile(path.join(ws, '.vscode', 'settings.json'), '{"a":1}', 'utf-8');
  });

  it('显式 append 合法片段（尾随换行）不被误拒', async () => {
    const res = await tool.execute(
      { file_path: '.vscode/settings.json', content: '\n', mode: 'append' },
      ctx(),
    );
    expect(res.ok).toBe(true);
    expect(await fs.readFile(path.join(ws, '.vscode', 'settings.json'), 'utf-8')).toBe('{"a":1}\n');
  });

  it('智能 append（overwrite 内容以原文开头）按全文校验通过', async () => {
    const res = await tool.execute({ file_path: '.vscode/settings.json', content: '{"a":1}\n' }, ctx());
    expect(res.ok).toBe(true);
    expect(await fs.readFile(path.join(ws, '.vscode', 'settings.json'), 'utf-8')).toBe('{"a":1}\n');
  });

  it('append 后全文非法 JSON 仍被拒绝', async () => {
    const res = await tool.execute(
      { file_path: '.vscode/settings.json', content: ',"b":2}', mode: 'append' },
      ctx(),
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect(await fs.readFile(path.join(ws, '.vscode', 'settings.json'), 'utf-8')).toBe('{"a":1}');
  });
});

describe('D-08 · write_file 冲突检测按 realpath 查缓存', () => {
  it('经目录软链（junction）访问同一文件，外部修改仍被检测为冲突', async () => {
    // 软链目标必须在工作区内（指向工作区外会被边界校验拒绝）
    const real = path.join(ws, 'real');
    await fs.mkdir(real);
    const file = path.join(real, 'a.ts');
    await fs.writeFile(file, 'v1\n', 'utf-8');
    const link = path.join(ws, 'link');
    await fs.symlink(real, link, 'junction');

    const cache = new FileStateCache();
    const st = await fs.stat(file);
    cache.record(await fs.realpath(file), st.mtimeMs, 't1');
    // 外部修改：mtime 前移 10s，确保与缓存不同
    await fs.writeFile(file, 'v2-external\n', 'utf-8');
    const later = new Date(st.mtimeMs + 10_000);
    await fs.utimes(file, later, later);

    const res = await new WriteFileTool().execute(
      { file_path: 'link/a.ts', content: 'v3\n' },
      ctx({ fileStateCache: cache }),
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(ErrorCodes.TOOL_PATCH_CONFLICT);
    expect(await fs.readFile(file, 'utf-8')).toBe('v2-external\n');
  });

  it('Windows：缓存 key 大小写不敏感', () => {
    if (process.platform !== 'win32') return;
    const cache = new FileStateCache();
    cache.record('C:\\WS\\A.ts', 1);
    expect(cache.get('c:\\ws\\a.ts')?.recordedMtimeMs).toBe(1);
  });
});

describe('D-07 · 路径锁归一与超时后持锁', () => {
  it('resolveLockPath：相对路径与绝对路径归一到同一 realpath（含尚不存在的新文件）', async () => {
    await fs.writeFile(path.join(ws, 'x.ts'), '', 'utf-8');
    const realWs = await fs.realpath(ws);
    expect(await resolveLockPath('x.ts', ws)).toBe(path.join(realWs, 'x.ts'));
    expect(await resolveLockPath(path.join(ws, 'x.ts'), ws)).toBe(path.join(realWs, 'x.ts'));
    expect(await resolveLockPath('new-file.ts', ws)).toBe(path.join(realWs, 'new-file.ts'));
  });

  function fakeWriter(events: string[], delayMs: number): ITool<Record<string, unknown>, ToolResult> {
    return {
      name: 'write_file',
      description: '',
      parameters: {},
      safetyLevel: 'read_only',
      async execute(args) {
        const tag = String(args['tag']);
        events.push(`${tag}:start`);
        await sleep(delayMs);
        events.push(`${tag}:end`);
        return { ok: true, content: tag };
      },
    };
  }

  function runOpts(args: Record<string, unknown>, timeoutMs?: number) {
    return {
      toolCallId: `c-${String(args['tag'])}`,
      name: 'write_file',
      args,
      workspaceRoot: ws,
      signal: new AbortController().signal,
      taskId: 't',
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }

  it('相对路径与绝对路径写同一文件严格串行', async () => {
    const events: string[] = [];
    const registry = new ToolRegistry();
    registry.register(fakeWriter(events, 30));
    const runner = new ToolRunner(registry);
    await Promise.all([
      runner.run(runOpts({ tag: 'rel', file_path: 'same.ts' })),
      runner.run(runOpts({ tag: 'abs', file_path: path.join(ws, 'same.ts') })),
    ]);
    // 先后顺序取决于异步 realpath 谁先完成；只断言「不交错」
    expect(events).toHaveLength(4);
    const [a, b, c, d] = events.map((e) => e.split(':'));
    expect([a![1], b![1], c![1], d![1]]).toEqual(['start', 'end', 'start', 'end']);
    expect(a![0]).toBe(b![0]);
    expect(c![0]).toBe(d![0]);
    expect(a![0]).not.toBe(c![0]);
  });

  it('超时返回后，锁持有到底层执行真正结束（后续同路径写入不交错）', async () => {
    const events: string[] = [];
    const registry = new ToolRegistry();
    registry.register(fakeWriter(events, 150));
    const runner = new ToolRunner(registry);

    const first = await runner.run(runOpts({ tag: 'slow', file_path: 'same.ts' }, 30));
    expect(first.ok).toBe(false);
    expect(first.errorCode).toBe(ErrorCodes.TOOL_EXEC_TIMEOUT);

    await runner.run(runOpts({ tag: 'next', file_path: 'same.ts' }));
    expect(events).toEqual(['slow:start', 'slow:end', 'next:start', 'next:end']);
  });
});
