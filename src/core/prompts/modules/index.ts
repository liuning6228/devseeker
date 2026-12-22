/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Modules 汇出（V3 · M2 重写：L0 纪律分层 + L1 工具契约生成）
 *
 * 模块清单（按注入位置）：
 *   L0 稳定区（12 个，永不变）：
 *     1. agent-identity         —— 三段式身份 + 角色 + 方法论
 *     2. thinking-framework     —— <thinking> 先思再行 + bug 取证五问
 *     3. search-discipline      —— 四阶段收窄漏斗 + 可判定的停止条件
 *     4. evidence-rules         —— 结论必须带 path#Lx-Ly，未读不断言
 *     5. failure-policy         —— 同工具同参失败 2 次必须换策略
 *     6. convergence            —— 先验证后结论，结论与证据同消息
 *     7. output-style           —— 输出效率 + markdown 引用
 *     8. progress-narration     —— 执行过程播报（里程碑简报）
 *     9. tool-use-strategy      —— 工具使用纪律（不含具体工具清单）
 *    10. general-behavior       —— 通用行为
 *    11. refactoring-sop        —— 跨文件重构原则
 *    12. i18n-comments          —— 中文注释/文档规范
 *    13. memory-policy          —— 记忆策略
 *    14. security-discipline    —— 交接前安全扫描纪律（M7-5 新增）
 *   L1 会话区（随 mode / 工具档位变化）：
 *    14. tool-contracts         —— 由 ToolRegistry schema 生成（buildToolContracts）
 *    15. mode-section           —— 当前 Mode 指令（core/modes/index.ts）
 *    16. skills-manifest        —— workspace + builtin 技能清单
 *    17. verification-protocol  —— 变更验证协议（CVW §4.4，仅 agent/debug）
 *   L2 工作区：
 *    18. rules-section / model-decision-index / memory-overview
 *   L3 附件区：
 *    19. environment / selected-codes / git-context / attachments
 *
 * 关键约束：L0 不得包含「具体工具清单」——工具档位会在 core/full 之间切换，
 * 若把清单写进 L0，要么缓存前缀天天失效，要么提示与真实 schema 漂移。
 */

export { AGENT_IDENTITY_MODULE, buildAgentIdentityModule } from './agent-identity.js';
export { THINKING_FRAMEWORK_MODULE } from './thinking-framework.js';
export { SEARCH_DISCIPLINE_MODULE } from './search-discipline.js';
export { EVIDENCE_RULES_MODULE } from './evidence-rules.js';
export { FAILURE_POLICY_MODULE } from './failure-policy.js';
export { CONVERGENCE_MODULE } from './convergence.js';
export { OUTPUT_STYLE_MODULE } from './output-style.js';
export { PROGRESS_NARRATION_MODULE } from './progress-narration.js';
export {
  TOOL_USE_STRATEGY_MODULE,
  buildToolContracts,
  type ToolContractInput,
} from './tool-contracts.js';
export { GENERAL_BEHAVIOR_MODULE } from './general-behavior.js';
export { REFACTORING_SOP_MODULE } from './refactoring-sop.js';
export { I18N_COMMENTS_MODULE } from './i18n-comments.js';
export { MEMORY_POLICY_MODULE } from './memory-policy.js';
export { HARMONYOS_ECOSYSTEM_MODULE } from './ecosystem-harmonyos.js';
export { VUE_ECOSYSTEM_MODULE } from './ecosystem-vue.js';
export { ELEMENT_PLUS_ECOSYSTEM_MODULE } from './ecosystem-element-plus.js';
export { TONGYI_ECOSYSTEM_MODULE } from './ecosystem-tongyi.js';
export { VLM_OCR_POLICY_MODULE } from './vlm-ocr-policy.js';
export { VERIFICATION_PROTOCOL_MODULE } from './verification-protocol.js';
export { SECURITY_DISCIPLINE_MODULE } from './security-discipline.js';
