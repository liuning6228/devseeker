/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队成员 AGENT.md 的模板版本与过期检测（v3.4.0）
 *
 * 背景：团队物化只在文件不存在时写入，旧团队的 AGENT.md 会永久停留在旧模板，
 * 缺少新运行时协议（如 confirm_task）却没有任何提示。这里用
 * template + template_version + template_hash 判断文件是否由当前模板生成、
 * 是否被用户手改，从而决定“自动升级”还是“提示人工处理”。
 *
 * 纯函数 + 少量文件 IO，便于单测；panel 只负责编排与提示。
 */

import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { parseAgentFile } from '../agents/parser.js';
import { renderAgentMd } from '../tools/create_agent.js';
import type { MemberAgentSpec } from './member-agent.js';

export const MEMBER_AGENT_TEMPLATE_NAME = 'devseeker-team-member';
/**
 * 生成器模板版本。
 *
 * 修改 memberAgentSystemPrompt / 工具白名单 / 生成 frontmatter 结构时建议 +1：
 * hash 仍能发现内容差异，但版本号能让提示与升级日志更清晰。
 */
export const MEMBER_AGENT_TEMPLATE_VERSION = 2;

export type MemberAgentDefinitionStatus =
  | 'missing'
  | 'current'
  | 'stale-clean'
  | 'stale-modified'
  | 'unknown'
  | 'future';

export interface MemberAgentDefinitionAudit {
  readonly agentName: string;
  readonly filePath: string;
  readonly status: MemberAgentDefinitionStatus;
  /** 文件里记录的模板版本（无标记时缺省） */
  readonly version?: number;
  /** 文件里记录的模板标识（无标记时缺省） */
  readonly template?: string;
  /** 面向 Leader/用户的一句话说明 */
  readonly message: string;
  /** 内容可安全重写：missing / stale-clean / 无标记但语义一致 */
  readonly autoUpgradable: boolean;
  /** 需要人工决定：手改、无法识别的旧文件 */
  readonly needsAttention: boolean;
}

export function memberAgentDefinitionPath(root: string, agentName: string): string {
  return path.join(root, '.devseeker', 'agents', agentName, 'AGENT.md');
}

function canonicalDefinitionPayload(input: {
  description: string;
  tools: readonly string[];
  maxTurns?: number;
  body: string;
}): string {
  return JSON.stringify({
    description: input.description,
    tools: [...input.tools],
    maxTurns: input.maxTurns ?? null,
    body: input.body.trim(),
  });
}

/** 对生成内容做稳定指纹；用户改 body/description/tools/maxTurns 都会失配。 */
export function hashMemberAgentDefinition(spec: MemberAgentSpec): string {
  return hashMemberAgentSemantics({
    description: spec.description,
    tools: spec.tools,
    ...(spec.maxTurns !== undefined ? { maxTurns: spec.maxTurns } : {}),
    body: spec.systemPrompt,
  });
}

/** 对“文件里实际存在的内容”做同一口径的指纹。 */
export function hashMemberAgentSemantics(input: {
  description: string;
  tools: readonly string[];
  maxTurns?: number;
  body: string;
}): string {
  return createHash('sha256').update(canonicalDefinitionPayload(input), 'utf8').digest('hex');
}

export function renderMemberAgentDefinition(spec: MemberAgentSpec): string {
  return renderAgentMd({
    description: spec.description,
    tools: spec.tools,
    ...(spec.maxTurns !== undefined ? { maxTurns: spec.maxTurns } : {}),
    body: spec.systemPrompt,
    template: {
      name: MEMBER_AGENT_TEMPLATE_NAME,
      version: MEMBER_AGENT_TEMPLATE_VERSION,
      hash: hashMemberAgentDefinition(spec),
    },
  });
}

/** 文件内容与当前 spec 的语义是否一致（忽略模板标记字段）。 */
export function memberAgentDefinitionMatchesSpec(
  spec: MemberAgentSpec,
  raw: string,
): boolean {
  const { agent } = parseAgentFile(memberAgentDefinitionPath('/spec', spec.agentName), raw);
  if (!agent) return false;
  const tools = agent.toolNames ?? [];
  return agent.description === spec.description
    && tools.join(',') === spec.tools.join(',')
    && agent.maxTurns === spec.maxTurns
    && agent.systemPrompt === spec.systemPrompt.trim();
}

/**
 * 读取并判定成员 AGENT.md 状态。
 *
 * 判定顺序：
 * 1. 无文件 → missing（可生成）
 * 2. 无模板标记：语义与当前 spec 一致 → current（可补标记）；否则 unknown
 * 3. 有模板标记但文件内容与记录 hash 失配 → stale-modified（不覆盖）
 * 4. 版本更高 → future（不降级）
 * 5. 未被手改但模板版本/内容与当前 spec 不同 → stale-clean（可自动升级）
 */
export function inspectMemberAgentDefinition(input: {
  root: string;
  spec: MemberAgentSpec;
}): MemberAgentDefinitionAudit {
  const filePath = memberAgentDefinitionPath(input.root, input.spec.agentName);
  let raw: string;
  try {
    raw = fsSync.readFileSync(filePath, 'utf8');
  } catch {
    return {
      agentName: input.spec.agentName,
      filePath,
      status: 'missing',
      message: '成员定义不存在，需要物化',
      autoUpgradable: true,
      needsAttention: false,
    };
  }

  const parsed = parseAgentFile(filePath, raw);
  if (!parsed.agent) {
    return {
      agentName: input.spec.agentName,
      filePath,
      status: 'unknown',
      message: `AGENT.md 无法解析：${parsed.error ?? '未知原因'}`,
      autoUpgradable: false,
      needsAttention: true,
    };
  }
  const agent = parsed.agent;
  const template = agent.template;

  if (!template || template.name !== MEMBER_AGENT_TEMPLATE_NAME) {
    if (memberAgentDefinitionMatchesSpec(input.spec, raw)) {
      return {
        agentName: input.spec.agentName,
        filePath,
        status: 'current',
        message: '无模板标记，但内容与当前模板一致（可补写版本标记）',
        autoUpgradable: true,
        needsAttention: false,
      };
    }
    return {
      agentName: input.spec.agentName,
      filePath,
      status: 'unknown',
      message: '无模板标记，可能是旧版本生成或用户手改，无法判断是否过期',
      autoUpgradable: false,
      needsAttention: true,
    };
  }

  if (!template.hash || template.version === undefined) {
    return {
      agentName: input.spec.agentName,
      filePath,
      status: 'unknown',
      ...(template.version !== undefined ? { version: template.version } : {}),
      template: template.name,
      message: '模板标记缺少版本号或指纹，无法判断新旧',
      autoUpgradable: false,
      needsAttention: true,
    };
  }

  const expectedHash = hashMemberAgentDefinition(input.spec);
  const fileHash = hashMemberAgentSemantics({
    description: agent.description,
    tools: agent.toolNames ?? [],
    ...(agent.maxTurns !== undefined ? { maxTurns: agent.maxTurns } : {}),
    body: agent.systemPrompt,
  });
  // 文件实际内容与“生成时记录的指纹”不一致 → 用户手改/被其他工具改过
  if (template.hash !== fileHash) {
    return {
      agentName: input.spec.agentName,
      filePath,
      status: 'stale-modified',
      version: template.version,
      template: template.name,
      message: 'AGENT.md 内容与生成时记录的指纹不一致（可能被手改）',
      autoUpgradable: false,
      needsAttention: true,
    };
  }

  if (template.version > MEMBER_AGENT_TEMPLATE_VERSION) {
    return {
      agentName: input.spec.agentName,
      filePath,
      status: 'future',
      version: template.version,
      template: template.name,
      message: `AGENT.md 模板版本 v${template.version} 高于当前 v${MEMBER_AGENT_TEMPLATE_VERSION}，保留不降级`,
      autoUpgradable: false,
      needsAttention: false,
    };
  }

  // 文件未被手改，但生成它的模板内容与当前 spec 不同 → 可安全升级
  if (template.version < MEMBER_AGENT_TEMPLATE_VERSION || template.hash !== expectedHash) {
    return {
      agentName: input.spec.agentName,
      filePath,
      status: 'stale-clean',
      version: template.version,
      template: template.name,
      message: `AGENT.md 模板为 v${template.version}，可自动升级到 v${MEMBER_AGENT_TEMPLATE_VERSION}`,
      autoUpgradable: true,
      needsAttention: false,
    };
  }

  return {
    agentName: input.spec.agentName,
    filePath,
    status: 'current',
    version: template.version,
    template: template.name,
    message: 'AGENT.md 为当前模板版本',
    autoUpgradable: false,
    needsAttention: false,
  };
}

/** 写入（或刷新）成员定义；调用方负责决定是否允许覆盖手改。 */
export function writeMemberAgentDefinition(
  root: string,
  spec: MemberAgentSpec,
): { filePath: string; content: string } {
  const filePath = memberAgentDefinitionPath(root, spec.agentName);
  const content = renderMemberAgentDefinition(spec);
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
  fsSync.writeFileSync(filePath, content, 'utf8');
  return { filePath, content };
}
