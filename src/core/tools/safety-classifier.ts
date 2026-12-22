/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Command Safety Classifier（DESIGN §M9.6.1 + §M9.5）
 *
 * 将命令字符串归为三级：
 * - `blacklisted` —— 硬拒绝（rm -rf、mkfs、sudo、curl|bash 等）
 * - `risky`       —— 需批准（git reset / git push --force / docker push / chmod / npm publish）
 * - `safe`        —— 默认 auto（ls / cat / git status / npm test / ...）
 *
 * 用途（单一事实源，全链路共用）：
 * - `bash` 工具执行前调 `classifyCommand(cmd)` → blacklisted 立即拒绝
 * - `registry` / `approval-policy` 据此决定 deny / confirm / auto
 * - `TerminalPool.classify(cmd)` / `vscode-terminal` 委托此函数
 *
 * M8-2 · 去绕过：此前**只**对整条命令串跑正则邻接匹配，存在系统性漏判：
 *   - 长选项 `rm --recursive --force`（旧规则只认短选项 `-rf` 邻接）
 *   - 标志与命令名不相邻 `rm --no-preserve-root -rf x`
 *   - 包装前缀 `command/env/nohup/time rm -rf`
 *   - 组合命令把危险段藏在长串中、或用换行/子 shell 弱化邻接
 *   - `find ... -delete` 这类不叫 rm 的批量删除
 * 现改为 **整串规则（保留，兼容历史 + 跨段模式如 curl|bash）与「分段 + token/标志
 * 归一化」双层取最坏**。token 层只**新增**判定、绝不削弱既有结论（先跑整串黑名单），
 * 因此旧正/负例全部保持；同时关闭上述绕过。另导出只读命令白名单供消费者与测试引用。
 */

export type CommandSafety = 'safe' | 'risky' | 'blacklisted';

interface Rule {
  pattern: RegExp;
  reason: string;
}

/** 硬拒绝：即使用户批准也不允许执行 */
export const BLACKLIST_RULES: readonly Rule[] = [
  // 递归删除
  { pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f?|-[a-zA-Z]*f[a-zA-Z]*r)/i, reason: 'rm -r/-rf' },
  { pattern: /\brimraf\b/i, reason: 'rimraf' },
  { pattern: /\brmdir\s+\/s/i, reason: 'rmdir /s' },
  { pattern: /\bremove-item\b[^|;&]*\s-(recurse|force)/i, reason: 'Remove-Item -Recurse/-Force' },
  { pattern: /\bdel\s+\/s\b/i, reason: 'del /s' },
  // 磁盘破坏
  { pattern: /\b(mkfs|format)\b/i, reason: 'mkfs/format' },
  { pattern: /\bdd\s+if=/i, reason: 'dd' },
  // 系统控制
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: 'shutdown/reboot' },
  // 提权
  { pattern: /\bsudo\b/i, reason: 'sudo' },
  // 下载后管道执行
  {
    pattern:
      /\b(curl|wget|iwr|invoke-webrequest)\b[^|;&]*\|[^|;&]*\b(bash|sh|pwsh|powershell|cmd)\b/i,
    reason: 'curl|bash 远程脚本',
  },
  // 写磁盘根（要求真实重定向上下文：字符串首/空白/;|&( 之后，可选数字 FD 前缀）。
  // 误报修复（2026-09-29 实证）：旧规则 \b(>|>>)\s*\/(\*|\s) 把文档正文里的
  // 普通 '>' 字符（如目录树占位符 "<service>/"、"tail>/ marker"）当作重定向操作符，
  // 导致写 ADR 文档的 heredoc 命令被硬拒；新规则要求 '>' 前必须是命令边界。
  { pattern: /(^|[\s;|&(])\d?(>>?)\s*\/(\*|\s|[;|&)]|$)/, reason: '写磁盘根' },
];

/** 需批准：高风险但存在合法场景（批准后可执行） */
export const RISKY_RULES: readonly Rule[] = [
  // Git 写远端 / 历史重写
  { pattern: /\bgit\s+push\b[^|;&]*--force\b/i, reason: 'git push --force' },
  { pattern: /\bgit\s+push\b[^|;&]*\s-f(\s|$)/i, reason: 'git push -f' },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: 'git reset --hard' },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/i, reason: 'git clean -f' },
  { pattern: /\bgit\s+filter-branch\b/i, reason: 'git filter-branch' },
  // 发布
  { pattern: /\bnpm\s+publish\b/i, reason: 'npm publish' },
  { pattern: /\bpnpm\s+publish\b/i, reason: 'pnpm publish' },
  { pattern: /\byarn\s+publish\b/i, reason: 'yarn publish' },
  { pattern: /\bdocker\s+push\b/i, reason: 'docker push' },
  // 权限 / 系统写
  { pattern: /\bchmod\s+-R\b/i, reason: 'chmod -R' },
  { pattern: /\bchown\s+-R\b/i, reason: 'chown -R' },
  // 远端数据库
  { pattern: /\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i, reason: 'DROP TABLE/DATABASE' },
  { pattern: /\bTRUNCATE\s+TABLE\b/i, reason: 'TRUNCATE TABLE' },
];

// ─────────── M8-2 · 只读命令白名单（双层设计的第一层） ───────────

/**
 * 常见只读/无副作用命令动词。分类器只会因命中危险动词而**升级**，
 * 白名单本身不产生拒绝，仅用于：① 语义文档；② 消费者（如设置页/审计）判断
 * 「纯只读命令」可安全放行；③ 回归测试锚点。
 */
export const READ_ONLY_COMMANDS: readonly string[] = [
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'less', 'more', 'wc', 'pwd', 'cd',
  'echo', 'printf', 'which', 'where', 'whereis', 'whoami', 'id', 'env', 'printenv',
  'date', 'uptime', 'uname', 'ps', 'top', 'df', 'du', 'free', 'stat', 'file',
  'find', 'grep', 'rg', 'ag', 'sort', 'uniq', 'diff', 'comm', 'cut', 'tr', 'awk',
  'sed', // 无 -i（原地改写）时只读
  'tree', 'realpath', 'basename', 'dirname',
  'git status', 'git log', 'git diff', 'git show', 'git blame', 'git branch',
  'node -v', 'npm ls', 'npm test', 'npx',
];

/**
 * review-fix#3 · 只读动词的「改写标志否决集」：这些动词带对应标志时**不再只读**，
 * 不能凭白名单前缀放行（如 `sed -i` 原地改写 / `find -exec` 执行任意命令 /
 * `git branch -D` 删分支）。方向保守：误否决只是「不算只读」，不会硬拒。
 * 已知启发式盲区：awk/sed 程序体内的重定向不解析（消费方须仍走审批兜底）。
 */
const READ_ONLY_FLAG_VETO: Readonly<Record<string, ReadonlySet<string>>> = {
  sed: new Set(['i', 'in-place']),
  find: new Set(['delete', 'exec', 'execdir', 'ok', 'okdir']),
  git: new Set(['d', 'm', 'delete', 'force']), // branch/tag 删除与重命名（-D/-M 归一化为小写）
};

/**
 * 判断一条命令是否「看起来纯粹只读」：每个分段动词都在白名单内且无任何危险信号。
 * 供消费者（如「只读命令自动执行」设置、审计标注）使用；classifyCommand 不依赖它做拒绝。
 */
export function looksReadOnly(cmd: string): boolean {
  if (!cmd || typeof cmd !== 'string') return false;
  if (classifyCommand(cmd) !== 'safe') return false;
  const segs = splitSegments(cmd);
  if (segs.length === 0) return false;
  return segs.every((s) => {
    const norm = s.toLowerCase().trim();
    // 双词命令匹配（如 "git status" / "npm test"）
    const twoWord = READ_ONLY_COMMANDS.some((r) => r.includes(' ') && (norm === r || norm.startsWith(r + ' ')));
    if (!twoWord) {
      // 单词命令匹配
      const verb = resolveVerb(s);
      if (!verb || !READ_ONLY_COMMANDS.includes(verb)) return false;
    }
    // review-fix#3 · 只读动词 + 改写标志（-i / -exec / -D …）→ 不再只读
    const verb = resolveVerb(s);
    const veto = verb ? READ_ONLY_FLAG_VETO[verb] : undefined;
    if (veto) {
      for (const f of collectFlags(s)) {
        if (veto.has(f)) return false;
      }
    }
    return true;
  });
}

// ─────────── M8-2 · 分段 + token/标志归一化（第二层：破坏性判定） ───────────

/** 常见「前缀包装器」：出现在命令名之前，用于规避邻接匹配；解析时跳过。 */
const WRAPPER_PREFIXES = new Set([
  'command', 'env', 'nohup', 'time', 'nice', 'exec', 'stdbuf', 'noglob', 'doas',
]);

/** 递归/强制删除语义的动词（POSIX + Windows/PowerShell 及别名）。 */
const RM_VERBS = new Set([
  'rm', 'remove-item', 'remove', 'del', 'erase', 'rd', 'rmdir', 'ri',
]);

/** 递归改权限/属主动词。 */
const CHOWN_CHMOD_VERBS = new Set(['chmod', 'chown', 'chgrp']);

/** fork bomb 特征（`:(){ :|:& };:` 及其空白变体）。 */
const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{[^{}]*:[^{}]*\|[^{}]*&[^{}]*\}/;

interface TokenHit {
  sev: CommandSafety;
  reason: string;
}

/**
 * 按 shell 控制符分段（引号感知）。`;`/`&&`/`||`/`|`/`&`/换行/括号 均视为边界。
 * 说明：token 层只在各段内找「动词 + 标志」关系；跨段模式（curl|bash、写磁盘根）
 * 仍由整串规则负责，故分段不会漏判这些。
 */
function splitSegments(cmd: string): string[] {
  const segs: string[] = [];
  let cur = '';
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      cur += c;
      if (c === quote && cmd[i - 1] !== '\\') quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      cur += c;
      quote = c;
      continue;
    }
    if (c === ';' || c === '\n' || c === '&' || c === '|' || c === '(' || c === ')') {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      // 消费成对的 && / ||
      if ((c === '&' || c === '|') && cmd[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

/** 引号感知地把一个分段切成 token（去掉外层引号，保留内部空白）。 */
function tokenizeSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let started = false;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote) {
      if (c === quote && seg[i - 1] !== '\\') quote = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      started = true;
      continue;
    }
    if (c === '\\' && seg[i + 1] && /\s/.test(seg[i + 1])) {
      cur += seg[i + 1];
      i++;
      started = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (started) {
        tokens.push(cur);
        cur = '';
        started = false;
      }
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) tokens.push(cur);
  return tokens;
}

/** 去路径 + 小写：`/bin/rm`→rm，`C:\Windows\System32\del.exe`→del.exe（再去扩展名意义有限，保留）。 */
function basenameLower(token: string): string {
  const base = token.replace(/^.*[\\/]/, '');
  return base.toLowerCase();
}

/**
 * 解析分段的命令动词（跳过前导 `VAR=` 赋值、包装器、包装器的前导标志）。
 * 返回 undefined 表示该段无可识别命令词。
 */
function resolveVerb(seg: string): string | undefined {
  const tokens = tokenizeSegment(seg);
  let i = 0;
  let lastWrapper: string | undefined;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++;
      continue; // 前置环境赋值 FOO=bar
    }
    if (t.startsWith('-')) {
      i++;
      continue; // 包装器的前导标志，如 env -i
    }
    if (WRAPPER_PREFIXES.has(basenameLower(t))) {
      lastWrapper = basenameLower(t);
      i++;
      continue;
    }
    return basenameLower(t);
  }
  // review-fix#3 · 全部 token 都是包装器/标志（裸 `env`、`nohup`）：包装器本身就是动词，
  // 否则白名单里的 env 会与 resolveVerb 自相矛盾（永远匹配不上）。
  return lastWrapper;
}

/**
 * review-fix#2 · PowerShell/Windows 风格单连字符长选项名（-Force / -Recurse / -Confirm:$false）。
 * 这些必须作为**整体**入标志集，绝不能逐字母拆分——否则 `-Force` 拆出 `r`
 * 会把 `del -Force report.txt` 这类无递归单文件删除误判为 blacklisted（过度拦截回归）。
 * 短簇（-rf / -n5 / /s）不在表内，仍逐字符展开保持既有拦截面。
 */
const LONG_OPTION_NAMES = new Set([
  'force', 'confirm', 'recurse', 'recursive', 'verbose', 'whatif', 'warningaction',
  'erroraction', 'informationaction', 'encoding', 'literalpath', 'nonewline',
  'outbuffer', 'noninteractive', 'preserve', 'allusers', 'filter', 'include', 'exclude',
]);

/** 收集分段「动词之后」所有参数里的标志集合（长选项名 / 短选项字母 / Windows /X）。 */
function collectFlags(seg: string): Set<string> {
  const tokens = tokenizeSegment(seg);
  // 定位动词（复用 resolveVerb 的推进逻辑）
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t.startsWith('-') || WRAPPER_PREFIXES.has(basenameLower(t))) {
      i++;
      continue;
    }
    break; // i = 动词
  }
  const flags = new Set<string>();
  for (let j = i + 1; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.startsWith('--')) {
      const name = t.slice(2).split(/[=:]/)[0].toLowerCase();
      if (name) flags.add(name);
    } else if (t.startsWith('-') && t.length > 1) {
      const body = t.slice(1).split(/[=:]/)[0];
      if (LONG_OPTION_NAMES.has(body.toLowerCase())) {
        flags.add(body.toLowerCase()); // -Force / -Recurse：整体长选项名
      } else {
        // -rf / -n5 / -Rfs：短选项簇逐字符（忽略数值尾串由字符集自然容错）
        for (const ch of body) {
          if (/[a-zA-Z]/.test(ch)) flags.add(ch.toLowerCase());
        }
        // -exec / -execdir 这类三名以上单连字符长选项：同时整体入集便于按名查询
        if (body.length >= 3) flags.add(body.toLowerCase());
      }
    } else if (t.startsWith('/') && t.length === 2) {
      // Windows 风格单字母开关 /s /f（恰好两字符，避免把 /tmp 路径当标志）
      flags.add(t[1].toLowerCase());
    }
  }
  return flags;
}

/** 对单个分段做 token/标志级判定；无信号返回 undefined。 */
function classifySegmentTokens(seg: string): TokenHit | undefined {
  const verb = resolveVerb(seg);
  if (!verb) return undefined;

  if (RM_VERBS.has(verb)) {
    const flags = collectFlags(seg);
    const recursive =
      flags.has('r') || flags.has('recursive') || flags.has('recurse') || flags.has('s');
    const noPreserveRoot = flags.has('no-preserve-root');
    if (recursive || noPreserveRoot) {
      return { sev: 'blacklisted', reason: '递归/强制删除（命令级解析）' };
    }
  }

  if (verb === 'find') {
    // find 的 -delete 直接批量删除，绕过 rm 邻接匹配
    if (/(^|\s)-delete(\s|$)/.test(` ${seg} `)) {
      return { sev: 'blacklisted', reason: 'find -delete（命令级解析）' };
    }
  }

  if (CHOWN_CHMOD_VERBS.has(verb)) {
    const flags = collectFlags(seg);
    if (flags.has('r') || flags.has('recursive')) {
      return { sev: 'risky', reason: '递归改权限/属主（命令级解析）' };
    }
  }

  return undefined;
}

/** 对所有分段做 token 分析，返回各严重级里命中的首个 reason（若有）。 */
function analyzeTokens(cmd: string): { blacklistReason?: string; riskyReason?: string } {
  let blacklistReason: string | undefined;
  let riskyReason: string | undefined;
  // fork bomb 特征整体匹配（分段会把 `:(){ :|:& };:` 拆散，故在整串上判定）
  if (FORK_BOMB_RE.test(cmd)) blacklistReason = 'fork bomb';
  for (const seg of splitSegments(cmd)) {
    const hit = classifySegmentTokens(seg);
    if (!hit) continue;
    if (hit.sev === 'blacklisted' && !blacklistReason) blacklistReason = hit.reason;
    else if (hit.sev === 'risky' && !riskyReason) riskyReason = hit.reason;
  }
  return { blacklistReason, riskyReason };
}

// ─────────── 整串规则查找（保持历史语义，供 reason 与短路复用） ───────────

function legacyBlacklistReason(cmd: string): string | undefined {
  for (const r of BLACKLIST_RULES) if (r.pattern.test(cmd)) return r.reason;
  return undefined;
}
function legacyRiskyReason(cmd: string): string | undefined {
  for (const r of RISKY_RULES) if (r.pattern.test(cmd)) return r.reason;
  return undefined;
}

/**
 * 归类命令。优先级（黑名单族 > 风险族，各自「整串规则 → token 层」）：
 *   1. 整串黑名单  2. token 段黑名单  3. 整串风险  4. token 段风险  5. safe
 */
export function classifyCommand(cmd: string): CommandSafety {
  if (!cmd || typeof cmd !== 'string') return 'safe';
  if (legacyBlacklistReason(cmd)) return 'blacklisted';
  const tokens = analyzeTokens(cmd);
  if (tokens.blacklistReason) return 'blacklisted';
  if (legacyRiskyReason(cmd) || tokens.riskyReason) return 'risky';
  return 'safe';
}

/** 返回命中的黑名单 reason（调试/错误消息用）；未命中返回 undefined */
export function findBlacklistReason(cmd: string): string | undefined {
  const legacy = legacyBlacklistReason(cmd);
  if (legacy) return legacy;
  return analyzeTokens(cmd).blacklistReason;
}

/** 返回命中的 risky reason；未命中返回 undefined */
export function findRiskyReason(cmd: string): string | undefined {
  const legacy = legacyRiskyReason(cmd);
  if (legacy) return legacy;
  return analyzeTokens(cmd).riskyReason;
}
