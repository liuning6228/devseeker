/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Webview i18n 引擎（M7-7 · 治 C8）
 *
 * 与扩展侧 `src/infra/i18n.ts` 同语义，但**独立实现、零依赖**：
 * - webview 是独立打包（Vite），不引 react-intl（体积与依赖考虑，见方案 §M7-7）；
 * - 中文为源语言、英文为覆盖层；当前语言缺译 → 回退中文 → 回退 key；
 * - `locale` 由扩展端 panel 启动时经 `{ type: 'locale' }` 消息透传（`setLocale` 注入）。
 *
 * 范围控制：只承载"面板标题 / 少量固定 UI 文案"，不做全量 UI 抽取。
 * 错误卡片文案在扩展侧已本地化后随 `userMessage` 传入，不在此重复维护。
 */

export type WLocale = 'zh-cn' | 'en';

export const W_SOURCE_LOCALE: WLocale = 'zh-cn';

const registry = new Map<string, Partial<Record<WLocale, string>>>();

let currentLocale: WLocale = W_SOURCE_LOCALE;

export function normalizeWLocale(raw?: string | null): WLocale {
  if (!raw) return W_SOURCE_LOCALE;
  const tag = raw.toLowerCase();
  if (tag.startsWith('en')) return 'en';
  return W_SOURCE_LOCALE;
}

export function setLocale(locale: WLocale | string): WLocale {
  currentLocale = normalizeWLocale(locale);
  return currentLocale;
}

export function getLocale(): WLocale {
  return currentLocale;
}

export function registerMessages(locale: WLocale, entries: Record<string, string>): void {
  for (const [key, template] of Object.entries(entries)) {
    const slot = registry.get(key) ?? {};
    slot[locale] = template;
    registry.set(key, slot);
  }
}

export function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole,
  );
}

export function t(key: string, vars?: Record<string, string | number>): string {
  const slot = registry.get(key);
  const template = slot?.[currentLocale] ?? slot?.[W_SOURCE_LOCALE] ?? key;
  return interpolate(template, vars);
}

/** 面板固定文案 catalog：中文为源、英文覆盖。键集合一致由 i18n 测试锁死。 */
registerMessages(W_SOURCE_LOCALE, {
  'taskHeader.newSession': '新会话',
});
registerMessages('en', {
  'taskHeader.newSession': 'New session',
});
