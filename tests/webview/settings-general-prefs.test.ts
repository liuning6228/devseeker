/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 「设置 → 通用 → 能力开关」宿主侧单测（根 vitest，node 环境）。
 *
 * 覆盖方案 §6.4/§6.5 里三条容易写错的地方：
 * 1. **写盘 scope**：`inspect` 看到 workspaceValue 时必须写 Workspace，不能一律写 Global
 *    （写 Global 会被 workspace 值遮蔽 → 表现为「拨了开关没反应」）；
 * 2. **非法输入不静默写入**：未知 field / 非布尔 value 一律拒绝并回读真值；
 * 3. **写盘后回读**：返回值里的 prefs 必须是「重新读到的」值，供宿主原样回推 webview
 *    （不做乐观 UI 的数据来源）。
 */

import { describe, it, expect, vi } from 'vitest';
import { ConfigurationTarget } from 'vscode';
import {
  applyGeneralPref,
  pickConfigTarget,
  readGeneralPrefs,
  isGeneralPrefKey,
  GENERAL_PREF_CONFIG_KEYS,
  GENERAL_PREF_DEFAULTS,
  MAX_TURNS_CONFIG_KEY,
  MAX_TURNS_DEFAULT,
  MAX_TURNS_MAX,
  MAX_TURNS_MIN,
  applyMaxTurns,
  normalizeMaxTurns,
  readMaxTurns,
  type WritableConfig,
} from '../../src/ui/general-prefs.js';

interface InspectStub {
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
}

/** 最小可写配置：默认没有工作区层配置（= 写 Global） */
function makeConfig(
  over: {
    values?: Record<string, boolean>;
    inspect?: Record<string, InspectStub>;
    updateImpl?: (section: string, value: boolean, target?: ConfigurationTarget) => Promise<void>;
  } = {},
) {
  const values: Record<string, boolean> = { ...(over.values ?? {}) };
  const update = vi.fn(async (section: string, value: boolean, target?: ConfigurationTarget) => {
    if (over.updateImpl) await over.updateImpl(section, value, target);
    values[section] = value;
  });
  const config = {
    get: <T>(section: string, dflt?: T): T => (section in values ? (values[section] as unknown as T) : (dflt as T)),
    inspect: (section: string) => over.inspect?.[section],
    update,
    // `inspect` 的真实签名是泛型 `inspect<T>(...)`，stub 无法在类型上完全对齐；
    // 但被测代码只用 workspaceValue / workspaceFolderValue 两个字段，此处显式收窄后断言。
  } as unknown as WritableConfig;
  return { config, update, values };
}

describe('readGeneralPrefs', () => {
  it('全部缺省时返回 package.json 里的默认值（一律 false）', () => {
    const { config } = makeConfig();
    expect(readGeneralPrefs(config)).toEqual(GENERAL_PREF_DEFAULTS);
    expect(GENERAL_PREF_DEFAULTS).toEqual({ completions: false, wikiLlmSummary: false, telemetry: false });
  });

  it('按配置键映射读取（telemetry 复用存量键 telemetry.enabled，不改名）', () => {
    const { config } = makeConfig({
      values: {
        [GENERAL_PREF_CONFIG_KEYS.completions]: true,
        [GENERAL_PREF_CONFIG_KEYS.wikiLlmSummary]: true,
      },
    });
    expect(readGeneralPrefs(config)).toEqual({ completions: true, wikiLlmSummary: true, telemetry: false });
    expect(GENERAL_PREF_CONFIG_KEYS.telemetry).toBe('telemetry.enabled');
  });
});

describe('pickConfigTarget', () => {
  it('优先写回已存在的 workspaceFolder 层', () => {
    const { config } = makeConfig({ inspect: { 'general.completions': { workspaceValue: false, workspaceFolderValue: true } } });
    expect(pickConfigTarget(config, 'general.completions')).toBe(ConfigurationTarget.WorkspaceFolder);
  });

  it('其次写回已存在的 workspace 层（否则会被 workspace 值遮蔽）', () => {
    const { config } = makeConfig({ inspect: { 'general.completions': { workspaceValue: false } } });
    expect(pickConfigTarget(config, 'general.completions')).toBe(ConfigurationTarget.Workspace);
  });

  it('都没有则写 Global', () => {
    const { config } = makeConfig();
    expect(pickConfigTarget(config, 'general.completions')).toBe(ConfigurationTarget.Global);
  });
});

describe('isGeneralPrefKey', () => {
  it('只接受三个已知字段', () => {
    expect(isGeneralPrefKey('completions')).toBe(true);
    expect(isGeneralPrefKey('wikiLlmSummary')).toBe(true);
    expect(isGeneralPrefKey('telemetry')).toBe(true);
    expect(isGeneralPrefKey('completion')).toBe(false);
    expect(isGeneralPrefKey('')).toBe(false);
    expect(isGeneralPrefKey(undefined)).toBe(false);
  });
});

describe('applyGeneralPref', () => {
  it('写盘走映射键 + pickConfigTarget 决定的 scope，并回读新值', async () => {
    const { config, update } = makeConfig({ inspect: { 'general.completions': { workspaceValue: false } } });

    const res = await applyGeneralPref({ field: 'completions', value: true }, config);

    expect(res.ok).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('general.completions', true, ConfigurationTarget.Workspace);
    // 回读值就是宿主将回推给 webview 的值
    expect(res.prefs).toEqual({ completions: true, wikiLlmSummary: false, telemetry: false });
  });

  it('未知 field 一律拒绝，且不写盘', async () => {
    const { config, update } = makeConfig();
    const res = await applyGeneralPref({ field: 'completion', value: true }, config);

    expect(res.ok).toBe(false);
    expect(res.error).toContain('unknown field');
    expect(update).not.toHaveBeenCalled();
    expect(res.prefs).toEqual(GENERAL_PREF_DEFAULTS);
  });

  it('非布尔 value 一律拒绝，且不写盘（不把 "true" 当 true）', async () => {
    const { config, update } = makeConfig();
    const res = await applyGeneralPref({ field: 'completions', value: 'true' }, config);

    expect(res.ok).toBe(false);
    expect(res.error).toContain('expects boolean');
    expect(update).not.toHaveBeenCalled();
  });

  it('写盘抛错时 ok:false 并带上错误信息，且仍回读当前真值（开关不会被错误点亮）', async () => {
    const { config } = makeConfig({
      values: { 'general.wikiLlmSummary': false },
      updateImpl: () => Promise.reject(new Error('EACCES: cannot write settings.json')),
    });

    const res = await applyGeneralPref({ field: 'wikiLlmSummary', value: true }, config);

    expect(res.ok).toBe(false);
    expect(res.error).toContain('EACCES');
    expect(res.prefs.wikiLlmSummary).toBe(false);
  });
});

/** 数字配置最小 stub（maxTurns） */
function makeNumberConfig(
  over: {
    values?: Record<string, unknown>;
    inspect?: Record<string, InspectStub>;
    updateImpl?: (section: string, value: unknown, target?: ConfigurationTarget) => Promise<void>;
  } = {},
) {
  const values: Record<string, unknown> = { ...(over.values ?? {}) };
  const update = vi.fn(async (section: string, value: unknown, target?: ConfigurationTarget) => {
    if (over.updateImpl) await over.updateImpl(section, value, target);
    values[section] = value;
  });
  const config = {
    get: <T>(section: string, dflt?: T): T =>
      (section in values ? (values[section] as T) : (dflt as T)),
    inspect: (section: string) => over.inspect?.[section],
    update,
  } as unknown as WritableConfig;
  return { config, update, values };
}

describe('最大循环轮次（devSeeker.maxTurns）', () => {
  it('缺省/非法值回落 150，越界值夹取到 25–500', () => {
    expect(readMaxTurns(makeNumberConfig().config)).toBe(MAX_TURNS_DEFAULT);
    expect(readMaxTurns(makeNumberConfig({ values: { [MAX_TURNS_CONFIG_KEY]: 'abc' } }).config))
      .toBe(MAX_TURNS_DEFAULT);
    expect(normalizeMaxTurns(10)).toBe(MAX_TURNS_MIN);
    expect(normalizeMaxTurns(999)).toBe(MAX_TURNS_MAX);
    expect(normalizeMaxTurns(320.8)).toBe(320);
    expect(readMaxTurns(makeNumberConfig({ values: { [MAX_TURNS_CONFIG_KEY]: 300 } }).config))
      .toBe(300);
  });

  it('写盘走 pickConfigTarget scope，夹取后回读；非数字拒绝且不写盘', async () => {
    const { config, update } = makeNumberConfig({
      inspect: { [MAX_TURNS_CONFIG_KEY]: { workspaceValue: 150 } },
    });

    const res = await applyMaxTurns(300, config);
    expect(res.ok).toBe(true);
    expect(update).toHaveBeenCalledWith(MAX_TURNS_CONFIG_KEY, 300, ConfigurationTarget.Workspace);
    expect(res.maxTurns).toBe(300);

    update.mockClear();
    const bad = await applyMaxTurns('300' as unknown, config);
    expect(bad.ok).toBe(false);
    expect(update).not.toHaveBeenCalled();
    expect(bad.maxTurns).toBe(300);
  });

  it('写盘抛错时 ok:false 并回读当前值', async () => {
    const { config } = makeNumberConfig({
      values: { [MAX_TURNS_CONFIG_KEY]: 200 },
      updateImpl: () => Promise.reject(new Error('EACCES')),
    });
    const res = await applyMaxTurns(300, config);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('EACCES');
    expect(res.maxTurns).toBe(200);
  });
});
