/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 消息历史管理
 *
 * 策略（MVP 最简）：
 * - system 消息锚定在首位（缓存友好，DESIGN §M1.7）
 * - 其后追加 user / assistant / tool 消息，按时间顺序
 * - 工具调用配对：assistant.toolCalls[i] 必须紧跟同 toolCallId 的 tool 消息
 *
 * 后续迭代（M10）：滑动窗口 / 摘要 / 附件分流。
 */

import type { Message, ToolCall } from '../../providers/types.js';

export class MessageHistory {
  private readonly messages: Message[] = [];

  constructor(systemPrompt?: string) {
    if (systemPrompt) {
      this.messages.push({ role: 'system', content: systemPrompt });
    }
  }

  /**
   * M1-C · 当前 user 轮次数（不含 system）。
   * 用于判断是否值得把早前轮次替换为摘要。
   */
  turnCount(): number {
    let n = 0;
    for (const m of this.messages) if (m.role === 'user') n++;
    return n;
  }

  /**
   * M1-C · 把最旧的轮次整体替换为一条摘要消息（取代旧 MAX_TURNS=20 硬截断）。
   *
   * 旧行为：第 21 轮到来时直接把第 1 轮 splice 掉，模型完全不知道早期做过什么，
   * 长任务会反复重读同一批文件。
   * 新行为：保留最近 keepTurns 轮，把更早的轮次折叠成一条「已摘要」提示，
   * 模型至少知道“早前发生了什么”。
   *
   * @returns 实际丢弃（被折叠）的轮次数；0 表示未发生替换。
   */
  replaceOldestTurnsWithSummary(summary: string, keepTurns = 4): number {
    const sysEnd = this.messages[0]?.role === 'system' ? 1 : 0;
    const userIndices: number[] = [];
    for (let i = sysEnd; i < this.messages.length; i++) {
      if (this.messages[i].role === 'user') userIndices.push(i);
    }
    const keep = Math.max(1, keepTurns);
    if (userIndices.length <= keep) return 0;
    const cutIdx = userIndices[userIndices.length - keep];
    const droppedTurns = userIndices.length - keep;
    const summaryMsg: Message = {
      role: 'user',
      content: `[早前轮次已摘要] 以下为 ${droppedTurns} 个较早轮次的摘要，原始细节已被压缩；如需重看某处文件，请重新用 read_file 按行范围读取。\n\n${summary}`,
      _compacted: true,
    };
    this.messages.splice(sysEnd, cutIdx - sysEnd, summaryMsg);
    return droppedTurns;
  }

  /**
   * v3.6.1 · 用已压缩的消息整体替换历史。
   * 原始消息由调用方先写入 compaction checkpoint，保证可审计/回放。
   */
  replaceAll(messages: readonly Message[]): void {
    this.messages.splice(0, this.messages.length, ...messages.map((m) => ({ ...m })));
  }

  addSystem(content: string): void {
    // 仅当还没有 system 时允许插入到首位
    if (this.messages[0]?.role === 'system') {
      this.messages[0] = { role: 'system', content };
    } else {
      this.messages.unshift({ role: 'system', content });
    }
  }

  /**
   * 在现有 system prompt 末尾追加内容（不覆盖）。
   * 用于动态注入编辑上下文（§8.15.1）等运行时信息。
   * 若无 system 消息则创建一条。
   */
  addSystemSuffix(suffix: string): void {
    if (this.messages[0]?.role === 'system') {
      this.messages[0] = {
        ...this.messages[0],
        content: this.messages[0].content + '\n' + suffix,
      };
    } else {
      this.messages.unshift({ role: 'system', content: suffix });
    }
  }

  /**
   * 追加一条 user 消息。
   * @param text 用户文本（必填；仅图消息也需传空串或简短说明）
   * @param images 可选 image DataURL（`data:image/png;base64,...`）数组；
   *               非空时 content 会组装成 `ContentPart[]`（text + image_url...）
   *               → Provider 层/router 会据此路由到 vision 模型（W7c）
   */
  addUser(text: string, images?: readonly string[]): void {
    if (!images || images.length === 0) {
      this.messages.push({ role: 'user', content: text });
    } else {
      const parts: NonNullable<Message['content']> = [];
      if (text && text.length > 0) parts.push({ type: 'text', text });
      for (const url of images) {
        parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      }
      this.messages.push({ role: 'user', content: parts });
    }
  }

  addAssistant(options: { content: string; toolCalls?: ToolCall[]; reasoningContent?: string }): void {
    this.messages.push({
      role: 'assistant',
      content: options.content,
      ...(options.toolCalls && options.toolCalls.length > 0 ? { toolCalls: options.toolCalls } : {}),
      ...(options.reasoningContent ? { reasoningContent: options.reasoningContent } : {}),
    });
  }

  addToolResult(toolCallId: string, content: string, name?: string): void {
    this.messages.push({
      role: 'tool',
      toolCallId,
      content,
      ...(name ? { name } : {}),
    });
  }

  /**
   * 在最后一条 tool role 消息的 content 末尾追加文本。
   * 用于编辑后 LSP Diagnostics 注入（§8.13）与编辑上下文注入（M7-0）。
   *
   * @returns 是否成功挂载。false = 历史里没有任何 tool 消息，
   *          调用方必须自行退化并计数（M7-0 要求"不允许静默"）。
   */
  appendToLastToolResult(appendix: string): boolean {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'tool') {
        (m as { content: string }).content += appendix;
        return true;
      }
    }
    return false;
  }

  /**
   * M3.8 · 运行时提醒注入（Runtime Reminder Injector）：
   * 追加到最后一条 user/tool 消息的末尾（对齐设计文档"user message / 工具结果末尾"）。
   * - 纯文本消息 → 追加到 content 字符串尾部；
   * - 带图 user 消息（content 为 ContentPart[]）→ 追加为末尾 text part（不改变消息条数）；
   * - 全部不匹配时（极端情况）退化为追加一条合成 user 消息。
   */
  appendReminder(text: string): void {
    if (!text) return;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== 'user' && m.role !== 'tool') continue;
      if (typeof m.content === 'string') {
        (m as { content: string }).content += `\n\n${text}`;
        return;
      }
      if (m.role === 'user' && Array.isArray(m.content)) {
        (m.content as Array<{ type: 'text'; text: string }>).push({ type: 'text', text: `\n\n${text}` });
        return;
      }
    }
    this.messages.push({ role: 'user', content: text });
  }

  /** 返回副本（防止外部修改） */
  snapshot(): Message[] {
    return this.messages.map((m) => ({ ...m }));
  }

  /**
   * 批量恢复消息（session 加载用）。
   * - system 消息若出现在非首位，按原顺序保留（外部负责合法性）
   * - 不去重；调用方保证干净输入
   * - W15.6b: 自动清理不完整的 tool_calls 配对（SSE 断裂残留）
   * - v2.6: 同时清理“孤儿 tool 消息”（中断快照可能只落库了并行调用中的一条结果）
   */
  restore(messages: Message[]): void {
    // 保留原 system，清其余
    const hasExistingSystem = this.messages[0]?.role === 'system';
    const existingSystem = hasExistingSystem ? this.messages[0] : undefined;
    this.messages.length = 0;
    // 若恢复的消息自带 system 就用新的；否则沿用原 system
    const firstIsSystem = messages[0]?.role === 'system';
    if (!firstIsSystem && existingSystem) {
      this.messages.push(existingSystem);
    }

    // W15.6b: 收集已有 tool 回复的 toolCallId
    const answeredToolIds = new Set<string>();
    for (const m of messages) {
      if (m.role === 'tool' && m.toolCallId) {
        answeredToolIds.add(m.toolCallId);
      }
    }

    // v2.6 · 被保留下来的 assistant.toolCalls 声明。第二条循环据此丢弃孤儿 tool 消息：
    // 中断快照可能停在“并行两个调用、只落库了一条结果”，此时 assistant.toolCalls 被
    // 整体剥离，剩下的 tool 消息没有声明者，原样发给 Provider 会 400。
    const declaredIds = new Set<string>();
    const kept: Message[] = [];

    for (const m of messages) {
      // W15.6b: assistant 有 toolCalls 但部分缺少 tool 回复 → 去掉 toolCalls
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        const unanswered = m.toolCalls.filter((tc) => !answeredToolIds.has(tc.id));
        if (unanswered.length > 0) {
          // 有未回复的 tool_call → 移除 toolCalls，只保留文本
          const { toolCalls, ...rest } = m;
          kept.push(rest);
          continue;
        }
        for (const tc of m.toolCalls) declaredIds.add(tc.id);
      }
      kept.push({ ...m });
    }

    for (const m of kept) {
      // v2.6: 没有 assistant 声明的 tool 结果一律丢弃（否则 Provider 报 tool 消息无配对）
      if (m.role === 'tool' && m.toolCallId && !declaredIds.has(m.toolCallId)) continue;
      this.messages.push(m);
    }
  }

  /** 不含 system 的消息条数（checkpoint 等只需要计数时避免 snapshot 克隆） */
  nonSystemCount(): number {
    let n = 0;
    for (const m of this.messages) {
      if (m.role !== 'system') n++;
    }
    return n;
  }

  size(): number {
    return this.messages.length;
  }

  clear(preserveSystem = true): void {
    if (preserveSystem && this.messages[0]?.role === 'system') {
      const sys = this.messages[0];
      this.messages.length = 0;
      this.messages.push(sys);
    } else {
      this.messages.length = 0;
    }
  }

  /**
   * 清理末尾不完整的 assistant + tool_calls 配对。
   * 场景：SSE 断裂后 BAD_REQUEST 重试前，末尾 assistant 有 toolCalls 但缺少对应 tool 回复。
   * 必须在注入续写 user 消息前调用，否则 API 会因配对不完整返回 400。
   */
  cleanupTrailingIncompleteToolCalls(): void {
    // 收集所有 tool 回复的 toolCallId
    const answeredToolIds = new Set<string>();
    for (const m of this.messages) {
      if (m.role === 'tool' && m.toolCallId) {
        answeredToolIds.add(m.toolCallId);
      }
    }
    // 从末尾向前清理不完整的 assistant.toolCalls
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        const unanswered = m.toolCalls.filter((tc) => !answeredToolIds.has(tc.id));
        if (unanswered.length > 0) {
          // 移除 toolCalls，只保留文本内容
          const { toolCalls, ...rest } = m;
          this.messages[i] = rest;
        }
        // 只处理最末尾的 assistant，处理完即停止
        break;
      }
      // 遇到 tool 消息继续向前找对应的 assistant
      if (m.role === 'tool') continue;
      // 遇到 user 消息停止（说明前面的配对是完整的）
      break;
    }
  }

  /**
   * P0-6: 移除历史末尾的 assistant 消息。
   * 用于 SSE 断裂重试场景——清除本轮不完整的 assistant 消息，
   * 让 LLM 重新生成（而非注入伪消息"请继续"污染历史）。
   * 如果末尾是 tool 消息，也一并移除（因为 tool 回复对应的 assistant 已被移除）。
   */
  removeTrailingAssistant(): void {
    // 从末尾向前，移除连续的 tool 消息 + assistant 消息
    while (this.messages.length > 0) {
      const last = this.messages[this.messages.length - 1];
      if (last.role === 'tool') {
        this.messages.pop();
        continue;
      }
      if (last.role === 'assistant') {
        this.messages.pop();
        // 移除 assistant 后停止（不移除更前面的 user/system）
        break;
      }
      // 遇到 user/system 停止
      break;
    }
  }
}
