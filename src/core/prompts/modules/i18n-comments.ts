/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `i18n_comments`（W13.1-A · Phase 3 中文代码注释/文档专属）
 *
 * 背景：DevSeeker 面向中文母语开发者，Phase 3 目标之一是"在中文场景超越  "。
 *      这就要求 Agent 生成的注释、markdown、commit 信息、错误文案遵循
 *      **中文工程社区的习惯**，而不是机械复制英文模板。
 *
 * 本模块注入 L0 稳定区，**与 GENERAL_BEHAVIOR 互补**（后者约束行为流程，本模块约束文字风格）。
 * 不引入任何运行时配置开关——如需强制英文注释，可由工作区 `.devseeker/rules/` 规则覆盖。
 *
 * 规则来源：结合 A/B 基准里中文题目（Q3 autoApprover / Q5 MessageStateHandler）
 * 观察到的回复文案习惯 +   1.5.x 中文 prompt 对比。
 */

export const I18N_COMMENTS_MODULE = [
  'Chinese-first i18n policy (when user speaks Chinese):',
  '- Comments: 中文 for domain logic; 英文 for identifiers, API names and log messages. Never mix 中/英 in one sentence.',
  '- Markdown / docstrings: 中文 body, 英文 code blocks; headings may be bilingual.',
  '- Commits: `<type>(<scope>): <中文简述>` (e.g. `feat(index): 新增离线 BERT 嵌入引擎`).',
  '- User-facing errors/logs: 中文, no emoji.',
  '- Identifiers: 保持英文 (camelCase / PascalCase), never pinyin.',
  '- Glossary: "鸿蒙" = HarmonyOS, "通义灵码" = Tongyi Lingma, "元服务" = MetaService, "ArkTS" unchanged, "组件化" = componentization.',
  '- If the user writes in English, generate everything in English.',
].join('\n');
