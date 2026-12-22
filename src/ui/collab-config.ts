/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 「设置 → 协作」的宿主侧读写（FR-12）。
 *
 * 为什么单独成文件：`webview/panel.ts` 已 6800+ 行，新逻辑不再往里堆；
 * panel 只留一个 `case` 分支和两次推送调用，其余全在这里（同 general-prefs 纪律）。
 *
 * 三条纪律：
 * 1. **不做内存镜像**：每次读写都走 `getConfiguration`，命令与 UI 两个入口天然同源；
 * 2. **不做乐观 UI**：写盘成功与否以回推的 `collab_config` 为准；
 * 3. **写盘 scope 复用 `pickConfigTarget`**：一律写 Global 会被 workspace 值遮蔽，
 *    表现为"改了设置但读回来还是旧值"（这个坑在模型配置上已经踩过）。
 */

import * as vscode from 'vscode';
import type { CollabConfigKey, CollabConfigSnapshot } from '../shared/protocol.js';
import {
  clampMaxSubAgents,
  DEFAULT_MAX_SUB_AGENTS,
  isValidMaxSubAgents,
  normalizeCollabMode,
} from '../core/collab/config.js';
import { pickConfigTarget } from './general-prefs.js';

/** 配置节（键前缀） */
const SECTION = 'devSeeker.collab';

/**
 * 读取当前协作配置（唯一读取入口）。
 *
 * 所有值都经过纯函数夹取/规范化 —— 用户手改 settings.json 写坏值也不会把系统卡死。
 */
export function readCollabConfig(): CollabConfigSnapshot {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    enabled: c.get<boolean>('enabled', false) === true,
    mode: normalizeCollabMode(c.get<string>('mode', 'qa')),
    maxSubAgents: clampMaxSubAgents(
      c.get<number>('team.maxSubAgents', DEFAULT_MAX_SUB_AGENTS),
    ),
  };
}

/** 写盘结果：区分「写入了」与「值非法未写」，供 UI 给不同提示 */
export interface WriteCollabResult {
  readonly config: CollabConfigSnapshot;
  /** true = 实际写入了配置；false = 值非法或未变化，未写 */
  readonly written: boolean;
}

/**
 * 写单个字段。
 *
 * 行为：
 * - 非数值 / 非整数 → **不写**，返回当前快照（`written=false`）；
 * - 超出 1–50 → 夹取到边界后写入；
 * - 与当前值相同 → **不写**（避免无意义的配置变更事件）；
 * - 写入 scope 走 `pickConfigTarget`。
 */
export async function writeCollabConfig(
  field: CollabConfigKey,
  value: unknown,
): Promise<WriteCollabResult> {
  const before = readCollabConfig();
  const config = vscode.workspace.getConfiguration(SECTION);

  // 总开关：只接受 boolean，且值未变不写
  if (field === 'enabled') {
    if (typeof value !== 'boolean') return { config: before, written: false };
    if (value === before.enabled) return { config: before, written: false };
    await config.update('enabled', value, pickConfigTarget(config, 'enabled'));
    return { config: readCollabConfig(), written: true };
  }

  if (field !== 'team.maxSubAgents') {
    return { config: before, written: false };
  }

  if (!isValidMaxSubAgents(value)) {
    const n = typeof value === 'number' ? value : Number(value);
    // 非数值 / 非整数 → 不写入
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      return { config: before, written: false };
    }
    // 越界 → 夹取后写入
  }

  const safe = clampMaxSubAgents(value);
  if (safe === before.maxSubAgents) {
    return { config: before, written: false };
  }

  await config.update('team.maxSubAgents', safe, pickConfigTarget(config, 'team.maxSubAgents'));
  return { config: readCollabConfig(), written: true };
}
