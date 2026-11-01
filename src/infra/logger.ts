/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Logger: 全局 pino NDJSON 日志实例
 *
 * 规约（SPEC/error-model.md §9）：
 * - 所有 error 日志必须含：ts / lvl / module / code / msg / context / traceId / subagentId
 * - runtime.log（阈值 info，即 info 及以上全量）：info / warn / error / fatal
 * - error.log（阈值 error）：仅 error / fatal 的聚焦副本（错误同时也在 runtime.log 中）
 * - 子代理额外进 .devseeker/logs/subagents/<id>.jsonl（由 M8 实现注入）
 * - 滚动：单文件 10MB，保留 5 份（由 pino.transport 处理）
 *
 * 双模式：
 * - 开发（NODE_ENV !== production）：pino-pretty 彩色输出到 stdout + 写文件
 * - 生产：仅写文件（不污染 VSCode 扩展主机输出）
 */

import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pino, { type Logger, type LoggerOptions, type DestinationStream } from 'pino';

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface LoggerConfig {
  /** 日志目录，通常是 `<workspaceRoot>/.devseeker/logs` */
  logDir: string;
  /** 日志级别，默认 'info' */
  level?: LogLevel;
  /** 是否开发模式（输出彩色到 stdout） */
  dev?: boolean;
}

let rootLogger: Logger | null = null;

/**
 * 生成带本地时区偏移的 ISO 8601 时间串，如 `2026-11-02T00:53:47.123+08:00`。
 *
 * 为什么不用 `pino.stdTimeFunctions.isoTime`：它内部调用 `Date.prototype.toISOString()`，
 * 永远输出 UTC（`Z` 结尾）。在东八区环境下，日志文件里的时间会比本地时间慢 8 小时，
 * 与 dev 模式下 pino-pretty 按本地时区翻译的终端输出对不上。
 *
 * 保留偏移量（而非纯本地时间）是为了让 `new Date(time)` 仍能正确还原绝对时刻。
 */
export function isoTimeLocal(): string {
  const now = new Date();
  const offsetMin = -now.getTimezoneOffset(); // 东八区 = +480
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  // 减去偏移后再 toISOString()，即得到「本地墙上时间」的 ISO 主体，最后补回偏移量
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, -1);
  return `${local}${offset}`;
}

// Lazy-binding cache：按 moduleName 缓存已解析的 child logger。
// key = moduleName, value = { root: 当时的 rootLogger 引用, child: 对应 child logger }
// 当 rootLogger 变化（init 完成或 reset）时自动重建 child，确保 logger 总指向最新实例。
const loggerCache = new Map<string, { root: Logger | null; child: Logger }>();

/**
 * 初始化全局 logger。应在扩展激活时调用一次。
 */
export function initLogger(config: LoggerConfig): Logger {
  // 确保日志目录存在
  if (!existsSync(config.logDir)) {
    mkdirSync(config.logDir, { recursive: true });
  }

  const errorPath = join(config.logDir, 'error.log');
  const runtimePath = join(config.logDir, 'runtime.log');

  const level: LogLevel = config.level ?? 'info';
  const dev = config.dev ?? process.env.NODE_ENV !== 'production';

  const options: LoggerOptions = {
    level,
    // 带本地时区偏移的 ISO 时间（见 isoTimeLocal 注释）
    timestamp: () => `,"time":"${isoTimeLocal()}"`,
    base: {
      // 不要 pino 默认的 pid / hostname 字段，干扰结构化查询
      pid: undefined,
      hostname: undefined,
    },
    formatters: {
      level(label) {
        return { lvl: label };
      },
    },
    messageKey: 'msg',
    redact: {
      paths: [
        '*.apiKey', '*.token', '*.secret', '*.password', '*.authorization',
        '*.stack',           // 调用栈可能包含文件路径 / IP / URL
        '*.userHome',        // 用户目录路径
      ],
      censor: '<redacted>',
    },
  };

  // 组合多目的地输出（multistream 每流的 level 是「最低阈值」，非区间上限）：
  // - runtime.log（阈值 info）：info 及以上 —— info / warn / error / fatal
  // - error.log  （阈值 error）：error / fatal（错误也会同时进 runtime.log）
  // - stdout (dev): pretty 输出配置 level 及以上的全部日志
  const streams: Array<{ level: LogLevel; stream: DestinationStream }> = [
    {
      level: 'info',
      stream: pino.destination({ dest: runtimePath, sync: true, mkdir: true }),
    },
    {
      level: 'error',
      stream: pino.destination({ dest: errorPath, sync: true, mkdir: true }),
    },
  ];

  if (dev) {
    // 开发模式加 pino-pretty 到 stdout
    try {
      // 动态 require 避免生产打包 pino-pretty
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const prettyFactory = require('pino-pretty');
      const prettyStream = prettyFactory({
        colorize: true,
        translateTime: 'HH:MM:ss.l',
        ignore: 'pid,hostname',
      });
      streams.push({ level: level as LogLevel, stream: prettyStream });
    } catch {
      // pino-pretty 不可用则忽略（仍然写文件）
    }
  }

  rootLogger = pino(options, pino.multistream(streams, { dedupe: false }));
  return rootLogger;
}

/**
 * 获取子 logger。
 *
 * 返回一个 lazy Proxy：每次调用方法时才解析真正的 child logger。
 * 这样即使在 initLogger 之前（如模块顶层）调用 getLogger，后续 initLogger 完成后也能正常写日志。
 * 解决模块顶层 `const log = getLogger(...)` 绑定到 fallback 实例永不写盘的 bug。
 *
 * @param moduleName - 模块名，如 'M1' 'M4' 'task-loop'（会写入 bindings 里）
 */
export function getLogger(moduleName: string): Logger {
  return new Proxy({} as Logger, {
    get(_target, prop) {
      let entry = loggerCache.get(moduleName);
      if (!entry || entry.root !== rootLogger) {
        const child = rootLogger ? rootLogger.child({ module: moduleName }) : createFallbackLogger(moduleName);
        entry = { root: rootLogger, child };
        loggerCache.set(moduleName, entry);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const v: any = (entry.child as any)[prop];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return typeof v === 'function' ? (v as (...args: any[]) => unknown).bind(entry.child) : v;
    },
  });
}

/**
 * 优雅关闭 logger（VSCode 扩展 deactivate 时调用）。
 */
export async function closeLogger(): Promise<void> {
  if (!rootLogger) return;
  await new Promise<void>((resolve) => {
    rootLogger!.flush(() => resolve());
  });
  rootLogger = null;
}

/**
 * 没初始化时的兜底 logger（只打 stdout）
 */
function createFallbackLogger(moduleName: string): Logger {
  return pino({
    level: 'info',
    base: { module: moduleName },
  });
}

/**
 * 供测试重置
 */
export function __resetLoggerForTest(): void {
  rootLogger = null;
  loggerCache.clear();
}
