/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队成员 System Prompt 组装（v2.8.3）
 *
 * 背景：团队成员不是「只读子代理」，而是**专家模式成员**。此前它们只拿到物化时
 * 手写的 AGENT.md（职责/写作域/沟通），缺少主智能体那套 L0 身份协议、L1 工具契约
 * 与技能清单、L2 规则与记忆——导致成员不认识项目规则、不知道有哪些 skill，能力
 * 面与「专家模式」不一致。
 *
 * 本模块把共享层（L0/L1/L2/L3）与成员身份段拼在一起：
 *   [L0 身份协议][L1 mode + 工具契约 + skills][L2 规则 + 记忆][L3 environment]
 *   ---
 *   [AGENT.md：团队身份 / 职责 / 写作域 / 沟通 / 回报格式]
 *
 * 纯函数：输入即快照，不读磁盘（由 Panel 在派发时采集），便于单测。
 */

import { PromptBuilder } from '../prompts/index.js';
import type { Skill } from '../skills/types.js';
import type { Rule } from '../rules/types.js';
import type { MemoryRecord } from '../memory/types.js';

export interface MemberSystemPromptInput {
  /** AGENT.md 的成员身份段（团队/职责/写作域/沟通/回报格式） */
  memberPrompt: string;
  skills: readonly Skill[];
  selectedRules: readonly Rule[];
  allRules: readonly Rule[];
  memories: readonly MemoryRecord[];
  /** 成员实际可用工具生成的契约清单（已按成员工具白名单过滤） */
  toolContracts?: string;
  nickname?: string;
  modelId?: string;
  /** L3 environment 块（工作区/平台信息），与主智能体一致 */
  environmentBlock?: string;
}

/**
 * 组装成员提示词。
 *
 * 注意：L1 的 mode 段固定为 `agent`——成员是「可写专家」的执行身份，
 * 真正的写边界由 writeScope + scope-guard 在工具层强制，不靠提示词声明。
 */
export function composeMemberSystemPrompt(input: MemberSystemPromptInput): string {
  const { full } = PromptBuilder.build({
    mode: 'agent',
    skills: input.skills,
    selectedRules: input.selectedRules,
    allRules: input.allRules,
    memories: input.memories,
    ...(input.toolContracts ? { toolContracts: input.toolContracts } : {}),
    ...(input.nickname ? { nickname: input.nickname } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(input.environmentBlock
      ? { attachments: { environment: input.environmentBlock } }
      : {}),
  });
  const member = input.memberPrompt.trim();
  return member ? `${full}\n\n---\n\n${member}` : full;
}
