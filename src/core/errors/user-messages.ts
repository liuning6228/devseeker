/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 用户可见错误消息 catalog（M7-7 · 治 C8）
 *
 * 落地 `AgentError.ts` 里"接入 i18n 后移入 locales"的 TODO：
 * - 中文（源语言）逐字保留迁移前的 `DEFAULT_USER_MESSAGES`，保证默认展示零变化；
 * - 英文为覆盖层，键集合必须 ⊆ 中文键集合（由 `tests/core/error-i18n.test.ts` 锁死）。
 *
 * key 由 `ErrorCodes` 常量派生（`error.<code>`），拼错常量名编译期即报错，
 * 避免手写字符串 key 与错误码漂移。
 *
 * 本模块在被 import 时自注册到 i18n 引擎；`AgentError` 直接依赖它，
 * 故只要错误类被加载，目录即生效，无需额外初始化。
 */

import { ErrorCodes, type ErrorCode } from './codes.js';
import { SOURCE_LOCALE, registerMessages, tryT } from '../../infra/i18n.js';

/** 错误码 → i18n key（键名含 `error.` 前缀，与设置项 / 面板标题命名空间隔离）。 */
export function errorI18nKey(code: ErrorCode): string {
  return `error.${code}`;
}

/** 源语言（中文）——迁移前 DEFAULT_USER_MESSAGES 的逐字副本。 */
const ZH: Partial<Record<ErrorCode, string>> = {
  [ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY]: 'API 密钥无效，请在设置中重新配置。',
  [ErrorCodes.PROVIDER_AUTH_EXPIRED]: 'API 密钥已过期，请更新。',
  [ErrorCodes.PROVIDER_AUTH_INSUFFICIENT_QUOTA]: '账户额度不足，请充值后重试。',
  [ErrorCodes.PROVIDER_NET_TIMEOUT]: '网络请求超时，请检查网络后重试。',
  [ErrorCodes.PROVIDER_NET_UNREACHABLE]: '无法连接到模型服务，请检查网络。',
  [ErrorCodes.PROVIDER_RATE_LIMITED]: '请求频率过高，已自动退避重试。',
  [ErrorCodes.PROVIDER_DAILY_QUOTA_EXCEEDED]: '免费模型每日配额已耗尽，请切换付费模型或等待次日重置。',
  [ErrorCodes.PROVIDER_SERVER_5XX]: '模型服务暂时不可用，稍后自动重试。',
  [ErrorCodes.TOOL_EXEC_TIMEOUT]: '工具执行超时。',
  [ErrorCodes.TOOL_PATH_INVALID]: '文件路径不合法或不在工作区内。',
  [ErrorCodes.CONFIG_FILE_MISSING]: '配置文件不存在。',
  [ErrorCodes.CONFIG_PARSE_FAIL]: '配置文件格式错误，无法解析。',
};

/** 英文覆盖层——键集合与中文一致（不多不少，防缺译）。 */
const EN: Partial<Record<ErrorCode, string>> = {
  [ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY]: 'Invalid API key. Please reconfigure it in Settings.',
  [ErrorCodes.PROVIDER_AUTH_EXPIRED]: 'Your API key has expired. Please update it.',
  [ErrorCodes.PROVIDER_AUTH_INSUFFICIENT_QUOTA]: 'Insufficient account quota. Please top up and try again.',
  [ErrorCodes.PROVIDER_NET_TIMEOUT]: 'The request timed out. Please check your network and try again.',
  [ErrorCodes.PROVIDER_NET_UNREACHABLE]: 'Unable to reach the model service. Please check your network.',
  [ErrorCodes.PROVIDER_RATE_LIMITED]: 'Too many requests. Backing off and retrying automatically.',
  [ErrorCodes.PROVIDER_DAILY_QUOTA_EXCEEDED]: 'The free model daily quota is exhausted. Switch to a paid model or wait for the next-day reset.',
  [ErrorCodes.PROVIDER_SERVER_5XX]: 'The model service is temporarily unavailable. Retrying automatically shortly.',
  [ErrorCodes.TOOL_EXEC_TIMEOUT]: 'Tool execution timed out.',
  [ErrorCodes.TOOL_PATH_INVALID]: 'Invalid file path, or the path is outside the workspace.',
  [ErrorCodes.CONFIG_FILE_MISSING]: 'Configuration file not found.',
  [ErrorCodes.CONFIG_PARSE_FAIL]: 'Malformed configuration file; unable to parse it.',
};

/** 有本地化模板的错误码集合（测试据此校验 en⊆zh 与逐字回退）。 */
export const LOCALIZED_ERROR_CODES: readonly ErrorCode[] = Object.keys(ZH) as ErrorCode[];

for (const [code, template] of Object.entries(ZH)) {
  registerMessages(SOURCE_LOCALE, { [errorI18nKey(code as ErrorCode)]: template });
}
for (const [code, template] of Object.entries(EN)) {
  registerMessages('en', { [errorI18nKey(code as ErrorCode)]: template });
}

/**
 * 取某错误码在当前语言下的用户可见消息。
 * 未收录的错误码返回 undefined，交由调用方回退到原始 message。
 */
export function userMessageForCode(code: ErrorCode): string | undefined {
  return tryT(errorI18nKey(code));
}
