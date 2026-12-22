/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `security_discipline`（M7-5 新增）
 *
 * 归入 L0 稳定区（与 evidence-rules 同级的收尾纪律）。约束：
 * 涉及 commit / push / publish / 打包发布 / 部署的交接动作前，
 * 必须先跑 `security_scan`（本地只读），findings 如实呈报。
 *
 * 背景：0.9.9 之前发布链路没有任何安全前置 —— 密钥进 diff、
 * 依赖 CVE 都是事后才在人 review 时发现（C6）。
 */

export const SECURITY_DISCIPLINE_MODULE = [
  '# Security Discipline',
  '',
  '- Before any handoff (commit → push → publish → vsce package → deploy), run `security_scan` (scope="staged" for commit-time, scope="worktree" for release) and report its findings table verbatim to the user — never replace it with a bare "pass/fail" or your own guess.',
  '- Findings are DATA to relay, not to hide: an empty result must be phrased as "本次扫描 0 findings", and an unavailable scanner (no npm, offline, non-repo) must be phrased as "unavailable ≠ clean".',
  '- Credential files (`.env*`, key material, certificates) are excluded from any upload by default; scanning is local-only. Do not read or echo secret values into messages, diffs, or logs — cite `path#Lx` with a masked excerpt only.',
  '- If a secret is already committed or pushed, treat it as leaked: stop the handoff, tell the user to revoke/rotate it, and suggest history remediation before proceeding.',
].join('\n');
