/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M8-3 · SBOM 生成（sbom）
 *
 * 职责：从 `package.json` 的声明依赖产出一份 **CycloneDX 1.5** 风格的 SBOM（纯本地、
 * 零网络、零写盘、可白盒测试），并在提供 dependency-audit 结果时按包名交叉核对，
 * 标出「哪些组件带已知漏洞」，把供应链可见性并入交接门禁。
 *
 * 设计约束（与 dependency-audit / secret-scan 一致）：
 * - 输入是**已读取的字符串**（工具层负责 read package.json），本模块只做纯解析与映射；
 * - 无 package.json / JSON 非法 → status='unavailable'，绝不伪装"无组件/无风险"；
 * - 版本取 package.json 的**声明范围**（^1.2.3 等）：这是"声明级"SBOM，
 *   解析级（锁文件实装版本）留待后续；purl 按规范对 scoped 包前导 `@` 做 %40 编码；
 * - 输出**确定性**（不掺随机 serialNumber、非必需时间戳由调用方注入），便于快照断言。
 */

import type { AuditResult, AuditSeverity } from './dependency-audit.js';

/** SBOM 里的单个组件（一条依赖）。 */
export interface SbomComponent {
  name: string;
  /** package.json 声明的版本范围（如 ^2.0.12），无锁文件即以此为准 */
  version: string;
  /** Package URL：pkg:npm/%40scope/name@range（scoped 前导 @ 编码为 %40） */
  purl: string;
  /** CycloneDX bom-ref（由 name@version 确定性派生，可被 vulnerabilities 交叉引用） */
  bomRef: string;
  /** required=运行时依赖(dependencies)；optional=开发依赖(devDependencies) */
  scope: 'required' | 'optional';
  /** 交叉核对 dependency-audit 后：该组件是否带已知漏洞 */
  vulnerable: boolean;
  /** 命中的漏洞严重级集合（去重、降序） */
  vulnSeverities: AuditSeverity[];
}

export interface SbomResult {
  status: 'ok' | 'unavailable';
  reason?: string;
  rootName?: string;
  rootVersion?: string;
  components: SbomComponent[];
  /** 带漏洞组件数（交叉核对后，仅覆盖**声明级**组件） */
  vulnerableCount: number;
  /** review-fix#6 · 是否拿到成功的 audit 结果做交叉核对（false=不适用，≠无漏洞） */
  auditChecked: boolean;
  /** audit 报告的漏洞条目总数（含传递依赖，即使未命中任何声明组件；!auditChecked 时为 0） */
  auditVulnTotal: number;
}

const AUDIT_SEVERITY_ORDER: readonly AuditSeverity[] = ['critical', 'high', 'moderate', 'low'];

function severityRankAsc(s: AuditSeverity): number {
  return AUDIT_SEVERITY_ORDER.indexOf(s);
}

/** Package URL 组装：scoped 包前导 @ 编码为 %40（purl 规范）。 */
export function npmPurl(name: string, version: string): string {
  const encoded = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encoded}@${version}`;
}

/** bom-ref 确定性派生（name@version，重名依赖以范围区分即可）。 */
function bomRefFor(name: string, version: string): string {
  return `pkg:npm/${name}@${version}`;
}

interface RawPkg {
  name?: unknown;
  version?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
}

function toDependencyList(raw: unknown, scope: 'required' | 'optional'): SbomComponent[] {
  if (!raw || typeof raw !== 'object') return [];
  const out: SbomComponent[] = [];
  for (const [name, version] of Object.entries(raw as Record<string, unknown>)) {
    const v = String(version ?? '');
    out.push({
      name,
      version: v,
      purl: npmPurl(name, v),
      bomRef: bomRefFor(name, v),
      scope,
      vulnerable: false,
      vulnSeverities: [],
    });
  }
  return out;
}

/**
 * 解析 package.json 文本 + 可选审计结果 → SbomResult。
 * 纯函数：非法 JSON / 非对象 → unavailable，绝不抛。
 */
export function buildSbom(opts: { packageJsonRaw: string; audit?: AuditResult }): SbomResult {
  const empty: SbomResult = {
    status: 'unavailable',
    components: [],
    vulnerableCount: 0,
    auditChecked: false,
    auditVulnTotal: 0,
  };
  if (!opts.packageJsonRaw || !opts.packageJsonRaw.trim()) {
    return { ...empty, reason: '未找到 package.json（或为空）' };
  }
  let pkg: RawPkg;
  try {
    pkg = JSON.parse(opts.packageJsonRaw) as RawPkg;
  } catch {
    return { ...empty, reason: 'package.json 不是合法 JSON' };
  }
  if (!pkg || typeof pkg !== 'object') {
    return { ...empty, reason: 'package.json 结构非法' };
  }

  const runtime = toDependencyList(pkg.dependencies, 'required');
  const dev = toDependencyList(pkg.devDependencies, 'optional');
  // review-fix#7 · 按**包名**去重（不是 bomRef）：同名同时出现在 deps 与 devDeps（哪怕版本范围不同）
  // 时以运行时(required)为准，避免两条同名组件把 vulnerableCount/required/optional 统计虚高。
  const seen = new Map<string, SbomComponent>();
  for (const c of [...runtime, ...dev]) {
    const existing = seen.get(c.name);
    if (!existing || (existing.scope === 'optional' && c.scope === 'required')) seen.set(c.name, c);
  }
  const components = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));

  // ── 交叉核对审计结果：按包名把漏洞严重级映射进组件 ──
  let vulnerableCount = 0;
  const auditOk = !!opts.audit && opts.audit.status === 'ok';
  const auditVulnTotal = auditOk ? opts.audit!.vulnerabilities.length : 0;
  if (auditOk) {
    const byName = new Map<string, Set<AuditSeverity>>();
    for (const vuln of opts.audit!.vulnerabilities) {
      const set = byName.get(vuln.name) ?? new Set<AuditSeverity>();
      set.add(vuln.severity);
      byName.set(vuln.name, set);
    }
    for (const c of components) {
      const hit = byName.get(c.name);
      if (hit && hit.size > 0) {
        c.vulnerable = true;
        c.vulnSeverities = [...hit].sort((a, b) => severityRankAsc(a) - severityRankAsc(b));
        vulnerableCount++;
      }
    }
  }

  return {
    status: 'ok',
    rootName: typeof pkg.name === 'string' ? pkg.name : undefined,
    rootVersion: typeof pkg.version === 'string' ? pkg.version : undefined,
    components,
    vulnerableCount,
    auditChecked: auditOk,
    auditVulnTotal,
  };
}

/**
 * 序列化为 CycloneDX 1.5 对象（确定性）。timestamp 由调用方注入以保测试快照稳定。
 * 附带 vulnerabilities 映射（ref → 命中包名），让消费方能直接关联组件与告警。
 */
export function toSbomCyclonedx(
  result: SbomResult,
  meta?: { timestamp?: string },
): Record<string, unknown> {
  const now = meta?.timestamp ?? new Date().toISOString();
  const rootPurl = result.rootName ? npmPurl(result.rootName, result.rootVersion ?? '0.0.0') : undefined;
  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      timestamp: now,
      tools: [{ vendor: 'DevSeeker', name: 'security_scan', version: '1.0' }],
      component: rootPurl && result.rootName
        ? {
            type: 'application',
            'bom-ref': rootPurl,
            name: result.rootName,
            version: result.rootVersion ?? '',
            purl: rootPurl,
          }
        : undefined,
    },
    components: result.components.map((c) => ({
      type: 'library',
      'bom-ref': c.bomRef,
      name: c.name,
      version: c.version,
      purl: c.purl,
      scope: c.scope,
    })),
  };
  // CycloneDX vulnerabilities：仅列出命中审计的组件（source=dependency-audit）
  const vulns = result.components
    .filter((c) => c.vulnerable)
    .map((c) => ({
      ref: c.bomRef,
      source: { name: 'npm audit' },
      ratings: c.vulnSeverities.map((s) => ({ severity: s })),
    }));
  if (vulns.length > 0) (bom as Record<string, unknown>).vulnerabilities = vulns;
  return bom as unknown as Record<string, unknown>;
}

/** SBOM → markdown 摘要（工具输出用；不打印整段 JSON，只给可读汇总）。 */
export function formatSbom(result: SbomResult): string {
  if (result.status === 'unavailable') {
    return `SBOM: unavailable（${result.reason}）。不等同于"无依赖"。`;
  }
  const required = result.components.filter((c) => c.scope === 'required').length;
  const optional = result.components.length - required;
  const head =
    `SBOM（CycloneDX 1.5）：${result.components.length} 组件` +
    `（运行时 ${required} / 开发 ${optional}）` +
    (result.rootName ? `，根包 ${result.rootName}@${result.rootVersion ?? '?'}` : '') +
    `；带已知漏洞组件 ${result.vulnerableCount} 个。`;
  if (result.components.length === 0) return `${head}\n\n（无声明依赖）`;
  const vulnerable = result.components.filter((c) => c.vulnerable);
  const lines = [
    '| name | version | scope | purl | known vulns |',
    '| --- | --- | --- | --- | --- |',
    ...result.components.map(
      (c) =>
        `| ${c.name} | ${c.version} | ${c.scope} | ${c.purl} | ${
          c.vulnerable ? c.vulnSeverities.join('/') : '-'
        } |`,
    ),
  ];
  // review-fix#6 · 三态披露，绝不把「未核对/仅传递依赖漏洞」说成安抚性的"干净"：
  let vulnNote: string;
  if (!result.auditChecked) {
    vulnNote = '\n\n> npm audit 结果不可用：本 SBOM **未做**漏洞交叉核对（不适用 ≠ 无漏洞）。';
  } else if (vulnerable.length > 0) {
    vulnNote = `\n\n> ⚠️ ${vulnerable.length} 个组件在 npm audit 中有已知漏洞：${vulnerable
      .map((c) => `${c.name}(${c.vulnSeverities.join(',')})`)
      .join(', ')}。建议在交接前升级或说明豁免。`;
  } else if (result.auditVulnTotal > 0) {
    vulnNote =
      `\n\n> ⚠️ npm audit 共报告 ${result.auditVulnTotal} 条漏洞，但均未命中声明级组件` +
      '（多为传递依赖）：这不是"无漏洞"，请结合依赖漏洞段/lockfile 核对。';
  } else {
    vulnNote = '\n\n> 交叉核对结果：npm audit 未报告任何漏洞。';
  }
  return `${head}\n\n${lines.join('\n')}${vulnNote}`;
}
