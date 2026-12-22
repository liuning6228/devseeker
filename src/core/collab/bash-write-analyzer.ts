/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Bash 写入意图分析（v3.7.1 / v3.8.1）。
 *
 * 词法分析只能覆盖常见写命令，不是沙箱。输出用于写作用域 advisory/deny，
 * 无法解析路径时返回 uncertain，由调用方按隔离模式保守处理。
 */

import { findWorkspaceMutationReason } from '../subagent/delegate-guards.js';

export interface BashWriteAnalysis {
  readonly mayWrite: boolean;
  readonly uncertain: boolean;
  readonly reason?: string;
  readonly paths: readonly string[];
}

const WRITE_COMMANDS = new Set([
  'tee', 'sed', 'perl', 'truncate', 'dd',
  'rm', 'rmdir', 'unlink', 'mv', 'cp', 'touch', 'mkdir', 'ln', 'chmod', 'chown',
  'patch',
]);

const PACKAGE_PATTERNS: ReadonlyArray<{ re: RegExp; paths: string[] }> = [
  { re: /\b(npm|pnpm|yarn|bun)\s+(i|install|add|remove|uninstall|ci|up|update|link)\b/i, paths: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb'] },
  { re: /\bpip3?\s+(install|uninstall)\b/i, paths: [] },
  { re: /\b(cargo|go)\s+(add|install|get)\b/i, paths: ['Cargo.lock', 'go.sum'] },
];

/** v3.9.4 · 依赖安装可能触碰的 lockfile/node_modules 路径判定（用于按目标豁免 scope 校验） */
export function isDependencyWriteTarget(relPath: string): boolean {
  const p = String(relPath ?? '').replace(/\\/g, '/');
  if (!p) return false;
  return /(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|go\.sum)$/.test(p)
    || /(?:^|\/)node_modules\//.test(p);
}

const SEPARATORS = new Set(['&&', '||', ';', '|']);
const COMMAND_WRAPPERS = new Set(['sudo', 'env', 'command', 'time', 'nohup', 'exec']);

function stripQuotes(token: string): string {
  if ((token.startsWith('"') && token.endsWith('"'))
    || (token.startsWith("'") && token.endsWith("'"))) {
    return token.slice(1, -1);
  }
  return token;
}

function tokenizeShell(command: string): string[] {
  const raw = command.match(/"[^"]*"|'[^']*'|&&|\|\||[;|]|[^\s;|&]+/g) ?? [];
  return raw.map((token) => (
    SEPARATORS.has(token) ? token : stripQuotes(token)
  ));
}

function splitSegments(tokens: readonly string[]): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (SEPARATORS.has(token)) {
      if (current.length > 0) segments.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function isFlag(token: string): boolean {
  return token.startsWith('-') && token !== '-';
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isRedirectionTarget(token: string): string | undefined {
  const match = /^(?:\d?>>?|&>)(.+)$/.exec(token);
  if (!match) return undefined;
  const target = match[1]!;
  if (!target || target.startsWith('&') || /^\/dev\/(null|stdout|stderr)$/.test(target)) {
    return undefined;
  }
  return target;
}

/** 跳过 sudo/env/赋值，返回真正的命令 token 下标。 */
function commandIndex(segment: readonly string[]): number {
  let index = 0;
  while (index < segment.length) {
    const token = segment[index]!.toLowerCase();
    if (COMMAND_WRAPPERS.has(token) || isAssignment(segment[index]!)) {
      index += 1;
      while (index < segment.length && isFlag(segment[index]!)) index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

function addSegmentWrites(
  segment: readonly string[],
  paths: Set<string>,
  state: { uncertain: boolean; wrote: boolean },
): string | undefined {
  // 重定向可以出现在命令任意位置。
  for (let i = 0; i < segment.length; i += 1) {
    const token = segment[i]!;
    const redirect = isRedirectionTarget(token);
    if (redirect) {
      paths.add(redirect);
      state.wrote = true;
      continue;
    }
    if (token === '>' || token === '>>' || token === '&>') {
      const next = segment[i + 1];
      if (next && !next.startsWith('&') && !/^\/dev\/(null|stdout|stderr)$/.test(next)) {
        paths.add(next);
        state.wrote = true;
        i += 1;
      } else {
        state.uncertain = true;
      }
    }
  }

  const cmdIndex = commandIndex(segment);
  if (cmdIndex < 0) return undefined;
  const cmd = segment[cmdIndex]!.toLowerCase();
  const rest = segment.slice(cmdIndex + 1);

  for (const pkg of PACKAGE_PATTERNS) {
    if (pkg.re.test(segment.join(' '))) {
      pkg.paths.forEach((p) => paths.add(p));
      state.wrote = true;
      // 包管理器还会写 node_modules / 缓存，路径无法完整枚举。
      state.uncertain = true;
      return `包管理器安装 / 更新`;
    }
  }

  if (cmd === 'git') {
    const sub = rest[0]?.toLowerCase();
    if (sub === 'apply' || sub === 'clean' || sub === 'reset' || sub === 'checkout' || sub === 'restore') {
      const afterDashes = rest.indexOf('--');
      const explicit = afterDashes >= 0 ? rest.slice(afterDashes + 1).filter((x) => !isFlag(x)) : [];
      if (explicit.length > 0) {
        explicit.forEach((p) => paths.add(p));
        state.wrote = true;
      } else {
        state.uncertain = true;
      }
      return 'git 写操作';
    }
    if (sub === 'add' || sub === 'commit' || sub === 'stash' || sub === 'revert'
      || sub === 'merge' || sub === 'rebase' || sub === 'cherry-pick') {
      state.uncertain = true;
      state.wrote = true;
      return 'git 写操作';
    }
    return undefined;
  }

  if (!WRITE_COMMANDS.has(cmd)) return undefined;

  const args = rest.filter((x) => !isFlag(x) && x !== '--');
  switch (cmd) {
    case 'tee': {
      state.wrote = true;
      if (args.length === 0) state.uncertain = true;
      args.forEach((p) => paths.add(p));
      break;
    }
    case 'sed':
    case 'perl': {
      const hasInPlace = rest.some((x) => x === '-i' || x.startsWith('-i') || x.startsWith('--in-place'));
      if (hasInPlace) {
        state.wrote = true;
        const target = args[args.length - 1];
        if (target) paths.add(target);
        else state.uncertain = true;
      }
      break;
    }
    case 'mv':
    case 'cp': {
      state.wrote = true;
      const target = args[args.length - 1];
      if (target) paths.add(target);
      else state.uncertain = true;
      break;
    }
    case 'dd': {
      state.wrote = true;
      const of = rest.find((x) => x.startsWith('of='));
      if (of) paths.add(of.slice(3));
      else state.uncertain = true;
      break;
    }
    case 'patch': {
      state.wrote = true;
      state.uncertain = true;
      break;
    }
    default: {
      state.wrote = true;
      if (args.length === 0) state.uncertain = true;
      args.forEach((p) => paths.add(p));
    }
  }
  return '写命令';
}

/**
 * 提取常见 shell 写命令的目标路径。
 */
export function analyzeBashWrites(command: string): BashWriteAnalysis {
  const dynamic = /\$\(|`|\beval\b|\b(?:ba|z|k)?sh\s+-c\b/.test(command);
  const wrappedInterpreter = /\beval\b|\b(?:ba|z|k)?sh\s+-c\b/.test(command);
  const detected = findWorkspaceMutationReason(command);
  const segments = splitSegments(tokenizeShell(command));
  const paths = new Set<string>();
  const state = { uncertain: dynamic, wrote: false };
  let reason: string | undefined;

  for (const segment of segments) {
    const segmentReason = addSegmentWrites(segment, paths, state);
    if (segmentReason) reason ??= segmentReason;
  }

  if (!state.wrote) {
    const dynamicWrite = !!detected && (dynamic || wrappedInterpreter);
    return {
      mayWrite: wrappedInterpreter || dynamicWrite,
      uncertain: dynamic,
      ...(detected || reason || wrappedInterpreter
        ? { reason: detected ?? reason ?? '动态脚本/解释器执行' }
        : {}),
      paths: [],
    };
  }

  if (paths.size === 0) state.uncertain = true;
  if ([...paths].some((p) => p === '.' || p === '..' || p === '/' || /[*?]/.test(p))) {
    state.uncertain = true;
  }
  return {
    mayWrite: true,
    uncertain: state.uncertain,
    ...(detected || reason ? { reason: detected ?? reason } : {}),
    paths: [...paths],
  };
}
