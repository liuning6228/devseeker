/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-08 · 自动只读 Review 的纯文本构建（从 TaskLoop 拆出，便于单测与复用）。
 */

export interface AutoReviewPromptInput {
  taskGoal: string;
  changedFiles: readonly string[];
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/** 构建给 reviewer 子代理的任务提示 */
export function buildAutoReviewPrompt(input: AutoReviewPromptInput): string {
  const taskGoal = clip(oneLine(input.taskGoal), 400);
  const changed = input.changedFiles.slice(0, 20);
  return [
    '你是只读代码审查员，请审查本次任务变更，不要修改任何文件。',
    taskGoal ? `任务目标：${taskGoal}` : '',
    `变更文件（${input.changedFiles.length}）：${changed.join(', ')}`,
    '先查看本次变更的 diff（可用只读 git_diff / git_status；非 git 工作区请读取上述文件），',
    '请读取变更文件及必要上下文，重点检查：正确性/边界条件、安全风险、测试覆盖、与现有约定一致性。',
    '输出格式：结论（LGTM / 需修复）+ Blocking / Warning / Nit 列表；每条引用 `path#Lline`。',
  ].filter(Boolean).join('\n');
}

/** 构建注入主 loop 下一轮的 review 结果消息 */
export function formatAutoReviewMessage(report: string, maxChars = 6000): string {
  return [
    '[Auto Review] 只读审查子代理对本次变更的审查结果如下。请处理其中的 Blocking 问题；若结论为 LGTM 可简短确认后收尾：',
    '<auto_review>',
    clip(report.trim(), maxChars),
    '</auto_review>',
  ].join('\n');
}
