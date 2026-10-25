/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-7 · i18n 引擎白盒测试（src/infra/i18n.ts）
 *
 * 覆盖：语言规范化、回退链（当前语言→源语言→key）、插值、tryT 与 t 的差异、
 * setLocale/getLocale、registerMessages 分槽位覆盖。
 * 引擎无 vscode 依赖，可在纯 Node 门禁下直接跑。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  normalizeLocale,
  setLocale,
  getLocale,
  registerMessages,
  interpolate,
  t,
  tryT,
  hasKey,
  peek,
  __resetI18nForTest,
  SOURCE_LOCALE,
} from '../../src/infra/i18n';

beforeEach(() => {
  __resetI18nForTest();
  registerMessages(SOURCE_LOCALE, {
    'greet.hello': '你好，{name}！',
    'only.zh': '仅中文',
  });
  registerMessages('en', {
    'greet.hello': 'Hello, {name}!',
    // 故意不给 only.zh 的英文，验证回退
  });
});

describe('normalizeLocale', () => {
  it('en 族 → en', () => {
    expect(normalizeLocale('en')).toBe('en');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('EN-gb')).toBe('en');
  });
  it('zh 族 / 其它 / 空 → 源语言 zh-cn', () => {
    expect(normalizeLocale('zh-CN')).toBe('zh-cn');
    expect(normalizeLocale('zh-Hans')).toBe('zh-cn');
    expect(normalizeLocale('fr')).toBe('zh-cn');
    expect(normalizeLocale(undefined)).toBe('zh-cn');
    expect(normalizeLocale('')).toBe('zh-cn');
  });
});

describe('setLocale / getLocale', () => {
  it('默认源语言，set 后切换', () => {
    expect(getLocale()).toBe('zh-cn');
    setLocale('en-US');
    expect(getLocale()).toBe('en');
    setLocale('auto'); // 非 zh/en 前缀 → 回退源语言
    expect(getLocale()).toBe('zh-cn');
  });
});

describe('t 回退链', () => {
  it('命中当前语言', () => {
    setLocale('en');
    expect(t('only.zh')).toBe('仅中文'); // 缺英文 → 回退源语言
  });
  it('完全未登记的 key → 返回 key 本身', () => {
    expect(t('nope.missing')).toBe('nope.missing');
  });
  it('插值：已知占位替换、未知占位原样保留', () => {
    setLocale('en');
    expect(t('greet.hello', { name: 'Ada' })).toBe('Hello, Ada!');
    expect(t('greet.hello')).toBe('Hello, {name}!');
    expect(t('greet.hello', { other: 'x' })).toBe('Hello, {name}!');
  });
});

describe('tryT / hasKey / peek', () => {
  it('tryT 未登记返回 undefined，登记则翻译', () => {
    expect(tryT('nope')).toBeUndefined();
    expect(tryT('greet.hello', { name: '宝' })).toBe('你好，宝！');
  });
  it('hasKey 只看源语言是否登记', () => {
    expect(hasKey('greet.hello')).toBe(true);
    expect(hasKey('nope')).toBe(false);
  });
  it('peek 返回各语言槽位（缺译为 undefined）', () => {
    expect(peek('only.zh')).toEqual({ 'zh-cn': '仅中文' });
    expect(peek('greet.hello')?.en).toBe('Hello, {name}!');
    expect(peek('nope')).toBeUndefined();
  });
});

describe('interpolate 独立', () => {
  it('无 vars 原样返回，数字值转字符串', () => {
    expect(interpolate('a{b}c')).toBe('a{b}c');
    expect(interpolate('n={n}', { n: 42 })).toBe('n=42');
  });
});
