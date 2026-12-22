/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * i18n 引擎（M7-7 · 治 C8）
 *
 * 设计取舍：
 * - **不 import vscode**：保持纯函数，core 层（AgentError）与单测都可直接依赖，
 *   无需真实扩展宿主即可跑门禁。语言来源由调用方（extension.activate）注入。
 * - **中文为源语言，英文为覆盖层**：与仓库现状一致（裸文案本就以中文书写），
 *   避免"补一份英文、漏一份中文"导致源语言反而回退到 key。
 * - **回退链**：当前语言缺译 → 回退源语言（zh-cn）→ 仍缺 → 返回 key 本身。
 *   回退到 key 而非抛错，符合"绝不因缺译把用户界面搞崩"的原则。
 * - **插值**：`{name}` 占位符，值经 `String()`；未提供的占位符原样保留，便于发现漏传。
 *
 * 范围控制（方案 §M7-7）：只做"错误消息 + 设置项 + 面板标题"三类，
 * 不做全量 UI 文案抽取。webview 侧另有同名引擎（不引 react-intl）。
 */

export type Locale = 'zh-cn' | 'en';

/** 源语言：所有 key 必须先在源语言登记，否则视为缺译。 */
export const SOURCE_LOCALE: Locale = 'zh-cn';

/** 支持的 Locale 全集（用于 enum / 校验 / 遍历）。 */
export const SUPPORTED_LOCALES: readonly Locale[] = [SOURCE_LOCALE, 'en'];

/** key → { locale → 模板 }。源语言条目一定存在（registerMessages 保证）。 */
const registry = new Map<string, Partial<Record<Locale, string>>>();

let currentLocale: Locale = SOURCE_LOCALE;

/**
 * 把任意语言标签规范化为受支持的 Locale。
 * - `en` / `en-US` / `en-gb` … → 'en'
 * - `zh` / `zh-CN` / `zh-Hans` / `zh-TW` … → 'zh-cn'（中文族统一回源语言）
 * - 其它 / 空 → 源语言（安全默认，行为与旧版无 i18n 时一致）
 */
export function normalizeLocale(raw?: string | null): Locale {
  if (!raw) return SOURCE_LOCALE;
  const tag = raw.toLowerCase();
  if (tag.startsWith('en')) return 'en';
  // zh / zh-cn / zh-hans / zh-tw / zh-hk 全部归一到源语言 zh-cn
  if (tag.startsWith('zh')) return SOURCE_LOCALE;
  return SOURCE_LOCALE;
}

/** 设置当前语言（接受原始语言标签或已规范化的 Locale）。 */
export function setLocale(locale: Locale | string): Locale {
  currentLocale = normalizeLocale(locale);
  return currentLocale;
}

/** 读取当前语言。 */
export function getLocale(): Locale {
  return currentLocale;
}

/**
 * 注册一批 key→模板。
 * - 注册源语言：新建/覆盖条目。
 * - 注册非源语言：只覆盖对应 locale 槽位，不影响源语言。
 * 供各 catalog 模块（如错误消息）在加载时自注册。
 */
export function registerMessages(locale: Locale, entries: Record<string, string>): void {
  for (const [key, template] of Object.entries(entries)) {
    const slot = registry.get(key) ?? {};
    slot[locale] = template;
    registry.set(key, slot);
  }
}

/** 插值：把 `{name}` 替换为 vars.name；vars 里没有的占位符原样保留。 */
export function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole,
  );
}

/** 该 key 是否已在源语言登记。 */
export function hasKey(key: string): boolean {
  return registry.has(key) && registry.get(key)![SOURCE_LOCALE] !== undefined;
}

/**
 * 翻译。回退链：当前语言 → 源语言 → key 本身。随后插值。
 * 永不抛错、永不返回 undefined。
 */
export function t(key: string, vars?: Record<string, string | number>): string {
  const slot = registry.get(key);
  const template = slot?.[currentLocale] ?? slot?.[SOURCE_LOCALE] ?? key;
  return interpolate(template, vars);
}

/**
 * 尝试翻译：key 完全未登记时返回 undefined（区别于 t 回退到 key）。
 * 供"有则本地化、无则交给上层原样展示"的场景（如可选的错误副标题）。
 */
export function tryT(key: string, vars?: Record<string, string | number>): string | undefined {
  if (!registry.has(key)) return undefined;
  return t(key, vars);
}

/** 返回某 key 在各语言下的模板（诊断 / 测试用；缺译的槽位为 undefined）。 */
export function peek(key: string): Partial<Record<Locale, string>> | undefined {
  const slot = registry.get(key);
  return slot ? { ...slot } : undefined;
}

/** 清空整个词表并复位语言——仅供单测隔离用例使用。 */
export function __resetI18nForTest(): void {
  registry.clear();
  currentLocale = SOURCE_LOCALE;
}
