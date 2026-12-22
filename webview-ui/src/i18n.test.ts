/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-7 · webview i18n 引擎测试（webview-ui/src/i18n.ts）
 *
 * 覆盖：默认中文、透传 locale 后切英文、缺译回退中文、未登记 key 回退 key。
 * 纯逻辑（node 环境），不依赖 DOM。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  setLocale,
  getLocale,
  normalizeWLocale,
  t,
  registerMessages,
  W_SOURCE_LOCALE,
} from './i18n';

beforeEach(() => {
  setLocale(W_SOURCE_LOCALE);
});

describe('webview i18n', () => {
  it('默认中文，面板标题输出中文', () => {
    expect(getLocale()).toBe('zh-cn');
    expect(t('taskHeader.newSession')).toBe('新会话');
  });

  it('切英文后同 key 输出英文', () => {
    setLocale('en');
    expect(t('taskHeader.newSession')).toBe('New session');
  });

  it('normalizeWLocale：en 族→en，其它→中文', () => {
    expect(normalizeWLocale('en-US')).toBe('en');
    expect(normalizeWLocale('zh-CN')).toBe('zh-cn');
    expect(normalizeWLocale(undefined)).toBe('zh-cn');
  });

  it('缺英文覆盖时回退中文；未登记 key 回退 key', () => {
    registerMessages(W_SOURCE_LOCALE, { 'partial.key': '仅中文' });
    setLocale('en');
    expect(t('partial.key')).toBe('仅中文');
    expect(t('brand.new')).toBe('brand.new');
  });
});
