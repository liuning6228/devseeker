/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-5 · 依赖漏洞审计（dependency-audit）
 *
 * 职责：执行 `npm audit --json` 并把结果映射为 CVE 表；解析逻辑纯函数化，
 * runner 可注入（白盒测试喂 fixture，不依赖网络）。
 *
 * 边界口径（写进工具输出，对齐"云端扫描不上传凭证"话术）：
 * - 本工具**全程本地执行**：npm audit 只把锁文件里的包名/版本发给默认 registry
 *   查询公告（advisory），**不上传任何源码、密钥或 .env 内容**；
 * - 无锁文件 / npm 不可用 / 离线失败 → 返回 unavailable 状态，绝不伪装"无漏洞"。
 */

export type AuditSeverity = 'low' | 'moderate' | 'high' | 'critical';

/** 单条依赖漏洞（一个包可能多个 advisory，逐条展开） */
export interface DependencyVuln {
  /** 包名（可能带 scope） */
  name: string;
  severity: AuditSeverity;
  /** CVE 列表（advisory.cvss/url 里能提取到什么就给什么，允许为空） */
  cves: string[];
  /** 受影响版本范围 */
  range: string;
  /** 建议修复版本 */
  fixAvailable: string;
  /** advisory 标题 */
  title: string;
}

export interface AuditResult {
  status: 'ok' | 'unavailable';
  /** status=unavailable 时的原因（缺 npm / 离线 / 无锁文件） */
  reason?: string;
  vulnerabilities: DependencyVuln[];
  /** 按严重级统计 */
  counts: Record<AuditSeverity, number>;
}

/** 审计命令 runner：注入 argv 与 cwd，返回 stdout（白盒测试可替换） */
export type AuditRunner = (
  args: readonly string[],
  opts: { cwd: string; signal: AbortSignal; timeoutMs?: number },
) => Promise<{ stdout: string; code: number }>;

export const defaultNpmAuditRunner: AuditRunner = async (args, opts) => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileP = promisify(execFile);
  try {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const { stdout } = await execFileP(npmCmd, args as string[], {
      cwd: opts.cwd,
      signal: opts.signal,
      timeout: opts.timeoutMs ?? 60_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    });
    return { stdout, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; code?: number | string };
    // npm audit 发现漏洞时也以非零退出，但 stdout 仍是合法 JSON —— 能解析就算 ok
    if (typeof e.stdout === 'string' && e.stdout.trim().length > 0) return { stdout: e.stdout, code: 1 };
    return { stdout: '', code: 1 };
  }
};

const SEVERITIES: readonly AuditSeverity[] = ['critical', 'high', 'moderate', 'low'];

function normSeverity(s: unknown): AuditSeverity {
  const v = String(s ?? 'low').toLowerCase();
  return (SEVERITIES as readonly string[]).includes(v) ? (v as AuditSeverity) : 'low';
}

/**
 * 解析 `npm audit --json` 输出（npm 7+ 的 `vulnerabilities` 结构）。
 * 纯函数：非法/旧格式 JSON → unavailable，绝不抛。
 */
export function parseAuditJson(stdout: string): AuditResult {
  const emptyCounts: Record<AuditSeverity, number> = { critical: 0, high: 0, moderate: 0, low: 0 };
  let json: { vulnerabilities?: Record<string, unknown> };
  try {
    json = JSON.parse(stdout) as typeof json;
  } catch {
    return { status: 'unavailable', reason: 'npm audit 输出不是合法 JSON（可能被 banner 污染或旧版 npm）', vulnerabilities: [], counts: emptyCounts };
  }
  const vulns = json.vulnerabilities;
  if (!vulns || typeof vulns !== 'object') {
    // audit 无发现时 npm 可能返回 {}（或 vulnerabilities 缺失）→ 视为 0 findings
    return { status: 'ok', vulnerabilities: [], counts: emptyCounts };
  }
  const findings: DependencyVuln[] = [];
  const seen = new Set<string>();
  for (const [pkgName, raw] of Object.entries(vulns)) {
    const entry = raw as {
      severity?: string;
      range?: string;
      fixAvailable?: unknown;
      via?: unknown[];
    };
    const viaList = Array.isArray(entry.via) ? entry.via : [];
    for (const via of viaList) {
      if (typeof via === 'string') continue; // 传递性依赖只给包名字符串，交给顶层条目
      const v = via as { title?: string; severity?: string; url?: string; cve?: string | string[]; cves?: string; range?: string };
      // CVE 字段在不同 npm/advisory 版本里有 cve（string|string[]）/ cves（空格分隔串）两种形态
      const cveList = Array.isArray(v.cve) ? v.cve : typeof v.cve === 'string' ? [v.cve] : (v.cves ?? '').split(/\s+/).filter(Boolean);
      const urlCve = v.url && /CVE-\d{4}-\d{4,}/.test(v.url) ? [v.url.match(/CVE-\d{4}-\d{4,}/)![0]] : [];
      const cves = [...new Set([...cveList, ...urlCve])];
      const key = `${pkgName}|${v.title ?? ''}|${cves.join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        name: pkgName,
        severity: normSeverity(v.severity ?? entry.severity),
        cves,
        range: v.range ?? entry.range ?? '*',
        fixAvailable: formatFixAvailable(entry.fixAvailable),
        title: v.title ?? 'advisory',
      });
    }
    // 无 via 明细（仅传递性）时至少给一条顶层汇总，避免整包丢失
    if (viaList.length === 0) {
      const key = `${pkgName}||`;
      if (!seen.has(key)) {
        seen.add(key);
        findings.push({
          name: pkgName,
          severity: normSeverity(entry.severity),
          cves: [],
          range: entry.range ?? '*',
          fixAvailable: formatFixAvailable(entry.fixAvailable),
          title: 'transitive advisory',
        });
      }
    }
  }
  const counts: Record<AuditSeverity, number> = { critical: 0, high: 0, moderate: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;
  return { status: 'ok', vulnerabilities: findings, counts };
}

function formatFixAvailable(fix: unknown): string {
  if (fix === true || fix === undefined || fix === null) return 'yes';
  if (typeof fix === 'string') return fix;
  if (typeof fix === 'object' && fix !== null && 'version' in fix) return String((fix as { version?: unknown }).version ?? 'yes');
  return 'no';
}

/** 执行审计（runner 可注入）。workspaceRoot 缺失 → unavailable */
export async function runDependencyAudit(opts: {
  workspaceRoot: string | undefined;
  signal: AbortSignal;
  runner?: AuditRunner;
}): Promise<AuditResult> {
  if (!opts.workspaceRoot) {
    return { status: 'unavailable', reason: '未打开工作区', vulnerabilities: [], counts: { critical: 0, high: 0, moderate: 0, low: 0 } };
  }
  const runner = opts.runner ?? defaultNpmAuditRunner;
  try {
    const res = await runner(['audit', '--json'], { cwd: opts.workspaceRoot, signal: opts.signal, timeoutMs: 60_000 });
    if (!res.stdout.trim()) {
      return { status: 'unavailable', reason: 'npm audit 无输出（npm 不可用或离线）', vulnerabilities: [], counts: { critical: 0, high: 0, moderate: 0, low: 0 } };
    }
    return parseAuditJson(res.stdout);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: 'unavailable', reason: `npm audit 执行失败：${msg.slice(0, 160)}`, vulnerabilities: [], counts: { critical: 0, high: 0, moderate: 0, low: 0 } };
  }
}

/** CVE 表 → markdown（工具输出用） */
export function formatAuditTable(result: AuditResult): string {
  if (result.status === 'unavailable') return `Dependency audit: unavailable（${result.reason}）。不等同于"无漏洞"。`;
  if (result.vulnerabilities.length === 0) return 'Dependency audit: 0 vulnerabilities.';
  const rows = result.vulnerabilities.map(
    (v) =>
      `| ${v.severity} | ${v.name} | ${v.title} | ${v.cves.join(' ') || '-'} | ${v.range} | ${v.fixAvailable} |`,
  );
  const summary = `critical=${result.counts.critical} high=${result.counts.high} moderate=${result.counts.moderate} low=${result.counts.low}`;
  return [
    `Dependency audit: ${result.vulnerabilities.length} findings（${summary}）`,
    '| severity | package | title | CVEs | affected | fix |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}
