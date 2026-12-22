/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * L0 Identity & Protocol Layer（DESIGN §M3.6 · W3.6 Cache Priority Ordering · V3 M2）
 *
 * 本层为 System Prompt 的最外层稳定前缀，**永不随会话/轮次/工具档位变化**：
 * - AI 身份声明（三段式）
 * - 思考框架（<thinking> 先思再行）
 * - 检索纪律 / 证据规则 / 失败策略 / 收敛规则（V3 新增四模块）
 * - 输出风格（效率 + 引用规约）
 * - 工具使用纪律（不含具体工具清单 —— 清单在 L1 由 registry 生成）
 * - 行为协议、重构原则、中文注释规范、记忆策略
 * - web_research 六条纪律
 * - 模型 Variant 专属后缀（M3.14.6 · 动态注入，按 modelId 选择）
 *
 * V3 变更（M2）：
 *   1. 吸收实测数据（轮次/请求 47、同参重试、未验证就结论），新增
 *      search-discipline / evidence-rules / failure-policy / convergence 四模块；
 *   2. 原手写 tool-contracts 清单移出 L0 → L1 由 `buildToolContracts()` 生成，
 *      消除「提示与真实 schema 双份真相」；L0 只留与工具集无关的使用纪律。
 *
 * 缓存边界：只要产品版本（身份文案 + 纪律模块）不变，L0 的 SHA 永远一致 →
 * Prompt Cache 的前缀命中从 L0 起算。切换 Mode / 工具档位 / Rules / Memory 都不应动到这里。
 *
 * 注意：model variant l0Suffix 是 modelId 驱动的，切换 model 会导致 L0 变化
 * 并破坏缓存前缀，但这正是期望的语义（不同模型需要不同的专属指导）。
 * 如果用户在同一会话中切换模型（罕见），缓存命中率将会降低，但正确性优先。
 */

import { WEB_RESEARCH_PROMPT_MODULE } from '../web-research.js';
import {
  AGENT_IDENTITY_MODULE,
  THINKING_FRAMEWORK_MODULE,
  SEARCH_DISCIPLINE_MODULE,
  EVIDENCE_RULES_MODULE,
  FAILURE_POLICY_MODULE,
  CONVERGENCE_MODULE,
  OUTPUT_STYLE_MODULE,
  PROGRESS_NARRATION_MODULE,
  TOOL_USE_STRATEGY_MODULE,
  GENERAL_BEHAVIOR_MODULE,
  REFACTORING_SOP_MODULE,
  I18N_COMMENTS_MODULE,
  MEMORY_POLICY_MODULE,
  SECURITY_DISCIPLINE_MODULE,
  buildAgentIdentityModule,
} from '../modules/index.js';
import { getVariantL0Suffix } from '../variants/index.js';

/**
 * L0 稳定区拼接顺序（V3 · M2）：
 *
 *   1. agent-identity         —— 三段式身份 + 角色 + 方法论
 *   2. thinking-framework     —— <thinking> 先思再行 + bug 取证五问
 *   3. search-discipline      —— 四阶段收窄漏斗 + 停止条件（V3 新增）
 *   4. evidence-rules         —— path#Lx-Ly / 未读不断言（V3 新增）
 *   5. failure-policy         —— 同参 2 次失败换策略（V3 新增）
 *   6. convergence            —— 先验证后结论（V3 新增）
 *   7. output-style           —— 输出效率 + markdown 引用
 *   8. progress-narration     —— 执行过程播报
 *   9. tool-use-strategy      —— 工具使用纪律（清单在 L1）
 *  10. general-behavior       —— 通用行为
 *  11. refactoring-sop        —— 跨文件重构原则
 *  12. i18n-comments          —— 中文注释/文档规范
 *  13. memory-policy          —— 记忆策略
 *  14. security-discipline    —— 交接前安全扫描纪律（M7-5 新增）
 *  15. [variant l0Suffix]     —— 模型专属后缀（按 modelId 注入，generic 时空）
 *  16. web-research           —— 联网纪律
 *
 * 排序原则：身份塑造 → 思考引导 → 检索/证据/失败/收敛四道纪律 → 输出风格
 * → 行为约束 → 后置策略 → 安全纪律 → 模型专属 → 联网。第 1-6 段是「塑造模型怎么想」，
 * 第 7-14 段是「约束模型怎么做」。
 */
export const BASE_L0_MODULES = [
  AGENT_IDENTITY_MODULE,
  THINKING_FRAMEWORK_MODULE,
  SEARCH_DISCIPLINE_MODULE,
  EVIDENCE_RULES_MODULE,
  FAILURE_POLICY_MODULE,
  CONVERGENCE_MODULE,
  OUTPUT_STYLE_MODULE,
  PROGRESS_NARRATION_MODULE,
  TOOL_USE_STRATEGY_MODULE,
  GENERAL_BEHAVIOR_MODULE,
  REFACTORING_SOP_MODULE,
  I18N_COMMENTS_MODULE,
  MEMORY_POLICY_MODULE,
  SECURITY_DISCIPLINE_MODULE,
];

/** 基础 L0（不含 variant 后缀和 web-research），用于测试断言 */
export const DEFAULT_SYSTEM_PROMPT = [...BASE_L0_MODULES].join('\n\n');

/**
 * L0 完整拼接：base + 可选 variant l0Suffix + web-research 模块。
 *
 * modelId 为空或 generic variant 时 l0Suffix 为空串，此时输出与前缀缓存兼容。
 */
export function buildL0Identity(modelId?: string, nickname?: string, providerType?: string): string {
  const parts = [...BASE_L0_MODULES];
  // 昵称替换身份模块（用户自定义昵称时替换默认的 "DevSeeker"）
  if (nickname && nickname !== 'DevSeeker') {
    parts[0] = buildAgentIdentityModule(nickname);
  }
  const suffix = (modelId || providerType)
    ? getVariantL0Suffix(modelId ?? '', providerType)
    : '';
  if (suffix) parts.push(suffix);
  parts.push(WEB_RESEARCH_PROMPT_MODULE);
  return parts.join('\n\n');
}
