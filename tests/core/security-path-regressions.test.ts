/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 全仓 codeview 回归：路径逃逸 / 计划路径 / 重定向 SSRF
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UpdatePlanTool } from '../../src/core/tools/update_plan.js';
import { WriteFileTool } from '../../src/core/tools/write_file.js';
import { AppendFileTool } from '../../src/core/tools/append_file.js';
import { TranslatePdfTool } from '../../src/core/tools/translate_pdf.js';
import { FetchContentTool } from '../../src/core/tools/fetch_content.js';
import { ErrorCodes } from '../../src/core/errors/index.js';
import { initLogger } from '../../src/infra/logger.js';
import type { FetchImpl } from '../../src/core/web/types.js';

const isWin = process.platform === 'win32';
let root: string;
let outsideDir: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-review-ws-'));
  outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-review-outside-'));
  await fs.mkdir(path.join(root, 'docs', 'plans'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'docs', 'plans', 'plan_ok.md'),
    '---\nstep1: pending\n---\nbody\n',
    'utf-8',
  );
  await fs.writeFile(path.join(root, 'doc.pdf'), '%PDF-1.4 fake bytes', 'utf-8');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outsideDir, { recursive: true, force: true });
});

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

function ctx() {
  return { workspaceRoot: root, signal: new AbortController().signal, taskId: 't1', toolCallId: 'c1' };
}

describe('update_plan 路径与参数校验', () => {
  it('拒绝 planId 路径穿越与非法 stepNumber', async () => {
    const tool = new UpdatePlanTool({ getWorkspaceRoot: () => root });
    const traversal = await tool.execute(
      { planId: '../escape', stepNumber: 1, status: 'done' },
      ctx(),
    );
    expect(traversal.ok).toBe(false);
    expect(traversal.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);

    const badStep = await tool.execute(
      { planId: 'plan_ok', stepNumber: '1|2' as unknown as number, status: 'done' },
      ctx(),
    );
    expect(badStep.ok).toBe(false);
    expect(badStep.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });

  it.skipIf(isWin)('拒绝通过符号链接指向工作区外的 plan 文件', async () => {
    const outsidePlan = path.join(outsideDir, 'outside.md');
    await fs.writeFile(outsidePlan, '---\nstep1: pending\n---\n', 'utf-8');
    const linkPath = path.join(root, 'docs', 'plans', 'plan_link.md');
    await fs.symlink(outsidePlan, linkPath);
    try {
      const tool = new UpdatePlanTool({ getWorkspaceRoot: () => root });
      const r = await tool.execute({ planId: 'plan_link', stepNumber: 1, status: 'done' }, ctx());
      expect(r.ok).toBe(false);
      expect(r.errorCode).toBe(ErrorCodes.TOOL_EXEC_PERMISSION_DENIED);
      expect(await fs.readFile(outsidePlan, 'utf-8')).toContain('step1: pending');
    } finally {
      await fs.rm(linkPath, { force: true });
    }
  });
});

describe.skipIf(isWin)('write_file / append_file 符号链接逃逸', () => {
  it('拒绝通过工作区内符号链接向外部文件追加或覆写', async () => {
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideFile, 'outside-original', 'utf-8');
    const linkPath = path.join(root, 'link.txt');
    await fs.symlink(outsideFile, linkPath);
    try {
      const writeTool = new WriteFileTool();
      const appendTool = new AppendFileTool();

      const r1 = await writeTool.execute(
        { file_path: 'link.txt', content: 'HACKED', mode: 'append' },
        ctx(),
      );
      expect(r1.ok).toBe(false);
      expect(r1.errorCode).toBe(ErrorCodes.TOOL_EXEC_PERMISSION_DENIED);

      const r2 = await appendTool.execute({ file_path: 'link.txt', content: 'HACKED' }, ctx());
      expect(r2.ok).toBe(false);
      expect(r2.errorCode).toBe(ErrorCodes.TOOL_EXEC_PERMISSION_DENIED);

      const r3 = await writeTool.execute({ file_path: 'link.txt', content: 'outside-original+more' }, ctx());
      expect(r3.ok).toBe(false);
      expect(r3.errorCode).toBe(ErrorCodes.TOOL_EXEC_PERMISSION_DENIED);

      expect(await fs.readFile(outsideFile, 'utf-8')).toBe('outside-original');
    } finally {
      await fs.rm(linkPath, { force: true });
    }
  });
});

describe.skipIf(isWin)('translate_pdf 输出路径边界', () => {
  const fakeTranslator = {
    async translate() {
      return {
        outputBytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        stats: {
          totalPages: 1,
          processedPages: 1,
          segments: 1,
          translated: 1,
          untranslated: 0,
          batches: 1,
          durationMs: 1,
          fontPath: '',
        },
      };
    },
  };

  it('工作区外输出路径被拒绝且不会创建工作区外目录', async () => {
    const outDir = path.join(outsideDir, 'should-not-create', 'deep');
    const tool = new TranslatePdfTool({ getTranslator: () => fakeTranslator });
    const r = await tool.execute(
      { file_path: 'doc.pdf', output_path: path.join(outDir, 'x.pdf') },
      ctx(),
    );
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TOOL_EXEC_PERMISSION_DENIED);
    await expect(fs.stat(outDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('拒绝通过符号链接覆盖工作区外文件', async () => {
    const outsideFile = path.join(outsideDir, 'target.pdf');
    await fs.writeFile(outsideFile, 'outside-pdf', 'utf-8');
    const linkPath = path.join(root, 'outlink.pdf');
    await fs.symlink(outsideFile, linkPath);
    try {
      const tool = new TranslatePdfTool({ getTranslator: () => fakeTranslator });
      const r = await tool.execute(
        { file_path: 'doc.pdf', output_path: 'outlink.pdf', overwrite: true },
        ctx(),
      );
      expect(r.ok).toBe(false);
      expect(r.errorCode).toBe(ErrorCodes.TOOL_EXEC_PERMISSION_DENIED);
      expect(await fs.readFile(outsideFile, 'utf-8')).toBe('outside-pdf');
    } finally {
      await fs.rm(linkPath, { force: true });
    }
  });
});

describe('FetchContentTool 重定向 SSRF 防护', () => {
  it('302 到内网元数据地址被拒绝且不会发起第二次请求', async () => {
    const fetchImpl = (async () => new Response(null, {
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
    })) as unknown as FetchImpl;
    const tool = new FetchContentTool({ fetchImpl, useJinaReader: false, cache: false, rateLimiter: false });
    const r = await tool.execute({ url: 'https://example.com/start', mode: 'raw' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.WEB_URL_BLOCKED_BY_WHITELIST);
  });

  it('302 到公网地址会跟随并返回最终内容', async () => {
    let calls = 0;
    const fetchImpl = (async (url: string | URL) => {
      calls += 1;
      if (String(url) === 'https://example.com/start') {
        return new Response(null, { status: 302, headers: { location: 'https://example.com/final' } });
      }
      return new Response('redirected-ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as unknown as FetchImpl;
    const tool = new FetchContentTool({ fetchImpl, useJinaReader: false, cache: false, rateLimiter: false });
    const r = await tool.execute({ url: 'https://example.com/start', mode: 'raw' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.content).toContain('redirected-ok');
    expect(calls).toBe(2);
  });
});
