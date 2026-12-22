/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-5 · 发布前安全门白盒测试
 *
 * 覆盖：
 * - secret-scan：5 类密钥 fixture 全召回 + 占位值不误报 + diff 只扫新增行 + 掩码
 * - static-hints：四类模式提示
 * - ignore-rules：默认排除 + .devseekerignore 取反/通配
 * - dependency-audit：npm audit --json fixture 解析（不触网）
 * - handoff：交接命令识别
 * - security_scan 工具：tmp 目录 + 注入 git runner（验收"净仓 0 findings / 密钥必召回"）
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  scanText,
  scanDiff,
  maskExcerpt,
  formatFindingsTable,
  type SecretKind,
} from '../../src/core/security/secret-scan';
import { scanStaticHints } from '../../src/core/security/static-hints';
import { createIgnoreMatcher, isIgnoredPath } from '../../src/core/security/ignore-rules';
import { parseAuditJson, formatAuditTable } from '../../src/core/security/dependency-audit';
import { matchHandoffCommand } from '../../src/core/security/handoff';
import { SecurityScanTool } from '../../src/core/tools/security_scan';
import type { GitRunResult } from '../../src/core/tools/git';
import type { ToolContext } from '../../src/core/tools/types';

// ─────────── secret-scan ───────────

describe('secret-scan · 5 类密钥 fixture 全召回', () => {
  const fixtures: Array<{ kind: SecretKind; text: string }> = [
    { kind: 'private-key', text: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA' },
    { kind: 'aws-access-key', text: 'aws_access_key_id = AKIAIOSFODNN7EXAMPLE' },
    { kind: 'aliyun-access-key', text: 'ALIYUN_AK=LTAIAbCdEfGhIjKlMnOpQr' },
    { kind: 'personal-access-token', text: 'token: ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789' },
    {
      kind: 'jwt',
      text: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    },
  ];

  for (const f of fixtures) {
    it(`召回 ${f.kind}`, () => {
      const found = scanText(f.text, 'fixture.txt');
      expect(found.some((x) => x.kind === f.kind)).toBe(true);
      expect(found.every((x) => x.excerpt.includes('*'))).toBe(true); // 掩码，不回显原文
    });
  }

  it('占位/示例值不误报（generic-secret 噪声预算）', () => {
    expect(scanText('password = "changeme123456"')).toHaveLength(0);
    expect(scanText('api_key: "your_api_key_here"')).toHaveLength(0);
  });

  it('掩码摘录不含完整匹配', () => {
    const m = maskExcerpt('ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    expect(m).not.toContain('AbCdEfGhIjKl');
    expect(m).toContain('*');
  });

  it('scanDiff 只看新增行：+ 行命中、- 行与上下文不命中', () => {
    // 新文件两行：context(line1) + added(line2)；removed 行属于旧文件不占新行号
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' context line',
      '- removed: AKIAIOSFODNN7EXPIRED',
      '+ added token ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
    ].join('\n');
    const found = scanDiff(diff);
    expect(found).toHaveLength(1);
    expect(found[0].kind).toBe('personal-access-token');
    expect(found[0].file).toBe('src/a.ts');
    expect(found[0].line).toBe(2);
  });

  it('空 findings → 0 findings 文案', () => {
    expect(formatFindingsTable([])).toContain('0 findings');
  });
});

// ─────────── static-hints ───────────

describe('static-hints · 四类模式', () => {
  it('exec 字符串拼接', () => {
    // 拼接构造样例，避免检测器把测试夹具本身当命中
    expect(scanStaticHints('ex' + 'ec("ls " + userInput)').some((h) => h.kind === 'shell-concat')).toBe(true);
  });
  it('path join 疑似外部输入', () => {
    expect(scanStaticHints('const p = path.join(root, req.params.file)').some((h) => h.kind === 'path-unnormalized')).toBe(true);
  });
  it('eval / new Function', () => {
    expect(scanStaticHints('const r = ev' + 'al(expr)').some((h) => h.kind === 'eval-usage')).toBe(true);
    expect(scanStaticHints('f = new Fu' + 'nction("a", code)').some((h) => h.kind === 'eval-usage')).toBe(true);
  });
  it('fs.rm 递归无守卫', () => {
    expect(scanStaticHints('fs.rmSync(dir, { recursive: true, force: true })').some((h) => h.kind === 'rm-recursive')).toBe(true);
  });
  it('正常代码不误报', () => {
    expect(scanStaticHints('execFile("git", ["status"], { cwd })')).toHaveLength(0);
  });
});

// ─────────── ignore-rules ───────────

describe('ignore-rules · .devseekerignore 语义', () => {
  it('默认排除 node_modules / dist / 锁文件', () => {
    const m = createIgnoreMatcher();
    expect(isIgnoredPath(m, 'node_modules/foo/index.js')).toBe(true);
    expect(isIgnoredPath(m, 'dist/bundle.js')).toBe(true);
    expect(isIgnoredPath(m, 'package-lock.json')).toBe(true);
    expect(isIgnoredPath(m, 'src/core/app.ts')).toBe(false);
  });

  it('用户规则：通配 + 取反（后写覆盖先写）', () => {
    const m = createIgnoreMatcher(['*.snap', '!tests/keep.snap']);
    expect(isIgnoredPath(m, 'tests/a.snap')).toBe(true);
    expect(isIgnoredPath(m, 'tests/keep.snap')).toBe(false);
  });

  it('目录规则任意层级命中', () => {
    const m = createIgnoreMatcher(['coverage/']);
    expect(isIgnoredPath(m, 'packages/x/coverage/lcov.info')).toBe(true);
  });
});

// ─────────── dependency-audit ───────────

describe('dependency-audit · npm audit --json 解析', () => {
  const fixture = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      'ua-parser-js': {
        name: 'ua-parser-js',
        severity: 'critical',
        range: '<1.0.41',
        fixAvailable: { name: 'ua-parser-js', version: '1.0.41', isSemverMajor: false },
        via: [
          {
            source: 1,
            name: 'ua-parser-js',
            dependency: 'ua-parser-js',
            title: 'Regular Expression Denial of Service',
            severity: 'critical',
            url: 'https://github.com/advisories/GHSA-fhxd-pjpg-j3f2',
            cve: 'CVE-2022-25927',
            range: '<1.0.33',
          },
        ],
      },
    },
  });

  it('映射为 CVE 表并统计', () => {
    const r = parseAuditJson(fixture);
    expect(r.status).toBe('ok');
    expect(r.vulnerabilities).toHaveLength(1);
    expect(r.vulnerabilities[0].name).toBe('ua-parser-js');
    expect(r.vulnerabilities[0].severity).toBe('critical');
    expect(r.vulnerabilities[0].cves).toContain('CVE-2022-25927');
    expect(r.vulnerabilities[0].fixAvailable).toBe('1.0.41');
    expect(r.counts.critical).toBe(1);
    expect(formatAuditTable(r)).toContain('CVE-2022-25927');
  });

  it('空报告 → 0 vulnerabilities；非法 JSON → unavailable（不伪装无漏洞）', () => {
    expect(parseAuditJson('{}').vulnerabilities).toHaveLength(0);
    const bad = parseAuditJson('not json');
    expect(bad.status).toBe('unavailable');
    expect(formatAuditTable(bad)).toContain('不等同于');
  });
});

// ─────────── handoff ───────────

describe('handoff · 交接命令识别', () => {
  it('命中 push/publish/vsce/deploy', () => {
    expect(matchHandoffCommand('git push origin main')?.kind).toBe('git-push');
    expect(matchHandoffCommand('git push')?.kind).toBe('git-push');
    expect(matchHandoffCommand('git add -A ; git push')?.kind).toBe('git-push');
    expect(matchHandoffCommand('npx vsce package')?.kind).toBe('vsce-publish');
    expect(matchHandoffCommand('npm publish --access public')?.kind).toBe('package-publish');
    expect(matchHandoffCommand('docker push my/img:latest')?.kind).toBe('deploy');
  });
  it('普通命令不误判', () => {
    expect(matchHandoffCommand('git status')).toBeUndefined();
    expect(matchHandoffCommand('git push-pull-helper --dry')).toBeUndefined(); // push 后非空白/词尾 → 不算
    expect(matchHandoffCommand('npm run build')).toBeUndefined();
    expect(matchHandoffCommand(undefined)).toBeUndefined();
  });
});

// ─────────── security_scan 工具 ───────────

describe('security_scan 工具（注入 git runner + tmp 工作区）', () => {
  function makeCtx(root: string): ToolContext {
    return {
      workspaceRoot: root,
      signal: new AbortController().signal,
      taskId: 't1',
      toolCallId: 'c1',
    };
  }

  it('worktree  scope：密钥文件必召回 + 净文件 0 追加', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-sec-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src/leak.ts'), 'const t = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";\n');
      writeFileSync(join(dir, 'src/clean.ts'), 'export const a = 1;\n');
      const gitRunner = async (): Promise<GitRunResult> => ({
        stdout: 'src/leak.ts\nsrc/clean.ts\n',
        stderr: '',
        code: 0,
      });
      const auditRunner = async (): Promise<{ stdout: string; code: number }> => ({ stdout: '{}', code: 0 });
      const tool = new SecurityScanTool({ gitRunner, auditRunner });
      const res = await tool.execute({ scope: 'worktree', targets: ['secrets'] }, makeCtx(dir));
      expect(res.ok).toBe(true);
      expect(res.content).toContain('personal-access-token');
      expect(res.content).toContain('src/leak.ts#L1');
      expect(res.content).not.toContain('ghp_AbCdEfGhIjKl'); // 掩码：绝不回显完整密钥
      expect(res.content).toContain('实际检查 2 个文件');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('staged scope：只扫 diff 新增行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-sec2-'));
    try {
      const diff = [
        'diff --git a/env.txt b/env.txt',
        '--- /dev/null',
        '+++ b/env.txt',
        '@@ -0,0 +1,1 @@',
        '+AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      ].join('\n');
      const gitRunner = async (): Promise<GitRunResult> => ({ stdout: diff, stderr: '', code: 0 });
      const tool = new SecurityScanTool({ gitRunner, auditRunner: async () => ({ stdout: '{}', code: 0 }) });
      const res = await tool.execute({ scope: 'staged', targets: ['secrets'] }, makeCtx(dir));
      expect(res.ok).toBe(true);
      expect(res.content).toContain('aws-access-key');
      expect(res.content).toContain('env.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('M8-3 worktree：taint 命中 + SBOM 交叉核对 + 总体风险 rollup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-sec3-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src/vuln.ts'), 'const cmd = "rm -rf " + userInput;\nchild.exec("rm -rf " + userInput);\n');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lodash: '^4.17.20' } }));
      const gitRunner = async (): Promise<GitRunResult> => ({ stdout: 'src/vuln.ts\npackage.json\n', stderr: '', code: 0 });
      const auditJson = JSON.stringify({
        vulnerabilities: {
          lodash: { severity: 'high', range: '<4.17.21', fixAvailable: '4.17.21', via: [{ title: 'prototype pollution', severity: 'high', cve: 'CVE-2020-8203' }] },
        },
      });
      const tool = new SecurityScanTool({ gitRunner, auditRunner: async () => ({ stdout: auditJson, code: 0 }) });
      const res = await tool.execute({ scope: 'worktree', targets: ['taint', 'sbom'] }, makeCtx(dir));
      expect(res.ok).toBe(true);
      // 污点段命中命令注入（critical）
      expect(res.content).toContain('污点/注入分析');
      expect(res.content).toContain('command-injection');
      // SBOM 段列出组件并交叉核对到 lodash 漏洞
      expect(res.content).toContain('软件物料清单 SBOM');
      expect(res.content).toContain('pkg:npm/lodash@^4.17.20');
      expect(res.content).toContain('带已知漏洞组件 1 个');
      // 总体风险归并为 CRITICAL（command-injection=critical）
      expect(res.content).toContain('总体风险：CRITICAL');
      expect((res.display as Record<string, unknown>)?.overall).toBe('critical');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('M8-3 净代码 + 无漏洞审计 → 总体风险 NONE（无 high/critical 信号）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-sec4-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src/clean.ts'), 'export const a = execFile("ls", ["-la"]);\n');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lodash: '^4.17.21' } }));
      const gitRunner = async (): Promise<GitRunResult> => ({ stdout: 'src/clean.ts\npackage.json\n', stderr: '', code: 0 });
      const tool = new SecurityScanTool({ gitRunner, auditRunner: async () => ({ stdout: '{}', code: 0 }) });
      const res = await tool.execute({ scope: 'worktree', targets: ['taint', 'sbom'] }, makeCtx(dir));
      expect(res.ok).toBe(true);
      expect(res.content).toContain('Taint analysis: 0 findings');
      expect((res.display as Record<string, unknown>)?.overall).toBe('none');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ─────────── codeview review-fix 回归 ───────────

  it('review-fix#4 staged + 默认 targets：静态提示如实披露"不适用"，绝不假干净 0 findings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-sec5-'));
    try {
      const gitRunner = async (): Promise<GitRunResult> => ({ stdout: 'diff --git a/x.ts b/x.ts\n+++ b/x.ts\n@@ -0,0 +1,1 @@\n+export const a = 1;\n', stderr: '', code: 0 });
      const tool = new SecurityScanTool({ gitRunner, auditRunner: async () => ({ stdout: '{}', code: 0 }) });
      const res = await tool.execute({ scope: 'staged' }, makeCtx(dir));
      expect(res.ok).toBe(true);
      expect(res.content).toContain('静态提示：不适用');
      expect(res.content).not.toContain('静态提示（0 findings）');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('review-fix#5 taint-only 组合也必须输出独立覆盖度段（少扫披露不随 secrets 丢失）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-sec6-'));
    try {
      writeFileSync(join(dir, 'src-a.ts'), 'export const a = 1;\n');
      const gitRunner = async (): Promise<GitRunResult> => ({ stdout: 'src-a.ts\n', stderr: '', code: 0 });
      const tool = new SecurityScanTool({ gitRunner, auditRunner: async () => ({ stdout: '{}', code: 0 }) });
      const res = await tool.execute({ scope: 'worktree', targets: ['taint'] }, makeCtx(dir));
      expect(res.ok).toBe(true);
      expect(res.content).toContain('## 覆盖度');
      expect(res.content).toContain('实际检查 1 个文件');
      expect(res.content).not.toContain('密钥/凭证');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('review-fix#6 sbom-only + 传递依赖 critical 漏洞：未命中声明组件仍计入总体风险 CRITICAL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-sec7-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lodash: '^4.17.21' } }));
      const auditJson = JSON.stringify({
        vulnerabilities: {
          'evil-transitive': { severity: 'critical', range: '<2', fixAvailable: '2', via: [{ title: 'RCE', severity: 'critical', cve: 'CVE-2026-0001' }] },
        },
      });
      const tool = new SecurityScanTool({
        gitRunner: async () => ({ stdout: '', stderr: '', code: 0 }),
        auditRunner: async () => ({ stdout: auditJson, code: 0 }),
      });
      const res = await tool.execute({ scope: 'worktree', targets: ['sbom'] }, makeCtx(dir));
      expect(res.ok).toBe(true);
      // SBOM 声明组件不命中（传递依赖），但必须披露而不是安抚，且总体风险吃到 audit 信号
      expect(res.content).toContain('均未命中声明级组件');
      expect(res.content).not.toContain('无组件命中当前 npm audit 漏洞');
      expect((res.display as Record<string, unknown>)?.overall).toBe('critical');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
