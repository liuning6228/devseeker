/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 工具输出分级截断（M1-D）
 *
 * 背景：各工具的输出上限完全不同步——`bash` 有 32KB 上限，
 * `read_file` **完全没有上限**（5MB 文件直接灌进上下文），
 * `grep_code` 也没有显式上限。`applyToolOutcome` 在写回历史前不做任何裁剪，
 * 一次大输出就能吃掉几十万 token，并把真正有用的近期上下文挤掉。
 *
 * 本模块是写回历史前的统一兜底：按工具类型给不同上限，并在截断处
 * 明确告知「如何获取剩余内容」，避免模型无脑重跑同一个调用。
 *
 * 注意：只作用于**发给模型的历史副本**；验证门信号解析、UI 预览
 * 仍使用原始 `content`（否则解析会读到残文）。
 */

/** 1 KB = 1024 字节；这里按字符计（CJK 场景下字符数比字节数更能反映 token 量） */
const KB = 1024;

/** 各工具的历史保留上限（字符） */
export const TOOL_OUTPUT_LIMITS: Readonly<Record<string, number>> = {
  // 读文件：保留完整函数/相邻行；更大文件走 start_line/end_line 分段。
  read_file: 16 * KB,
  // 语义检索：多段代码片段，留多些
  search_codebase: 16 * KB,
  // shell：日志/构建输出，通常只需头尾
  bash: 8 * KB,
  // 正则检索：命中行，只需片段
  grep_code: 6 * KB,
  // 仓库骨架：本身已有 token 预算，再兜一层
  get_repo_map: 8 * KB,
};

/** 未列出的工具默认上限 */
export const DEFAULT_TOOL_OUTPUT_LIMIT = 8 * KB;

/** 截断后保留的头部比例（0.8）与尾部比例（0.15），中段丢弃 */
const HEAD_RATIO = 0.8;
const TAIL_RATIO = 0.15;

/**
 * 截断提示：不同工具给不同的“取回”方式。
 * 只说「已截断」会让模型直接重跑同一调用，白白多一轮。
 */
function buildHint(toolName: string, omittedChars: number): string {
  const head = `\n\n... [输出过大，已省略中间 ${omittedChars} 字符] ...\n\n`;
  switch (toolName) {
    case 'read_file':
      return `${head}请用 read_file 的 start_line / end_line 参数分段读取剩余部分（不要重复读整个文件）。\n\n`;
    case 'bash':
      return `${head}如需完整输出，请将命令重定向到临时文件，再用 read_file 分段读取。\n\n`;
    case 'grep_code':
    case 'search_codebase':
      return `${head}命中过多，请缩小范围（更精确的 pattern / glob / 目录）后重试。\n\n`;
    case 'get_repo_map':
      return `${head}请用 focus 参数限定到具体目录或符号，缩小仓库骨架范围。\n\n`;
    default:
      return `${head}请缩小单次调用的范围后重试。\n\n`;
  }
}

/**
 * 按工具类型裁剪输出到历史可接受的大小。
 *
 * @param toolName 工具名（决定上限与续读指引）
 * @param content 工具原始输出
 * @returns 可能被截断的内容（未超限时原样返回同一个字符串引用）
 */
export function capToolOutput(toolName: string, content: string): string {
  if (!content) return content;
  const limit = TOOL_OUTPUT_LIMITS[toolName] ?? DEFAULT_TOOL_OUTPUT_LIMIT;
  if (content.length <= limit) return content;

  const headLen = Math.floor(limit * HEAD_RATIO);
  const tailLen = Math.floor(limit * TAIL_RATIO);
  const head = content.slice(0, headLen);
  const tail = content.slice(content.length - tailLen);
  const omitted = content.length - headLen - tailLen;
  return `${head}${buildHint(toolName, omitted)}${tail}`;
}

// ─────────── M5-U4 · 结果语义压缩 ───────────

/** “失败行”特征：构建/测试日志里唯一值得优先保留的内容 */
const FAILURE_RE =
  /(?:^|[\s\[(])(?:error|fail(?:ed|ure)?|exception|traceback|assertionerror|cannot find|not found|timed? ?out|refused)\b|\bERR_[A-Z]+\b|\bERR!|\b[1-9]\d* (?:failed|failing)\b|失败|错误|异常|未通过|✗|×|✘/i;

/** “0 failed / 0 errors”——这是成功收尾，不能当失败信号 */
const ZERO_COUNT_RE = /\b0\s+(?:failed|failing|failures?|errors?|exceptions?)\b/gi;

/** 从日志里抽出失败信号行（保序、去重、截长） */
export function extractFailureLines(content: string, maxLines = 40, maxLineLen = 240): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of content.split('\n')) {
    const line = raw.trimEnd();
    if (!line) continue;
    // 先把“0 failed”这类成功计数从探针里去掉，避免误报
    if (!FAILURE_RE.test(line.replace(ZERO_COUNT_RE, '0'))) continue;
    const trimmed = line.length > maxLineLen ? `${line.slice(0, maxLineLen)}…` : line;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLines) break;
  }
  return out;
}

/** 从 `path:line: text` / `path:line:text` 形态的命中行里按文件聚类 */
export function clusterMatchLines(content: string, maxClusters = 12): { total: number; clusters: { file: string; count: number; sample: string }[] } {
  const counts = new Map<string, { count: number; sample: string }>();
  let total = 0;
  for (const raw of content.split('\n')) {
    const m = /^([^\s:][^:]*?):(\d+):\s?(.*)$/.exec(raw.trimEnd());
    if (!m) continue;
    const file = m[1]!;
    const line = m[2]!;
    const text = (m[3] ?? '').trim();
    total++;
    const existing = counts.get(file);
    if (existing) {
      existing.count++;
    } else if (counts.size < maxClusters) {
      counts.set(file, { count: 1, sample: `${file}:${line}: ${text.slice(0, 120)}` });
    } else {
      // 超过上限的文件仍计入总数，只是不再展开
      counts.set('…', counts.get('…') ?? { count: 0, sample: '' });
      const other = counts.get('…')!;
      other.count++;
    }
  }
  return {
    total,
    clusters: [...counts.entries()]
      .filter(([file]) => file !== '…')
      .map(([file, v]) => ({ file, count: v.count, sample: v.sample })),
  };
}

/**
 * M5-U4 · 语义压缩：先抽“值钱的部分”，再兜底截断。
 *
 * 旧行为是纯位置截断（头 80% + 尾 15%），而构建/测试日志的失败块几乎总在中段：
 * 模型看到“跑了 2000 行、没有报错”，于是重跑同一命令。现在：
 * - bash / 终端：把失败信号行提前成一块，再保留头尾；
 * - grep / 语义检索：附上按文件聚类的命中分布（知道该去读哪个文件）；
 * - 其余工具：维持原 cap 策略。
 */
export function summarizeToolOutput(toolName: string, content: string): string {
  if (!content) return content;
  const limit = TOOL_OUTPUT_LIMITS[toolName] ?? DEFAULT_TOOL_OUTPUT_LIMIT;
  if (content.length <= limit) return content;

  if (toolName === 'bash' || toolName === 'get_terminal_output') {
    const failures = extractFailureLines(content);
    if (failures.length === 0) return capToolOutput(toolName, content);
    const block =
      '\n\n[关键失败行（从被省略的中段抽取，已去重）]\n' +
      failures.map((l) => `- ${l}`).join('\n') +
      '\n[以上为失败信号摘录，完整输出见对应命令的终端或重定向到文件后分段读取]\n\n';
    const base = capToolOutput(toolName, content);
    const headLen = Math.floor(limit * HEAD_RATIO);
    // 块插在头部之后（头部通常是启动日志，尾部是退出码），保证失败信息不被尾部挤掉
    return `${base.slice(0, headLen)}${block}${base.slice(headLen)}`;
  }

  if (toolName === 'grep_code' || toolName === 'search_codebase') {
    const { total, clusters } = clusterMatchLines(content);
    const base = capToolOutput(toolName, content);
    if (clusters.length === 0) return base;
    const block =
      `\n\n[命中聚类：共 ${total} 行，分布于 ${clusters.length} 个文件（按文件看比逐行看更快）]\n` +
      clusters.map((c) => `- ${c.sample}（${c.count} 行）`).join('\n');
    return `${base}${block}`;
  }

  return capToolOutput(toolName, content);
}
