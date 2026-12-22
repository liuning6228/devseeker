/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-7 · 错误消息 i18n catalog 白盒测试（src/core/errors/user-messages.ts + AgentError）
 *
 * 锁死迁移契约（治 C8 的"错误卡片随语言切换"）：
 * - 默认语言（zh-cn）下 toUserMessage() 必须与迁移前 DEFAULT_USER_MESSAGES 逐字一致；
 * - 未收录错误码仍回退原始 message（行为不变）；显式 userMessage 优先；
 * - 切英文后同码输出英文（不含 CJK）；
 * - catalog 完整性：每个本地化码都同时有 zh 与 en 槽位（en 键集合 ⊆ zh 键集合）。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { AgentError } from '../../src/core/errors/AgentError';
import { ErrorCodes } from '../../src/core/errors/codes';
import {
  userMessageForCode,
  errorI18nKey,
  LOCALIZED_ERROR_CODES,
} from '../../src/core/errors/user-messages';
import { setLocale, getLocale, peek } from '../../src/infra/i18n';

const CJK = /[\u4e00-\u9fff]/;

/** 迁移前 DEFAULT_USER_MESSAGES 的逐字快照（zh 回退不得漂移的基准）。 */
const LEGACY_ZH: Record<string, string> = {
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

let prevLocale: string;
beforeAll(() => {
  prevLocale = getLocale();
  setLocale('zh-cn');
});
afterAll(() => {
  setLocale(prevLocale);
});

describe('catalog · zh 逐字回退（迁移零变化）', () => {
  it('12 个码收录齐全', () => {
    expect(LOCALIZED_ERROR_CODES).toHaveLength(12);
  });

  it('默认语言下 toUserMessage() 与迁移前逐字一致', () => {
    for (const code of LOCALIZED_ERROR_CODES) {
      const err = new AgentError({ code, message: 'raw technical message' });
      expect(err.toUserMessage(), `zh 漂移: ${code}`).toBe(LEGACY_ZH[code]);
    }
  });

  it('每个码 zh 槽位都命中含 CJK 的模板', () => {
    for (const code of LOCALIZED_ERROR_CODES) {
      expect(userMessageForCode(code)).toMatch(CJK);
    }
  });
});

describe('AgentError · 回退优先级', () => {
  it('显式 userMessage 优先于 catalog', () => {
    const err = new AgentError({
      code: ErrorCodes.PROVIDER_NET_TIMEOUT,
      message: 'boom',
      userMessage: '自定义提示',
    });
    expect(err.toUserMessage()).toBe('自定义提示');
  });

  it('未收录错误码回退到原始 message', () => {
    const err = new AgentError({ code: ErrorCodes.INTERNAL_UNKNOWN, message: 'internal detail' });
    expect(err.toUserMessage()).toBe('internal detail');
  });
});

describe('catalog · 英文覆盖 + 完整性', () => {
  it('切英文后同码输出英文（无 CJK）', () => {
    setLocale('en');
    for (const code of LOCALIZED_ERROR_CODES) {
      const msg = userMessageForCode(code)!;
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toMatch(CJK);
    }
    const err = new AgentError({ code: ErrorCodes.TOOL_PATH_INVALID, message: 'raw' });
    expect(err.toUserMessage()).toBe('Invalid file path, or the path is outside the workspace.');
    setLocale('zh-cn');
  });

  it('en 键集合 == zh 键集合（每个本地化码都有双语槽位，防缺译）', () => {
    for (const code of LOCALIZED_ERROR_CODES) {
      const slot = peek(errorI18nKey(code));
      expect(slot?.['zh-cn'], `缺 zh: ${code}`).toBeTruthy();
      expect(slot?.en, `缺 en: ${code}`).toBeTruthy();
    }
  });
});
