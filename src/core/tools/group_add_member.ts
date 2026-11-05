/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * `group_add_member` —— 往已有群聊加人（AC-3.3.1 / AC-3.4.3）。
 *
 * ## 为什么不复用 `group_create`
 *
 * `group_create` 的语义是「新建一个群」，它生成新 `groupId` → 新 `threadKey`
 * → 历史从零开始。用它来「加人」会把老群的历史丢掉。
 *
 * ## 私聊转群
 *
 * AC-3.3.1 要求「2 人线程加入第 3 人 → 转群形态，历史不迁移」。
 * 这个工具只处理**已有群**；私聊转群需要单独的 `promoteToGroup`
 * （因为 `threadKey` 前缀要从 `dm--` 变成 `group--`，而历史在新 key 下读不到）。
 *
 * **当前不实现私聊转群**：那是数据迁移，代价远高于收益，
 * 且用户可以通过「建群 + 重新说一遍」达到同样效果。
 */

import { ErrorCodes } from '../errors/index.js';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';

export interface GroupAddMemberArgs {
  /** 群 id（不是 threadKey）。从 `group_create` 的返回里拿。 */
  groupId: string;
  /** 要加入的 agentId 列表 */
  members: string[];
}

export interface GroupAddMemberDeps {
  /**
   * 往群加成员并写系统消息。
   *
   * @returns `null` = 失败（群不存在 / 成员不属于本团队 / 全部已在群里）
   */
  onAddMembers: (input: {
    readonly groupId: string;
    readonly memberIds: readonly string[];
  }) => {
    readonly added: readonly string[];
    readonly memberCount: number;
  } | null;
}

const parameters = {
  type: 'object',
  properties: {
    groupId: {
      type: 'string',
      description: '群 id（来自 group_create 返回的 groupId，不是 threadKey）',
    },
    members: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      description: '要加入群的 agentId 列表',
    },
  },
  required: ['groupId', 'members'],
  additionalProperties: false,
} as const;

export class GroupAddMemberTool implements ITool<GroupAddMemberArgs, ToolResult> {
  readonly name = 'group_add_member';
  readonly description =
    'Add agents to an existing group chat. Use this instead of creating a new group '
    + 'when the topic already has a group — the new members immediately see the whole '
    + 'history. Requires the groupId returned by group_create.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: GroupAddMemberDeps) {}

  async execute(args: GroupAddMemberArgs, _ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args !== 'object') {
      return { ok: false, content: 'Error: 参数必须为对象', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const groupId = typeof args.groupId === 'string' ? args.groupId.trim() : '';
    if (!groupId) {
      return { ok: false, content: 'Error: groupId 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const members = Array.isArray(args.members)
      ? args.members.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : [];
    if (members.length === 0) {
      return { ok: false, content: 'Error: members 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    const res = this.deps.onAddMembers({ groupId, memberIds: members });
    if (!res) {
      return {
        ok: false,
        content: `Error: 加人失败（群 ${groupId} 不存在，或成员不属于本团队，或都已在群里）。`,
        errorCode: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      };
    }

    return {
      ok: true,
      content: [
        `<group_members_added groupId="${groupId}">`,
        `已加入 ${res.added.length} 人，群现有 ${res.memberCount} 人。`,
        '',
        '新成员可以看到群里的全部历史消息。',
        `</group_members_added>`,
      ].join('\n'),
    };
  }
}
