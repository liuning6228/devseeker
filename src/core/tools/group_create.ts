/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * `group_create` —— 创建群聊（FR-3.4）。
 *
 * ## 权限
 *
 * 已在 P3 的 `COMM_TOOL_CAPABILITY` 里登记为需要 `canGroup` 能力：
 * 专家模式与团队模式的 Leader 可用，**子智能体不可用**
 * （子智能体不该自己拉群，否则会绕过 Leader 的组织权）。
 *
 * ## 为什么群由 `groupId` 而非成员列表派生 `threadKey`
 *
 * 成员会变（加人/退群），但 `threadKey` 必须稳定 —— 否则一加人历史就断了
 * （AC-3.4.2）。所以 `threadKey = group--<groupId>`，成员变化只改
 * `threads.participants`，不改 key。
 *
 * ## 为什么建群还要写一条系统消息
 *
 * AC-3.4.3 要求「群成员变更可见 X 加入群聊」。建群本身就是第一次成员确定，
 * 写一条 `X 创建了群聊，邀请了 A、B` 让时间线可追溯。
 */

import { ErrorCodes } from '../errors/index.js';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';

export interface GroupCreateArgs {
  /** 群名（不带 #，UI 会自动加） */
  name: string;
  /** 成员 agentId 列表（不含创建者，创建者自动加入） */
  members: string[];
}

export interface GroupCreateDeps {
  /**
   * 创建群并返回标识。
   *
   * @returns `null` = 创建失败（成员为空 / 名字非法 / 无团队上下文）
   */
  onCreateGroup: (input: {
    readonly name: string;
    readonly memberIds: readonly string[];
  }) => { readonly groupId: string; readonly threadKey: string; readonly memberCount: number } | null;
}

const parameters = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      description: '群名（不带 # 号），如「开发组」「支付联调」',
    },
    members: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      description: '成员 agentId 列表（不含你自己，你会自动加入）。通常传团队成员的 agentId。',
    },
  },
  required: ['name', 'members'],
  additionalProperties: false,
} as const;

export class GroupCreateTool implements ITool<GroupCreateArgs, ToolResult> {
  readonly name = 'group_create';
  readonly description =
    'Create a group chat so several agents can discuss together. '
    + 'You (the caller) join automatically; pass the other members in `members` by agentId. '
    + 'Use this when a topic needs 3+ participants — for 1:1 use send_message instead. '
    + 'The group appears in the team org view and its history is persisted.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: GroupCreateDeps) {}

  async execute(args: GroupCreateArgs, _ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args !== 'object') {
      return { ok: false, content: 'Error: 参数必须为对象', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const name = typeof args.name === 'string' ? args.name.trim().replace(/^#/, '') : '';
    if (!name) {
      return { ok: false, content: 'Error: 群名不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const members = Array.isArray(args.members)
      ? args.members.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : [];
    if (members.length === 0) {
      return {
        ok: false,
        content: 'Error: 至少需要一个成员。若只想点对点沟通，请用 send_message。',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }

    const created = this.deps.onCreateGroup({ name, memberIds: members });
    if (!created) {
      return {
        ok: false,
        content: 'Error: 建群失败（当前不在团队上下文，或成员不属于本团队）。',
        errorCode: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      };
    }

    return {
      ok: true,
      content: [
        `<group_created name="${name}" threadKey="${created.threadKey}">`,
        `群「#${name}」已创建，共 ${created.memberCount} 人。`,
        '',
        `在群里发言请用 send_message，to 填 "${created.threadKey}"（group--<groupId> 形式）；`,
        '你在群里发的任务会被逐个派发给群成员（串行执行），成员也可在群里回报结果。',
        `</group_created>`,
      ].join('\n'),
    };
  }
}
