/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildMemberAgentSpecs, type MemberAgentSpec } from '../../src/core/collab/member-agent.js';
import {
  MEMBER_AGENT_TEMPLATE_VERSION,
  hashMemberAgentDefinition,
  inspectMemberAgentDefinition,
  memberAgentDefinitionPath,
  writeMemberAgentDefinition,
} from '../../src/core/collab/member-agent-definition.js';
import { renderAgentMd } from '../../src/core/tools/create_agent.js';

const MEMBER = {
  name: 'Agent-1',
  role: '门禁与迁移治理',
  duty: '结清上游漂移',
  reason: '需要独立复核',
};

describe('member-agent-definition', () => {
  let root: string;
  let spec: MemberAgentSpec;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'member-agent-def-'));
    spec = buildMemberAgentSpecs({ members: [MEMBER] }, 'DraftPort', 'teamabc')[0]!;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeRaw(content: string): string {
    const file = memberAgentDefinitionPath(root, spec.agentName);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
    return file;
  }

  it('missing → autoUpgradable', () => {
    const audit = inspectMemberAgentDefinition({ root, spec });
    expect(audit.status).toBe('missing');
    expect(audit.autoUpgradable).toBe(true);
    expect(audit.needsAttention).toBe(false);
  });

  it('write → current', () => {
    writeMemberAgentDefinition(root, spec);
    const audit = inspectMemberAgentDefinition({ root, spec });
    expect(audit.status).toBe('current');
    expect(audit.version).toBe(MEMBER_AGENT_TEMPLATE_VERSION);
    expect(audit.template).toBe('devseeker-team-member');
    expect(audit.needsAttention).toBe(false);
  });

  it('旧版本但内容未改 → stale-clean（可自动升级）', () => {
    writeMemberAgentDefinition(root, spec);
    const file = memberAgentDefinitionPath(root, spec.agentName);
    const raw = readFileSync(file, 'utf8')
      .replace(/template_version:\s*\d+/, 'template_version: 0');
    writeRaw(raw);
    const audit = inspectMemberAgentDefinition({ root, spec });
    expect(audit.status).toBe('stale-clean');
    expect(audit.autoUpgradable).toBe(true);
    expect(audit.needsAttention).toBe(false);
  });

  it('body 被手改 → stale-modified（不覆盖）', () => {
    writeMemberAgentDefinition(root, spec);
    const file = memberAgentDefinitionPath(root, spec.agentName);
    writeRaw(readFileSync(file, 'utf8') + '\n用户补充：只读我负责的目录。\n');
    const audit = inspectMemberAgentDefinition({ root, spec });
    expect(audit.status).toBe('stale-modified');
    expect(audit.autoUpgradable).toBe(false);
    expect(audit.needsAttention).toBe(true);
  });

  it('无模板标记但语义一致 → current（可补标记）', () => {
    // 旧版本生成的文件没有 template_* 字段
    writeRaw(renderAgentMd({
      description: spec.description,
      tools: spec.tools,
      body: spec.systemPrompt,
    }));
    const audit = inspectMemberAgentDefinition({ root, spec });
    expect(audit.status).toBe('current');
    expect(audit.autoUpgradable).toBe(true);
    expect(audit.needsAttention).toBe(false);
  });

  it('无模板标记且内容不同 → unknown（提示人工处理）', () => {
    writeRaw(renderAgentMd({
      description: spec.description,
      tools: spec.tools,
      body: `${spec.systemPrompt}\n手写差异`,
    }));
    const audit = inspectMemberAgentDefinition({ root, spec });
    expect(audit.status).toBe('unknown');
    expect(audit.autoUpgradable).toBe(false);
    expect(audit.needsAttention).toBe(true);
  });

  it('模板版本更高 → future（不降级）', () => {
    writeMemberAgentDefinition(root, spec);
    const file = memberAgentDefinitionPath(root, spec.agentName);
    writeRaw(readFileSync(file, 'utf8')
      .replace(/template_version:\s*\d+/, `template_version: ${MEMBER_AGENT_TEMPLATE_VERSION + 1}`));
    const audit = inspectMemberAgentDefinition({ root, spec });
    expect(audit.status).toBe('future');
    expect(audit.autoUpgradable).toBe(false);
  });

  it('hash 随 scope/prompt 变化而变化', () => {
    const other: MemberAgentSpec = {
      ...spec,
      systemPrompt: `${spec.systemPrompt}\n范围变化`,
    };
    expect(hashMemberAgentDefinition(spec)).not.toBe(hashMemberAgentDefinition(other));
  });
});
