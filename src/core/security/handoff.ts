/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-5 · 交接门（handoff gate）命令识别
 *
 * 职责：判定一条 bash 命令是否属于「把代码交出去」的交接动作 ——
 * git push / vsce 打包发布 / npm·pnpm·yarn publish / 部署类。
 * approvalGate 命中时在审批卡片内先做本地密钥扫描并展示 findings。
 *
 * 纯字符串判定，可白盒测试；宁可多识别（多扫一次）也不要漏掉 push。
 */

export interface HandoffMatch {
  /** 命中的交接类型（用于审批卡提示语） */
  kind: 'git-push' | 'vsce-publish' | 'package-publish' | 'deploy';
  /** 触发命中的片段 */
  matched: string;
}

/** 交接命令模式（对整条命令串做正则，多命令 `;`/`&&` 串联也能命中） */
const HANDOFF_PATTERNS: readonly { kind: HandoffMatch['kind']; regex: RegExp }[] = [
  { kind: 'git-push', regex: /\bgit\b[^;&|]*?\bpush(?=\s|$)/ },
  { kind: 'vsce-publish', regex: /\b(?:npx\s+)?vsce\s+(?:package|publish)\b/ },
  { kind: 'vsce-publish', regex: /\bovsx\s+publish\b/ },
  { kind: 'package-publish', regex: /\b(?:npm|pnpm|yarn|bun)\s+publish\b/ },
  { kind: 'deploy', regex: /\b(?:vercel|netlify|wrangler|heroku|fly)\s+deploy\b/ },
  { kind: 'deploy', regex: /\bdocker\s+push\b/ },
];

/** 判定命令是否为交接动作；非交接命令返回 undefined */
export function matchHandoffCommand(command: string | undefined): HandoffMatch | undefined {
  if (!command) return undefined;
  const lower = command.toLowerCase();
  for (const p of HANDOFF_PATTERNS) {
    const m = p.regex.exec(lower);
    if (m) return { kind: p.kind, matched: m[0] };
  }
  return undefined;
}
