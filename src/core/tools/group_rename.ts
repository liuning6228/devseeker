/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * `group_rename` —— 群改名（AC-3.4.2 / AC-11.2.2）。
 *
 * ## 为什么改名不改 threadKey
 *
 * `threadKey = group--<groupId>`，改名只更新 `threads.group_info` 中的 `name` 字段，
 * 历史消息完全不受影响（AC-3.4.2「改名不改 id」）。
 *
 * ## 系统消息
 *
 * 改名后写一条系统消息（「X 将群名改为 Y」），让时间线可追溯。
 */

import { ErrorCodes } from '../errors/index.js';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';

export interface GroupRenameArgs {
  /** 群 id（不是 threadKey）。从 `group_create` 的返回里拿。 */
  groupId: string;
  /** 新群名（不带 #） */
  newName: string;
}

export interface GroupRenameDeps {
  /**
   * 改名并写系统消息。
   *
   * @returns `null` = 失败（群不存在 / 名字非法）
   */
  onRenameGroup: (input: {
    readonly groupId: string;
    readonly newName: string;
  }) => { readonly oldName: string; readonly newName: string; readonly threadKey: string } | null;
}

const parameters = {
  type: 'object',
  properties: {
    groupId: {
      type: 'string',
      description: '群 id（来自 group_create 返回的 groupId，不是 threadKey）',
    },
    newName: {
      type: 'string',
      minLength: 1,
      maxLength: 30,
      description: '新群名（不带 # 号），如「支付联调组」',
    },
  },
  required: ['groupId', 'newName'],
  additionalProperties: false,
} as const;

export class GroupRenameTool implements ITool<GroupRenameArgs, ToolResult> {
  readonly name = 'group_rename';
  readonly description =
    'Rename an existing group chat. The threadKey and all history remain unchanged '
    + '(AC-3.4.2). A system message is automatically added to record the rename. '
    + 'Requires the groupId returned by group_create.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: GroupRenameDeps) {}

  async execute(args: GroupRenameArgs, _ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args !== 'object') {
      return { ok: false, content: 'Error: 参数必须为对象', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const groupId = typeof args.groupId === 'string' ? args.groupId.trim() : '';
    if (!groupId) {
      return { ok: false, content: 'Error: groupId 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const newName = typeof args.newName === 'string' ? args.newName.trim().replace(/^#/, '') : '';
    if (!newName) {
      return { ok: false, content: 'Error: 新群名不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (newName.length > 30) {
      return { ok: false, content: 'Error: 群名不能超过 30 个字符', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    const res = this.deps.onRenameGroup({ groupId, newName });
    if (!res) {
      return {
        ok: false,
        content: `Error: 改名失败（群 ${groupId} 不存在或名字非法）。`,
        errorCode: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      };
    }

    return {
      ok: true,
      content: [
        `<group_renamed groupId="${groupId}">`,
        `群名已从「${res.oldName}」改为「${res.newName}」。`,
        '',
        'threadKey 不变，历史消息完整保留（AC-3.4.2）。',
        `</group_renamed>`,
      ].join('\n'),
    };
  }
}
