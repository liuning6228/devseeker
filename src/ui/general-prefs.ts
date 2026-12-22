/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 「设置 → 通用 → 能力开关」的宿主侧逻辑。
 *
 * 为什么单独成文件：`webview/panel.ts` 已 6800+ 行，新逻辑不再往里堆；panel 只留
 * 一个 `case` 分支和一次推送调用，其余全在这里。
 *
 * 三条纪律（对应方案 §6.5）：
 * 1. **不做内存镜像**：每次读写都走 `getConfiguration`，命令与 UI 两个入口天然同源；
 * 2. **不做乐观 UI**：写盘成功与否以回推的 `general_prefs` 为准，webview 拿到才算数；
 * 3. **写盘 scope 复用 `pickConfigTarget`**：一律写 Global 会被 workspace 值遮蔽，
 *    表现为"拨了开关没反应"（这个坑在模型配置上已经踩过，见 panel.ts 注释）。
 */

import * as vscode from 'vscode';
import type { GeneralPrefKey, GeneralPrefsPayload } from '../shared/protocol.js';

// 类型真源在 shared/protocol.ts（宿主与 webview 共用），此处仅转出手感一致的原名
export type { GeneralPrefKey, GeneralPrefsPayload };

/** 每个开关对应的配置键（`getConfiguration('devSeeker')` 下的相对键） */
export const GENERAL_PREF_CONFIG_KEYS: Readonly<Record<GeneralPrefKey, string>> = {
  completions: 'general.completions',
  wikiLlmSummary: 'general.wikiLlmSummary',
  telemetry: 'telemetry.enabled',
};

/** 与 package.json 的 default 保持一致；读失败时用它兜底，绝不"猜 true" */
export const GENERAL_PREF_DEFAULTS: Readonly<GeneralPrefsPayload> = {
  completions: false,
  wikiLlmSummary: false,
  telemetry: false,
};

const PREF_KEYS: readonly GeneralPrefKey[] = ['completions', 'wikiLlmSummary', 'telemetry'];

export function isGeneralPrefKey(value: unknown): value is GeneralPrefKey {
  return typeof value === 'string' && (PREF_KEYS as readonly string[]).includes(value);
}

/**
 * 读三个开关的当前生效值。
 *
 * `config` 是 `vscode.workspace.getConfiguration('devSeeker')`，测试可传最小 stub。
 */
export function readGeneralPrefs(config: Pick<vscode.WorkspaceConfiguration, 'get'>): GeneralPrefsPayload {
  const read = (key: GeneralPrefKey): boolean => {
    const raw = config.get<boolean>(GENERAL_PREF_CONFIG_KEYS[key], GENERAL_PREF_DEFAULTS[key]);
    return raw === undefined ? GENERAL_PREF_DEFAULTS[key] : Boolean(raw);
  };
  return {
    completions: read('completions'),
    wikiLlmSummary: read('wikiLlmSummary'),
    telemetry: read('telemetry'),
  };
}

/**
 * 选择写入 scope：已存在工作区层配置就写回同一层，否则写 Global。
 *
 * 与 `panel.ts` 的 `pickConfigTarget` 同一规则（那边已改为委托本函数），
 * 避免两处各写一份、日后只改一处。
 */
export function pickConfigTarget(
  config: Pick<vscode.WorkspaceConfiguration, 'inspect'>,
  key: string,
): vscode.ConfigurationTarget {
  const info = config.inspect(key);
  if (info?.workspaceFolderValue !== undefined) return vscode.ConfigurationTarget.WorkspaceFolder;
  if (info?.workspaceValue !== undefined) return vscode.ConfigurationTarget.Workspace;
  return vscode.ConfigurationTarget.Global;
}

/** 写盘所需的最小配置面（测试注入用） */
export interface WritableConfig
  extends Pick<vscode.WorkspaceConfiguration, 'get' | 'inspect'> {
  update(
    section: string,
    value: boolean | number | undefined,
    target?: vscode.ConfigurationTarget,
  ): Thenable<void>;
}

// ─────────── 最大循环轮次（devSeeker.maxTurns） ───────────

export const MAX_TURNS_CONFIG_KEY = 'maxTurns';
export const MAX_TURNS_MIN = 25;
export const MAX_TURNS_MAX = 500;
export const MAX_TURNS_DEFAULT = 150;

/** 夹取非法/越界值；与 package.json `devSeeker.maxTurns` 的 25–500 保持一致。 */
export function normalizeMaxTurns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return MAX_TURNS_DEFAULT;
  return Math.min(MAX_TURNS_MAX, Math.max(MAX_TURNS_MIN, Math.floor(value)));
}

/** 读取当前生效的最大循环轮次（非法值回落默认 150）。 */
export function readMaxTurns(config: Pick<vscode.WorkspaceConfiguration, 'get'>): number {
  return normalizeMaxTurns(config.get<number>(MAX_TURNS_CONFIG_KEY, MAX_TURNS_DEFAULT));
}

/**
 * 处理 webview 的 `set_max_turns`：非数字拒绝，数字夹取到 25–500 后写盘并回读。
 * 写盘 scope 复用 pickConfigTarget，避免 Global 被 workspace 值遮蔽。
 */
export async function applyMaxTurns(
  value: unknown,
  config: WritableConfig,
): Promise<{ ok: boolean; maxTurns: number; error?: string }> {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return {
      ok: false,
      maxTurns: readMaxTurns(config),
      error: `maxTurns expects finite number (got ${String(value)})`,
    };
  }
  const safe = normalizeMaxTurns(value);
  try {
    await config.update(MAX_TURNS_CONFIG_KEY, safe, pickConfigTarget(config, MAX_TURNS_CONFIG_KEY));
  } catch (e) {
    return {
      ok: false,
      maxTurns: readMaxTurns(config),
      error: e instanceof Error ? e.message : String(e),
    };
  }
  return { ok: true, maxTurns: readMaxTurns(config) };
}

export interface ApplyGeneralPrefResult {
  ok: boolean;
  /** 写盘后重新读到的当前值（调用方直接回推给 webview，不做乐观 UI） */
  prefs: GeneralPrefsPayload;
  error?: string;
}

/**
 * 处理 webview 的 `update_general_pref`。
 *
 * 非法 field / 非布尔 value 一律拒绝（返回 ok:false + 当前值），不静默写入：
 * 静默写入会让"未知字段"在未来悄悄变成新开关却没有对应实现。
 */
export async function applyGeneralPref(
  msg: { field?: unknown; value?: unknown },
  config: WritableConfig,
): Promise<ApplyGeneralPrefResult> {
  if (!isGeneralPrefKey(msg.field)) {
    return {
      ok: false,
      prefs: readGeneralPrefs(config),
      error: `unknown field: ${String(msg.field)}`,
    };
  }
  if (typeof msg.value !== 'boolean') {
    return {
      ok: false,
      prefs: readGeneralPrefs(config),
      error: `field ${msg.field} expects boolean`,
    };
  }

  const section = GENERAL_PREF_CONFIG_KEYS[msg.field];
  const target = pickConfigTarget(config, section);
  try {
    await config.update(section, msg.value, target);
  } catch (e) {
    return {
      ok: false,
      prefs: readGeneralPrefs(config),
      error: e instanceof Error ? e.message : String(e),
    };
  }
  return { ok: true, prefs: readGeneralPrefs(config) };
}
