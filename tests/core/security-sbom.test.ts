/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M8-3 · SBOM 生成白盒测试（security-sbom）
 *
 * 覆盖：purl 组装（scoped %40 编码）+ package.json 解析（deps/devDeps/去重）+
 * 审计交叉核对（vulnerable 标记与计数）+ 非法输入 unavailable +
 * CycloneDX 结构 + markdown 摘要。纯逻辑，不触网、不读盘。
 */

import { describe, it, expect } from 'vitest';
import {
  npmPurl,
  buildSbom,
  toSbomCyclonedx,
  formatSbom,
  type SbomResult,
} from '../../src/core/security/sbom';
import type { AuditResult } from '../../src/core/security/dependency-audit';

// ─────────── purl ───────────

describe('sbom · npmPurl', () => {
  it('普通包', () => {
    expect(npmPurl('lodash', '^4.17.21')).toBe('pkg:npm/lodash@^4.17.21');
  });
  it('scoped 包前导 @ 编码为 %40', () => {
    expect(npmPurl('@huggingface/transformers', '^4.2.0')).toBe('pkg:npm/%40huggingface/transformers@^4.2.0');
  });
});

// ─────────── buildSbom 解析 ───────────

const PKG = JSON.stringify({
  name: 'demo-app',
  version: '2.3.4',
  dependencies: { lodash: '^4.17.20', '@acme/utils': '^1.0.0' },
  devDependencies: { vitest: '^2.0.0' },
});

describe('sbom · buildSbom 解析', () => {
  it('组件排序 + scope 标注 + 根包', () => {
    const r = buildSbom({ packageJsonRaw: PKG });
    expect(r.status).toBe('ok');
    expect(r.rootName).toBe('demo-app');
    expect(r.rootVersion).toBe('2.3.4');
    expect(r.components.map((c) => c.name)).toEqual(['@acme/utils', 'lodash', 'vitest']);
    expect(r.components.find((c) => c.name === 'vitest')?.scope).toBe('optional');
    expect(r.components.find((c) => c.name === 'lodash')?.scope).toBe('required');
    expect(r.components.find((c) => c.name === '@acme/utils')?.purl).toBe('pkg:npm/%40acme/utils@^1.0.0');
  });

  it('deps 与 devDeps 同名去重，保留 required', () => {
    const dup = JSON.stringify({
      name: 'x',
      version: '1.0.0',
      dependencies: { foo: '^1.0.0' },
      devDependencies: { foo: '^1.0.0' },
    });
    const r = buildSbom({ packageJsonRaw: dup });
    const foos = r.components.filter((c) => c.name === 'foo');
    expect(foos).toHaveLength(1);
    expect(foos[0].scope).toBe('required');
  });

  it('review-fix#7：同名但版本范围不同也按包名去重（旧实现按 bomRef 会留两条）', () => {
    const dup = JSON.stringify({
      name: 'x',
      version: '1.0.0',
      dependencies: { foo: '^1.0.0' },
      devDependencies: { foo: '^2.0.0' },
    });
    const r = buildSbom({ packageJsonRaw: dup, audit: makeAudit([{ name: 'foo', severity: 'high' }]) });
    expect(r.components.filter((c) => c.name === 'foo')).toHaveLength(1);
    expect(r.components.find((c) => c.name === 'foo')?.version).toBe('^1.0.0');
    // 同名两条会把 vulnerableCount 虚高为 2；按名去重后只计 1
    expect(r.vulnerableCount).toBe(1);
  });

  it('空依赖 → 0 组件仍 ok', () => {
    const r = buildSbom({ packageJsonRaw: JSON.stringify({ name: 'x', version: '1.0.0' }) });
    expect(r.status).toBe('ok');
    expect(r.components).toHaveLength(0);
  });

  it('非法 JSON / 空 → unavailable', () => {
    expect(buildSbom({ packageJsonRaw: '{ not json' }).status).toBe('unavailable');
    expect(buildSbom({ packageJsonRaw: '' }).status).toBe('unavailable');
  });
});

// ─────────── 审计交叉核对 ───────────

function makeAudit(vulns: Array<{ name: string; severity: AuditResult['vulnerabilities'][number]['severity'] }>): AuditResult {
  return {
    status: 'ok',
    vulnerabilities: vulns.map((v) => ({
      name: v.name,
      severity: v.severity,
      cves: ['CVE-2024-0001'],
      range: '<9.9.9',
      fixAvailable: '9.9.9',
      title: 'test advisory',
    })),
    counts: { critical: 0, high: 0, moderate: 0, low: 0 },
  };
}

describe('sbom · 审计交叉核对', () => {
  it('命中的组件被标记 vulnerable 并计数', () => {
    const r = buildSbom({ packageJsonRaw: PKG, audit: makeAudit([{ name: 'lodash', severity: 'high' }]) });
    const lodash = r.components.find((c) => c.name === 'lodash');
    expect(lodash?.vulnerable).toBe(true);
    expect(lodash?.vulnSeverities).toEqual(['high']);
    expect(r.vulnerableCount).toBe(1);
    // 未命中组件保持干净
    expect(r.components.find((c) => c.name === 'vitest')?.vulnerable).toBe(false);
  });

  it('多严重级去重并按 critical→low 降序', () => {
    const r = buildSbom({
      packageJsonRaw: PKG,
      audit: makeAudit([
        { name: 'lodash', severity: 'moderate' },
        { name: 'lodash', severity: 'critical' },
      ]),
    });
    const lodash = r.components.find((c) => c.name === 'lodash');
    expect(lodash?.vulnSeverities).toEqual(['critical', 'moderate']);
  });

  it('无 audit 入参 → 全部 vulnerable=false', () => {
    const r = buildSbom({ packageJsonRaw: PKG });
    expect(r.vulnerableCount).toBe(0);
    expect(r.components.every((c) => !c.vulnerable)).toBe(true);
  });

  it('review-fix#6：auditChecked/auditVulnTotal 如实反映核对状态', () => {
    const noAudit = buildSbom({ packageJsonRaw: PKG });
    expect(noAudit.auditChecked).toBe(false);
    expect(noAudit.auditVulnTotal).toBe(0);
    const clean = buildSbom({ packageJsonRaw: PKG, audit: makeAudit([]) });
    expect(clean.auditChecked).toBe(true);
    expect(clean.auditVulnTotal).toBe(0);
    // 传递依赖漏洞：audit 有货但声明级组件全部不命中 → vulnerableCount=0 而 auditVulnTotal>0
    const transitive = buildSbom({ packageJsonRaw: PKG, audit: makeAudit([{ name: 'evil-pkg', severity: 'critical' }]) });
    expect(transitive.auditChecked).toBe(true);
    expect(transitive.vulnerableCount).toBe(0);
    expect(transitive.auditVulnTotal).toBe(1);
  });
});

// ─────────── CycloneDX 序列化 ───────────

describe('sbom · toSbomCyclonedx', () => {
  it('结构字段齐备（确定性时间戳）', () => {
    const r = buildSbom({ packageJsonRaw: PKG });
    const doc = toSbomCyclonedx(r, { timestamp: '2026-01-01T00:00:00.000Z' }) as any;
    expect(doc.bomFormat).toBe('CycloneDX');
    expect(doc.specVersion).toBe('1.5');
    expect(doc.version).toBe(1);
    expect(doc.metadata.timestamp).toBe('2026-01-01T00:00:00.000Z');
    expect(doc.metadata.component.name).toBe('demo-app');
    expect(doc.components).toHaveLength(3);
    expect(doc.components[0]).toHaveProperty('purl');
    // 无漏洞时不带 vulnerabilities 段
    expect(doc.vulnerabilities).toBeUndefined();
  });

  it('命中审计时附带 vulnerabilities 映射', () => {
    const r = buildSbom({ packageJsonRaw: PKG, audit: makeAudit([{ name: 'lodash', severity: 'high' }]) });
    const doc = toSbomCyclonedx(r, { timestamp: '2026-01-01T00:00:00.000Z' }) as any;
    expect(Array.isArray(doc.vulnerabilities)).toBe(true);
    expect(doc.vulnerabilities[0].ref).toContain('lodash');
  });
});

// ─────────── markdown 摘要 ───────────

describe('sbom · formatSbom', () => {
  it('含组件计数与根包', () => {
    const s = formatSbom(buildSbom({ packageJsonRaw: PKG }));
    expect(s).toContain('CycloneDX 1.5');
    expect(s).toContain('3 组件');
    expect(s).toContain('demo-app@2.3.4');
  });

  it('有漏洞时给出警告行', () => {
    const r: SbomResult = buildSbom({ packageJsonRaw: PKG, audit: makeAudit([{ name: 'lodash', severity: 'high' }]) });
    const s = formatSbom(r);
    expect(s).toContain('带已知漏洞组件 1 个');
    expect(s).toContain('npm audit 中有已知漏洞');
  });

  it('unavailable 明确不当作无依赖', () => {
    const s = formatSbom(buildSbom({ packageJsonRaw: 'garbage{' }));
    expect(s).toContain('unavailable');
    expect(s).toContain('不等同于');
  });

  it('review-fix#6 三态披露：未核对 / 仅传递依赖漏洞 / 真无漏洞，三种文案互不混用', () => {
    // ① audit 不可用 → 绝不写成"无漏洞"
    const unchecked = formatSbom(buildSbom({ packageJsonRaw: PKG }));
    expect(unchecked).toContain('npm audit 结果不可用');
    expect(unchecked).not.toContain('未报告任何漏洞');
    // ② audit 有漏洞但全部是传递依赖 → 不得输出安抚性"无组件命中"
    const transitive = formatSbom(
      buildSbom({ packageJsonRaw: PKG, audit: makeAudit([{ name: 'evil-pkg', severity: 'critical' }]) }),
    );
    expect(transitive).toContain('均未命中声明级组件');
    expect(transitive).toContain('这不是"无漏洞"');
    // ③ audit 干净 → 才可以说未报告任何漏洞
    const clean = formatSbom(buildSbom({ packageJsonRaw: PKG, audit: makeAudit([]) }));
    expect(clean).toContain('npm audit 未报告任何漏洞');
  });
});
