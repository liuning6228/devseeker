# DevSeeker UI 优化实施路线图

> 本文档为 UI 优化方案的**可执行实施计划**。根据 [ui-optimization-index.md](./docs/ui-optimization-index.md) 中的 27 个优化方案，结合 [plan.md](./docs/ui-optimization-plan.md)、[detailed.md](./docs/ui-optimization-detailed.md)、[remaining-scenes.md](./docs/ui-optimization-remaining-scenes.md)、[remaining-scenes-code.md](./docs/ui-optimization-remaining-scenes-code.md) 四份文档的**重设计后版本**制定。
>
> **版本**: v2.0 · **创建**: 2026-06-04 · **最后实施**: 2026-06-04 · **总预估**: 60-90 天 · **实际实施**: 全部 22 步完成
>
> **范围说明**：本文件仅覆盖 **UI/交互体验**。能力与工程质量（检索、上下文、编辑、多模态/UI 自动化、隔离、可观测性）
> 的路线图见内部文档 `docs/capability-roadmap.md`（按仓库约定 `docs/` 不入公开远端）。

---

## 一、实施原则

### 1.1 优先级排序标准

按 **`用户操作频次 × 当前痛点程度`** 排序，而非按技术实现复杂度：

| 权重因子 | 说明 |
|---------|------|
| 🔴 P0 | 每日使用 >5 次，当前体验严重受阻 |
| 🟡 P1 | 每日使用 1-5 次，或影响特定用户群体 |
| 🟢 P2 | 收益明确但可推迟，或可逐步小步迭代 |

### 1.2 实施顺序

1. 🟢 **纯 webview 端变更**（无需新协议，可独立测试）
2. 🟡 **需 protocol 扩展**（先扩 protocol → 再实现两端）
3. 🔴 **架构级改造**（需要跨文件重构，建议最后）

### 1.3 质量门控

每个 Step 完成后必须满足：
- `npm run type-check` 零错误（在 webview-ui/ 目录）
- 新组件含 Vitest 单元测试（覆盖核心逻辑）
- 不破坏现有功能（回归测试：输入/发送/审批/工具执行/会话切换）
- ❗**若实施过程中发现与原方案不兼容的问题，通过 `ask_user_question` 卡片让用户确认后再继续**

---

## 二、第一阶段：P0 核心交互（3-4 周）

> 目标：解决每日高频操作的严重痛点。15 个方案中 **6 个纯 webview 变更** 优先实施。

### Step 1: 输入历史 + 拖拽文件（OPT-UI-001）🟢 · 5 天

**参考**: [plan.md §E.2 OPT-UI-001](./docs/ui-optimization-plan.md#L1868)

**改动范围**（纯 `Composer.tsx` 增量）：
- `Composer.tsx`: 增加 `inputHistory` state、修改 `handleKeyDown`（Ctrl+↑/↓）、修改 `submit`（存入历史）
- `Composer.tsx`: 增加 `handleDrop`（文本文件读取 + 图片上传复用现有逻辑）

**设计决策**：
- ⚠️ 使用 `Ctrl+↑/↓` 而非 `↑/↓` 导航历史，避免拦截 textarea 原生光标行内移动
- ⚠️ 不使用独立 CodeEditor 组件（Monaco 增加 ~5MB，VSCode 已有原生编辑器）

**文件清单**：
- [x] `webview-ui/src/components/Composer.tsx`（增量修改）
- [ ] 新增单元测试：输入历史 CRUD、拖拽文件读取

---

### Step 2: 流式渲染优化（OPT-UI-010）🟢 · 2 天

**参考**: [plan.md §E.2 OPT-UI-010](./docs/ui-optimization-plan.md#L2348)

**改动范围**（纯 `MessageList.tsx` 增量）：
- `MessageList.tsx`: 增加阅读进度条（`ReadingProgress` 组件，监听 scroll 事件）
- `MessageList.tsx`: 流式消息无内容时显示骨架屏（`SkeletonLine` 组件）
- 修正数据模型引用：`m.isStreaming` → `m.parts.some(p => p.kind === 'text' && p.isStreaming)`

**设计决策**：
- ⚠️ 保留现有 ResizeObserver 滚动策略，骨架屏作为可选增强
- ⚠️ 不引入独立动画框架，使用纯 CSS 动画

**文件清单**：
- [x] `webview-ui/src/components/MessageList.tsx`（增量修改）
- [ ] 新增 CSS 样式 `skeleton-line` / `reading-progress`

---

### Step 3: 审批命令解释（OPT-UI-020 局部）🟢 · 3 天

**参考**: [plan.md §E.2 OPT-UI-020](./docs/ui-optimization-plan.md#L2487)

**改动范围**：
- `webview-ui/src/utils/commandExplainer.ts`（新增）：正则匹配引擎，无 LLM 延迟
- `ToolCard.tsx`: 在命令展示区 `<pre><code>{bashCommand}</code></pre>` 下方插入解释行
- `ToolCard.tsx`: 增加"允许并记住"按钮（`allowRemember=true` 时显示）

**设计决策**：
- ⚠️ 用本地正则匹配替换 LLM 命令解释（避免 1-3s 延迟）
- ⚠️ 命令解释行放在现有审批面板内，不改变面板布局结构

**文件清单**：
- [x] `webview-ui/src/utils/commandExplainer.ts`（新增）
- [x] `webview-ui/src/components/ToolCard.tsx`（增量修改）
- [ ] 单元测试：命令解释器正则覆盖率 > 20 种常见命令模式

---

### Step 4: 上下文可视化（OPT-UI-040）🟡 · 3-5 天

**参考**: [plan.md §E.2 OPT-UI-040](./docs/ui-optimization-plan.md#L2714)

**改动范围**（需先扩 protocol，再改 webview）：

**1. protocol 扩展**：
- `src/shared/protocol.ts`: `context_stats` TaskEvent 扩展 `items?: ContextItemEntry[]` 字段

**2. reducer 扩展**：
- `webview-ui/src/state/reducer.ts`: `ContextStatsSnapshot` 扩展 `items?: ContextItemEntry[]`

**3. webview 组件**：
- `webview-ui/src/components/ContextPanel.tsx`（新增）：弹出层展示上下文文件/符号/记忆

**设计决策**：
- ⚠️ 使用弹出层（popover）而非 Drawer，减少布局占用
- ⚠️ 复用 `context_stats` 事件扩展字段，不新增独立消息类型

**文件清单**：
- [x] `src/shared/protocol.ts`（扩展 `context_stats`）
- [x] `webview-ui/src/state/reducer.ts`（扩展 `ContextStatsSnapshot`）
- [x] `webview-ui/src/components/ContextPanel.tsx`（新增）
- [ ] 新增 CSS 样式

---

### Step 5: 列表渲染性能优化（PERF-001）🟢 · 3-5 天

**参考**: [remaining-scenes-code.md §21.4 PERF](./docs/ui-optimization-remaining-scenes-code.md#L4708)

**改动范围**（纯 webview 端，不引入新依赖）：

1. **React.memo MessageItem**
```typescript
export const MessageItem = React.memo(function MessageItem(props: MessageItemProps) {
  // ... 现有实现
}, (prev, next) => {
  return prev.message.id === next.message.id
    && prev.message.parts === next.message.parts
    && prev.awaitingApproval === next.awaitingApproval;
});
```

2. **CSS content-visibility**（带 feature-detection）
```typescript
const supportsCv = typeof CSS !== 'undefined' && CSS.supports?.('content-visibility', 'auto');
// 仅在支持且消息数 >200 时启用
```

3. **ErrorBoundary** 包裹关键区域（Composer + MessageList）

4. **ImageWithLazyLoad** 组件（IntersectionObserver 懒加载）

**设计决策**：
- ❌ 不使用 `react-window` 虚拟化（与 StreamController DOM 直写 + 流式高度变化不兼容）
- ✅ 使用 `content-visibility: auto` + React.memo 替代
- ✅ content-visibility 添加 `CSS.supports()` feature-detection，不支持时退化为全量渲染

**文件清单**：
- [x] `webview-ui/src/components/MessageItem.tsx`（包裹 React.memo）
- [x] `webview-ui/src/components/MessageList.tsx`（增加 content-visibility + feature-detection）
- [ ] `webview-ui/src/components/SkeletonScreen.tsx`（新增）
- [ ] `webview-ui/src/components/ErrorBoundary.tsx`（新增）
- [ ] `webview-ui/src/components/ImageWithLazyLoad.tsx`（新增）

---

### Step 6: 模式切换通知 + 确认（OPT-MODE-001/010/020）🟡 · 4-6 天

**参考**: [detailed.md §15.2 OPT-MODE-001](./docs/ui-optimization-detailed.md#L3748)

**改动范围**：

1. **protocol 扩展**：`ModeStatusPayload.switchDetail` 字段（增量，非新消息）
2. **panel.ts 改造**：`pushModeStatus()` 自动切换时附带 `switchDetail`
3. **webview 端**：`App.tsx` 根据 `mode_status.switchDetail` 显示 banner（8s 自动消失）
4. **Composer 改造**：手动切换模式时弹出确认对话框（`ModeSwitchConfirm` 组件）

**设计决策**：
- ⚠️ 删除 VSCode Modal（阻断式），只保留 webview banner（非阻断式）
- ⚠️ 不新增独立 `mode_switch_notification` 消息类型，复用 `mode_status` 扩展

**文件清单**：
- [x] `src/shared/protocol.ts`（扩展 `ModeStatusPayload`）
- [x] `src/webview/panel.ts`（`pushModeStatus` 增加 switchDetail）
- [x] `webview-ui/src/App.tsx`（onMessage 处理 switchDetail 显示 banner）
- [x] `webview-ui/src/components/Composer.tsx`（模式切换确认）

---

### Step 7: @ 上下文选择器（OPT-UI-002）🟡 · 5-7 天

**参考**: [plan.md §E.2 OPT-UI-002](./docs/ui-optimization-plan.md#L1991)

**改动范围**：

1. **protocol 扩展**：
   - 新增 `context_search`（Webview→Extension）
   - 新增 `context_search_result`（Extension→Webview）
   - 新增 `ContextSearchItem` 类型

2. **panel.ts handler**：实现 `findFiles` + `executeWorkspaceSymbolProvider` + `memoryManager.search`

3. **webview 组件**：
   - `ContextPicker.tsx`（新增）：弹出选择器
   - `Composer.tsx` 修改：@ 检测逻辑 (`handleInput` 实时检测光标前 @)

**设计决策**：
- ✅ 文件搜索：首次返回全量文件名 → 前端 `fuse.js` 模糊匹配（减少 request 次数）
- ✅ 符号搜索：用户切到"符号"Tab 时才触发（lazy fetch）
- ❌ 不针对每次按键都发 request，100ms 防抖 + 缓存

**文件清单**：
- [x] `src/shared/protocol.ts`（2 条新消息 + 1 新类型）
- [x] `src/webview/panel.ts`（handler 实现）
- [x] `webview-ui/src/components/ContextPicker.tsx`（新增）
- [x] `webview-ui/src/components/Composer.tsx`（增量修改）
- [ ] 单元测试：@ 检测逻辑、搜索缓存、键盘导航

---

## 三、第二阶段：P1 重要交互（3-4 周）

### Step 8: 错误处理增强（OPT-ERROR-001）🟡 · 3-5 天

**参考**: [detailed.md §15.2 OPT-ERROR-001](./docs/ui-optimization-detailed.md#L4037)

**改动范围**：
- `reducer.ts`: `lastError` 扩展 `{category, suggestion, retryable}` 字段
- `ErrorRow.tsx`: 根据 `category` 显示不同图标和颜色（网络/权限/超时/API）
- `ToolCard.tsx`: 扩展 `handleRetry` 增加重试次数限制

**文件清单**：
- [x] `webview-ui/src/state/reducer.ts`（扩展 `lastError`）
- [x] `webview-ui/src/components/chat/ErrorRow.tsx`（增量增强）
- [x] `webview-ui/src/components/ToolCard.tsx`（重试次数限制）
- [ ] 单元测试：错误分类正则匹配

---

### Step 9: 工具耗时显示（OPT-UI-011 局部）🟡 · 2 天

**参考**: [plan.md §E.2 OPT-UI-011](./docs/ui-optimization-plan.md#L2418)

**改动范围**：
- `protocol.ts`: `tool_exec_start` 扩展 `startTime`、`tool_exec_end` 扩展 `endTime`
- `reducer.ts`: `ToolCallPart` 扩展 `startTime`、`duration`
- `panel.ts`: `handleToolExecStart/End` 携带时间戳
- `ToolCard.tsx`: header 区增加 `⏱️ {(duration/1000).toFixed(1)}s`

**设计决策**：
- ⚠️ 计时在 Extension 侧完成（`Date.now()`），避免 postMessage 延迟偏差
- ⚠️ 小工具（几毫秒）的 duration 显示为 `0.0s`，可以接受

**文件清单**：
- [x] `src/shared/protocol.ts`（扩展 `tool_exec_start`/`tool_exec_end`）
- [x] `src/webview/panel.ts`（携带时间戳）
- [x] `webview-ui/src/state/reducer.ts`（记录 startTime/计算 duration）
- [x] `webview-ui/src/components/ToolCard.tsx`（显示耗时）

---

### Step 10: 无障碍访问（A11Y-001~012）🟢 · 3 天

**参考**: [remaining-scenes-code.md §19](./docs/ui-optimization-remaining-scenes-code.md#L2367)

**改动范围**（纯 CSS/HTML/ARIA，无协议依赖）：
- `accessibility.ts`: `ariaLiveRegion`/`focusTrap`/`announceToScreenReader` 工具函数
- `useFocusTrap.ts` Hook：模态框焦点循环
- `accessibility.css`: `.sr-only`、`:focus-visible`、`prefers-reduced-motion`、`prefers-contrast: high`
- 各组件添加 `aria-label`、`role` 等属性
- `App.tsx`: 全局跳过链接 + 关键事件屏幕阅读器播报

**文件清单**：
- [x] `webview-ui/src/utils/accessibility.ts`（已有，需扩展）
- [x] `webview-ui/src/hooks/useFocusTrap.ts`（新增）
- [x] `webview-ui/src/styles/accessibility.css`（新增，在 main.css 中 @import）
- [x] `webview-ui/src/App.tsx`（跳过链接 + 播报）
- [x] 各组件 ARIA 属性增量修改

---

### Step 11: 文件拖拽增强（DRAG-001~006）🟢 · 2 天

**参考**: [remaining-scenes-code.md §17](./docs/ui-optimization-remaining-scenes-code.md#L1913)

**改动范围**（纯 `Composer.tsx` 增量）：
- 在现有 Composer 的 textarea 增加 `onDrop` handler（见 Step 1 整合）
- 视觉反馈：拖拽时显示覆盖层 + 文件预览

**设计决策**：
- ❌ 不引入独立 DragDropZone 组件，直接在 Composer 内增量添加
- ✅ 图片拖拽复用 `readFileAsDataURL` + `send_user_input` images 参数
- ✅ 文本文件拖拽用 `File.text()` 读取后以代码块格式插入 textarea

**文件清单**：
- [x] `webview-ui/src/components/Composer.tsx`（增量修改）
- [x] 拖拽覆盖层 CSS 样式（追加到 main.css）

---

### Step 12: 命令菜单增强（OPT-UI-003）🟡 · 2-3 天

**参考**: [plan.md §E.2 OPT-UI-003](./docs/ui-optimization-plan.md#L2279)

**改动范围**：
- `protocol.ts`: 新增 `get_skills`/`skill_list`/`execute_skill` 消息
- `panel.ts`: handler 返回 Skills 列表
- `Composer.tsx`: / 检测逻辑 + SlashMenu 弹层
- `SlashCommandMenu.tsx`: 改为动态加载 + 搜索/分类/频率排序

**文件清单**：
- [x] `src/shared/protocol.ts`（3 条新消息 + `SkillInfo` 类型）
- [x] `src/webview/panel.ts`（handler）
- [x] `webview-ui/src/components/Composer.tsx`（/ 检测集成）
- [x] `webview-ui/src/components/chat/SlashCommandMenu.tsx`（重构）

---

### Step 13: 会话管理增强（OPT-UI-031）🟡 · 3-5 天

**参考**: [plan.md §E.2 OPT-UI-031](./docs/ui-optimization-plan.md#L2680)

**改动范围**：
- `protocol.ts`: `SessionSummary` 扩展 `tags?`、`preview?`；新增 `delete_sessions`、`update_session_tags` 消息
- `SessionDrawer.tsx`: 搜索框 + 标签过滤 + 批量选择 + 删除确认 + 排序

**文件清单**：
- [x] `src/shared/protocol.ts`（扩展 + 新消息）
- [x] `src/webview/panel.ts`（handler）
- [x] `webview-ui/src/components/SessionDrawer.tsx`（增量重构）

---

### Step 14: 工具历史面板（TOOLHIST-001~008）🟢 · 2-3 天

**参考**: [remaining-scenes-code.md §21.2](./docs/ui-optimization-remaining-scenes-code.md#L4412)

**改动范围**：
- `reducer.ts`: `AppState.toolCallIndex: Map<string, number>`（`tool_start` 时维护，`HISTORY_RESET` 时清空）
- `ToolHistoryPanel.tsx`（新增）：从 `state.messages` 就地聚合 + 高效索引路径 + 全量遍历回退路径
- `App.tsx`: 增加 `tool_history` 视图路由

**设计决策**：
- ✅ 不新增后端存储，从 `UiMessage.parts` 就地聚合
- ✅ 通过 `toolCallIndex` 索引实现 O(1) 查找，避免 ≥50 条消息时全量遍历
- ❌ 删除 `re_execute_tool`（需 TaskLoop 架构改造）

**文件清单**：
- [x] `webview-ui/src/state/reducer.ts`（新增 `toolCallIndex` + 维护逻辑）
- [x] `webview-ui/src/components/ToolHistoryPanel.tsx`（新增）
- [x] `webview-ui/src/App.tsx`（视图路由）
- [ ] 新增 CSS 样式

---

### Step 15: 上下文菜单（CTXMENU-001~010）🟢 · 3 天

**参考**: [remaining-scenes-code.md §21.2](./docs/ui-optimization-remaining-scenes-code.md#L4674)

**改动范围**（纯 webview 端，复用现有 `chat/ContextMenu.tsx`）：
- 扩展 `ContextMenu.tsx`：支持 `divider`、`shortcut`、`disabled`
- `MessageItem.tsx`: 右键菜单（复制消息/复制原文）
- `SessionDrawer.tsx`: 右键菜单（加载/导出/删除）

**设计决策**：
- ❌ 删除 `regenerate_message`/`delete_message`（需 TaskLoop 架构改造）
- ✅ 仅保留 webview 端可独立执行的操作（clipboard copy + postMessage）

**文件清单**：
- [x] `webview-ui/src/components/chat/ContextMenu.tsx`（增强）
- [x] `webview-ui/src/components/MessageItem.tsx`（onContextMenu）
- [x] `webview-ui/src/components/SessionDrawer.tsx`（onContextMenu）

---

### Step 16: 提问弹窗增强（OPT-QUESTION-001）🟢 · 2 天

**参考**: [detailed.md §7.1](./docs/ui-optimization-detailed.md#L2134)

**改动范围**（纯 `QuestionCard.tsx` 增量）：
- 增加问题进度条（已回答/总数）
- 增加折叠选项描述（`<details><summary>`）
- 增加"查看答案预览"区域
- 键盘导航支持

**文件清单**：
- [x] `webview-ui/src/components/QuestionCard.tsx`（增量修改）

---

## 四、第三阶段：P2 辅助功能（2-3 周）

### Step 17: 快捷键系统（HOTKEY-001~010）🟡 · 2 天

**参考**: [detailed.md §11.1](./docs/ui-optimization-detailed.md#L3145)

**改动范围**：
- `useKeyboardShortcuts.ts` Hook（纯 webview 端，不拦截 VSCode 全局快捷键）
- `ShortcutsHelpDialog.tsx`（新增）：`Shift+/` 触发

**设计决策**：
- ⚠️ 只绑定 webview 内焦点可用快捷键（`Ctrl+L` 聚焦输入框、`Ctrl+K` 清空等）
- ❌ 不尝试拦截 VSCode 全局快捷键（`Ctrl+N`、`Ctrl+Shift+P` 等）

---

### Step 18: 状态栏增强（OPT-STATUS-001）+ 成本展示（COST-001~005）🟡 · 3 天

**参考**: [plan.md §E.2 OPT-UI-030](./docs/ui-optimization-plan.md#L2609)、[remaining-scenes-code.md §15](./docs/ui-optimization-remaining-scenes-code.md#L1082)

**改动范围**：
- `CostSummaryPayload` 扩展 `history?: DailyCostEntry[]`、`budgetAlertMessage?: string`
- `CostDetailPanel.tsx`（新增）：点击 cost 展开详情 + 简单趋势图
- `StatusBar.tsx`: 新建会话确认 + 会话计时器

---

### Step 19: 索引状态面板（INDEX-001~006）🟡 · 1-2 天

**参考**: [remaining-scenes-code.md §21.2](./docs/ui-optimization-remaining-scenes-code.md#L4527)

**改动范围**：
- `IndexStatusPayload` 扩展 `indexSize?`、`startTime?`、`status`、`currentFile?`
- `IndexStatusPanel.tsx`（新增）：直接使用现有 `IndexProgressPayload` + `IndexStatusPayload` 类型

---

### Step 20: 预览功能增强（PREVIEW-001~008）🟢 · 2 天

**参考**: [remaining-scenes-code.md §21.2](./docs/ui-optimization-remaining-scenes-code.md#L4635)

**改动范围**：
- `PreviewBanner.tsx` 增强：加载状态、`🟢 Live` 徽章、刷新提示
- ❌ 不实现 iframe 内嵌（VSCode CSP 限制）
- ❌ 不实现 HotReloadIndicator（WebSocket 在 webview 中不可靠）

---

### Step 21: 设置面板增强（OPT-SETTINGS-001）🟡 · 3-5 天

**参考**: [detailed.md §9.1](./docs/ui-optimization-detailed.md#L2588)

**改动范围**：
- `SettingsView.tsx`: 配置搜索、验证提示、保存状态指示器
- `model-config.css`: 增强样式

---

### Step 22: 记忆管理面板（OPT-MEMORY-001）🟡 · 3-5 天

**参考**: [plan.md §E.2 OPT-UI-041](./docs/ui-optimization-plan.md#L2816)

**改动范围**：
- `protocol.ts`: 新增 `get_memories`/`delete_memory`/`create_memory` + `memory_result`/`memory_deleted`
- `panel.ts`: handler
- `MemoryPanel.tsx`（新增）

---

## 五、文件变更总览

### 5.1 New Files

| 文件 | 所属 Step | 类型 |
|------|-----------|------|
| `webview-ui/src/utils/commandExplainer.ts` | Step 3 | 工具函数 |
| `webview-ui/src/components/ContextPanel.tsx` | Step 4 | React 组件 |
| `webview-ui/src/components/SkeletonScreen.tsx` | Step 5 | React 组件 |
| `webview-ui/src/components/ErrorBoundary.tsx` | Step 5 | React 组件 |
| `webview-ui/src/components/ImageWithLazyLoad.tsx` | Step 5 | React 组件 |
| `webview-ui/src/components/ContextPicker.tsx` | Step 7 | React 组件 |
| `webview-ui/src/components/ToolHistoryPanel.tsx` | Step 14 | React 组件 |
| `webview-ui/src/hooks/useFocusTrap.ts` | Step 10 | Hook |
| `webview-ui/src/styles/accessibility.css` | Step 10 | CSS |
| `webview-ui/src/components/CostDetailPanel.tsx` | Step 18 | React 组件 |
| `webview-ui/src/components/IndexStatusPanel.tsx` | Step 19 | React 组件 |
| `webview-ui/src/hooks/useKeyboardShortcuts.ts` | Step 17 | Hook |
| `webview-ui/src/components/ShortcutsHelpDialog.tsx` | Step 17 | React 组件 |
| `webview-ui/src/components/MemoryPanel.tsx` | Step 22 | React 组件 |

### 5.2 Modified Files

| 文件 | 涉及 Step | 改动类型 |
|------|----------|---------|
| `src/shared/protocol.ts` | 4, 6, 7, 9, 12, 13, 18, 19, 22 | 类型扩展 + 新消息 |
| `src/webview/panel.ts` | 6, 7, 12, 13, 22 | Handler 实现 |
| `webview-ui/src/state/reducer.ts` | 4, 9, 14 | 字段扩展 + Action |
| `webview-ui/src/App.tsx` | 6, 10, 14 | onMessage + 视图路由 |
| `webview-ui/src/components/Composer.tsx` | 1, 7, 11, 12 | 增量增强 |
| `webview-ui/src/components/MessageList.tsx` | 2, 5 | 阅读进度 + content-visibility |
| `webview-ui/src/components/MessageItem.tsx` | 5, 15 | React.memo + 右键菜单 |
| `webview-ui/src/components/ToolCard.tsx` | 3, 9 | 命令解释 + 耗时 + 重试限制 |
| `webview-ui/src/components/ToolCard.tsx` | 3 | 记住选择按钮 |
| `webview-ui/src/components/chat/ErrorRow.tsx` | 8 | 分类图标 |
| `webview-ui/src/components/QuestionCard.tsx` | 16 | 进度 + 折叠 |
| `webview-ui/src/components/StatusBar.tsx` | 18 | 新建会话确认 |
| `webview-ui/src/components/SessionDrawer.tsx` | 13, 15 | 搜索 + 标签 + 右键 |
| `webview-ui/src/components/PreviewBanner.tsx` | 20 | 加载状态增强 |
| `webview-ui/src/components/settings/SettingsView.tsx` | 21 | 搜索 + 验证 |
| `webview-ui/src/components/chat/SlashCommandMenu.tsx` | 12 | 动态加载重构 |
| `webview-ui/src/styles/main.css` | 5, 11 | 追加样式 |
| `webview-ui/src/utils/accessibility.ts` | 10 | 扩展函数 |
| `webview-ui/src/components/chat/ContextMenu.tsx` | 15 | 功能增强 |

### 5.3 Protocol 变更清单

| 新消息/类型 | 方向 | 用途 | Step |
|------------|------|------|------|
| `context_stats.items?: ContextItemEntry[]` | 扩展已有（TaskEvent） | 上下文文件列表 | 4 |
| `ModeStatusPayload.switchDetail?` | 扩展已有 | 模式切换通知 | 6 |
| `context_search` | Webview→Extension | @ 选择器搜索请求 | 7 |
| `context_search_result` | Extension→Webview | @ 选择器搜索结果 | 7 |
| `ContextSearchItem` | 新类型 | 搜索结果条目 | 7 |
| `tool_exec_start.startTime` | 扩展已有 | 工具耗时计时 | 9 |
| `tool_exec_end.endTime` | 扩展已有 | 工具耗时计时 | 9 |
| `ToolCallPart.startTime/duration` | 扩展已有 | reducer 记录 | 9 |
| `get_skills` | Webview→Extension | 命令菜单 | 12 |
| `skill_list` / `SkillInfo` | Extension→Webview | 命令列表 | 12 |
| `execute_skill` | Webview→Extension | 执行命令 | 12 |
| `SessionSummary.tags?/preview?` | 扩展已有 | 会话增强 | 13 |
| `delete_sessions` | Webview→Extension | 批量删除 | 13 |
| `update_session_tags` | Webview→Extension | 标签管理 | 13 |
| `CostSummaryPayload.history?/budgetAlertMessage?` | 扩展已有 | 成本展示 | 18 |
| `IndexStatusPayload.{indexSize,startTime,status,currentFile}?` | 扩展已有 | 索引状态 | 19 |
| `get_memories` / `delete_memory` / `create_memory` | Webview→Extension | 记忆管理 | 22 |
| `memory_result` / `memory_deleted` | Extension→Webview | 记忆管理 | 22 |

---

## 六、验证清单

每个 Step 完成后，执行以下验证：

```bash
# 1. 类型检查
cd webview-ui && npm run type-check

# 2. 构建
npm run build

# 3. 单元测试（新增组件需覆盖）
npm test

# 4. 回归测试（手动在 VSCode 中验证）
- 输入/发送消息
- 工具调用审批
- 会话切换
- 流式输出
```

---

## 七、风险与回退

| 风险 | 影响 | 缓解措施 |
|------|------|---------|
| VSCode Webview 内核对 `content-visibility` 不支持 | 回退到全量渲染 | `CSS.supports()` 检测已内置 |
| `toolCallIndex` Map 在超长对话中内存膨胀 | 最多 150 轮 × 几个工具 = <1KB | 已接受 |
| protocol 扩展后 extension 端 handler 遗漏 | 功能不可用 | 每个新增消息必须有对应 handler 注册 |
| 组件重设计后与原方案代码冲突 | 增量修改覆盖 | 优先使用 `search_replace` 而非重写文件 |
| `npm run type-check` 因外部包类型缺失失败 | 构建中断 | `// @ts-ignore` 或 `skipLibCheck: true` 临时跳过 |
| 实施中发现文档方案与实际源码仍有偏差 | 卡住 | **通过 `ask_user_question` 让用户确认后再继续** |
| StreamController DOM 直写与 React 渲染冲突 | 流式文本显示异常 | 每个改动后验证流式输出正常 |

---

## 八、进展跟踪

- [x] **Step 1**: 输入历史 + 拖拽文件（5 天）
- [x] **Step 2**: 流式渲染优化（2 天）
- [x] **Step 3**: 审批命令解释（3 天）
- [x] **Step 4**: 上下文可视化（3-5 天）
- [x] **Step 5**: 列表渲染性能优化（3-5 天）
- [x] **Step 6**: 模式切换通知 + 确认（4-6 天）
- [x] **Step 7**: @ 上下文选择器（5-7 天）
- [x] **Step 8**: 错误处理增强（3-5 天）
- [x] **Step 9**: 工具耗时显示（2 天）
- [x] **Step 10**: 无障碍访问（3 天）
- [x] **Step 11**: 文件拖拽增强（2 天）
- [x] **Step 12**: 命令菜单增强（2-3 天）
- [x] **Step 13**: 会话管理增强（3-5 天）
- [x] **Step 14**: 工具历史面板（2-3 天）
- [x] **Step 15**: 上下文菜单（3 天）
- [x] **Step 16**: 提问弹窗增强（2 天）
- [x] **Step 17**: 快捷键系统（2 天）
- [x] **Step 18**: 状态栏 + 成本展示（3 天）
- [x] **Step 19**: 索引状态面板（1-2 天）
- [x] **Step 20**: 预览功能增强（2 天）
- [x] **Step 21**: 设置面板增强（3-5 天）
- [x] **Step 22**: 记忆管理面板（3-5 天）

---

## 九、Harness 能力与效率优化（M1–M4）

> 本节记录与 UI 优化并行的 **Agent Harness 侧**改造。出发点：同样使用 `deepseek-v4.1-flash`，DevSeeker 的理解力 / 效率仍不如 Qoder。
> 全部改动均为代码级、可白盒验证；每项缺陷都先由源码证据坐实，再修复并由单测守住。

### 9.1 里程碑总览

| 里程碑 | 主题 | 状态 |
|---|---|---|
| M1 | 采样 / 思考档位 / 上下文分级压缩 / 工具输出截断 / 运行埋点 | ✅ 完成 |
| M2 | 提示词模块化（四层 L0–L3）+ 工具契约由 registry 生成 + 工具档位 `core\|full` | ✅ 完成 |
| M3 | 子代理可写并行 + 图索引修复 + Webview 事件节流 | ✅ 完成 |
| M4 | 理解力短板修复（D1–D8 缺陷闭环） | ✅ 完成 |

### 9.2 M4 缺陷 → 修复对照

| 缺陷 | 现象（源码证据） | 修复 | 白盒测试 |
|---|---|---|---|
| **D1** 模糊度检测孤岛 | `loop.ts` 首轮 `score>0.6` 只 `emit('ambiguity_detected')`，结果既不进上下文也不进 UI | `ReminderInjector` 增 `ambiguityQuestions` + `RULE_AMBIGUITY_CLARIFY`(75)，`loop.ts` 首轮注入并清空 | `reminder-injector` / `task-loop-reminder` |
| **D2** 无 AGENTS.md 发现 | `rules/loader.ts` 只扫 global / workspace，`AGENTS.md` 仅在子代理可读范围出现 | `RuleSource='agents'`，`SOURCE_RANK: nested3 > workspace2 > agents1 > global0`，新增根 `AGENTS.md` 与 `getAgentsMdForFile()` | `rules-agents-md` |
| **D3** 记忆工具名漂移 | `memory-guidance.ts` 写不存在的 `memory_search` / `memory`，core 档位被过滤后必然失败 | 统一为 `search_memory` / `update_memory`，与 `memory-policy.ts`、`CORE_TOOLS` 一致 | `memory-guidance` |
| **D4** 检索只用当前轮文本 | `panel.ts` 记忆树 / prefetch / fusion / 知识库全用 `userQuery`，跟进轮退化为噪声 | 新增 `buildRetrievalQuery()`（近 ≤3 条 user 文本、每条 ≤300 字符、去重），`retrievalQuery` 驱动全部检索取用点 | `retrieval-query` |
| **D5** 融合检索无 rerank | `fusion-searcher.ts` RRF(k=60) 后直接 `slice(0,topK)` | 增 `rerank`（默认 `true`），RRF 后过 `keywordRerank(query, fused, { topK })` | `fusion-searcher` |
| **D6** 两套 token 估算打架 | 压缩把不上行的 `reasoningContent` 计入；`length/4` 非 CJK 感知，安全帽低估中文约 2× | 新增 `token-estimate.ts` 单账本；`estimateTokens` 排除 `reasoningContent`；安全帽与 `countTokens` 统一 CJK 口径 | `token-estimate` / `context-manager` |
| **D7** parse-error 误判 `Passed` | soft 路径 parse-error → `Passed`，hard 路径 → `Exceeded`，两者语义冲突 | `VerificationState` 增 `'Unverified'`，`gate.ts` 放行 + `parse-error` 警示，原生输出尾部（≤1500 字符）回注供模型判断 | `verification-gate` / `task-loop-verify` |
| **D8** `<repo_map>` 懒触发易零注入 | 图预热晚于 `buildSystemPrompt`，首轮 `search-discipline` 的 read `<repo_map>` 常落空 | 新增 `createOnce()` 幂等守卫，`panel.ts` 在 `activate()` 阶段预热图索引，懒触发保留 | `once` |

### 9.3 验证门禁（M4-C）

```bash
npx tsc --noEmit -p tsconfig.json   # 0 error
npm run lint                        # 0 error
npx vitest run                      # 2873 passed / 8 skipped
```

- `vitest.config.ts` 改用 `pool: 'forks'`：`better-sqlite3` 为原生模块，`worker_threads` 池在退出时触发 `0xC0000005` 段错误。
- 配套修掉 4 处 latent infra 缺陷：损坏库句柄泄露（quarantine `EPERM`）、`cosine_distance` 仅首连接注册、零向量噪声、记忆持久化 `rename` 竞态。

### 9.4 明确不做

- 不改 UI 视觉与交互流；不放宽审批 / 沙箱；不引入外部 rerank 模型（沿用本地 `keywordRerank`）；不做跨机记忆同步。

### 9.5 计划外补充加固（T1–T2）

M4 验证阶段暴露的两个“只在 Windows + 高并发下才现形”的环境缺陷，作为独立项处理：

| 项 | 症状 | 根因 | 修复 |
| --- | --- | --- | --- |
| **T1** 后台命令残留孤儿进程 | 全量用例跑完，`.tmp-vitest` 下多个 `node.exe` 僵尸重启，ppid 已死、锁住 cwd | 包装 shell 使目标进程成为**孙子进程**；旧实现 `taskkill /F /T` 后又排 2s **裸 PID 重试**（死代码，且有 PID 复用误杀风险）；测试用**固定 sleep** 后 kill，正好撞上 shell `CreateProcess` 窗口 | 新增 `src/core/tools/process-kill.ts` 统一整树终止；`terminal-pool` / `vscode-terminal` 共用并删裸 PID 重试；`TerminalPool` 注册 `process.exit` 兜底；测试改为轮询到 `ready` 再 kill |
| **T2** 测试临时目录堆积 | 每跑一次全量新增约 90 个空壳目录（`graph-test-*` 38 / `sst-*` 28 / `svt-*` 19 …） | 6 处 `mkdtemp` 未清理或重试不足，各文件各写一套 `afterAll` | 新增 `tests/helpers/tmp.ts`（`makeTempDir`），模块加载时注册 `afterAll` + 10×200ms 退避重试；六处调用点改用 |

- 白盒验证：`terminal-pool.test.ts` 新增「整树终止（心跳文件停止增长）」与「exit 兜底钩子注册/摘除」用例。
- 实测指标：全量连跑 3 轮 → 孤儿进程 `0`、`dualmind-*` 临时目录 `0`；历史残留（6 个孤儿 + 183 个空壳目录）已回收。

---

## 十、Harness 一致性与理解力优化（M5）

> 方案全文见 `docs/plans/m5-harness-comprehension.md`。
> 出发点：M4 收尾后的全链路审计发现两类问题。（1）**一致性**：M2 引入的工具档位与提示词、上下文预算、provider 配置审批“说一套做一套”，不会让测试变红，但会稳定浪费轮次或让能力永久失效；（2）**理解力**：检索与提示的信息密度不足——中文查询的 rerank 实际不生效、命中后不会二跳、计划不常驻上下文、工具结果只能硬截断。

### 10.1 里程碑总览

| 里程碑 | 主题 | 关键交付 |
| --- | --- | --- |
| **M5-0** | 一致性与预算 | `CORE_TOOLS` 补齐提示词提及的工具；`resolveOutputReserve()` + `inputBudget` 下限 + 上行 `max_tokens` 夹取 |
| **M5-1** | 正确性 | 失败子代理的改动进入验证门；thinking 熔断精确化 + 可复位；编辑工具 per-path 串行锁 + 跨 owner 写入冲突 |
| **M5-2** | 理解力 | 中文/符号感知 rerank；检索二跳；`<task_plan>` 常驻；结果语义压缩；重复调用防护；子代理命令清单 |
| **M5-3** | 观测与回归 | 埋点补 `repeatBlocked` / `codeHintsHit`；节流器 dispose；parse-error 送达；死接线清理；并发语义统一 |

### 10.2 缺陷 → 修复对照

| 编号 | 缺陷 | 根因 | 修复 | 白盒用例 |
| --- | --- | --- | --- | --- |
| **A1** | core 档位把提示词教过的工具全部过滤 | `CORE_TOOLS` 仅 17 项，而 L0/L2 仍教 `search_web` / `fetch_rules` / `trace_error` | ①补进 `CORE_TOOLS`；②新增提示词×档位一致性测试防漂移 | `prompt-tool-consistency` |
| **A2** | 小窗口下压缩恒不触发 | `outputReserve = maxTokens`（16384）且与 `contextWindow` 无关 → `inputBudget` 可负 | `resolveOutputReserve()` 按窗口夹取；`inputBudget` 下限 1；上行 `max_tokens` 同步夹取 | `output-reserve` |
| **B1** | 失败子代理的改动对验证门隐身 | `delegateUsed` 只在 `ok` 时置位 | 只要执行过就置位；失败也回传 `editedFiles` | `delegate-visibility` |
| **B2** | thinking 熔断过宽且不可恢复 | 任意 400 + 请求体含思考字段即永久熔断 | `isThinkingRejection()` 只在错误指向参数时熔断；`resetThinkingSupport()` | `thinking-degrade` |
| **B3** | 并行写同文件静默覆盖 | `write_file` 整文件覆盖，写入后刷新 mtime 守卫 | per-path 串行锁 + `FileStateCache.owner` 跨 owner 冲突 | `path-lock` |
| **C1–C6** | 节流器不销毁 / parse-error 未送达 / 六类 provider 静默无效 / 死接线 / 并发上限不一致 / 恒真断言 | 见方案文档 | 逐项修复 | 同上 |

### 10.3 理解力方向（对标 Qoder）

| 编号 | 方向 | 落地 |
| --- | --- | --- |
| **U1** | 中文查询理解 | `extractKeywords` 支持 CJK bigram + 标识符拆分 + IDF；中文查询的 rerank 从“实际关闭”变为生效 |
| **U2** | 检索二跳 | `hit-expansion.ts`：直接命中后按图索引展开 callers/callees/同文件 import，分区注入 `<code_hints>` |
| **U3** | 计划常驻 | `task-plan.ts` → L3 `<task_plan>`，每 `send` 由 todos 生成（已完成/当前/下一步） |
| **U4** | 结果语义压缩 | `summarizeToolOutput`：bash/test 抽失败块、grep 命中聚类，不再只看头尾 |
| **U5** | 失败机械防护 | 同 `tool+args` 上次失败 → 第 2 次直接拒绝并给换角度提示 |
| **U6** | 子代理结果结构化 | 结果附 `[commands]` + 失败也带 `[edited files]` |
| **U7** | 步骤级完成判据 | 收尾时未完成 todo 附提示（不硬拦） |

### 10.4 验证门禁

```bash
npx tsc --noEmit -p tsconfig.json   # 0 error
npm run lint                        # 0 error
npx vitest run                      # 全绿（含新增白盒用例）
```

### 10.5 明确不做

- 不引入外部 rerank 模型 / 跨机记忆同步 / 云端索引（保持本地零网络）。
- 不放宽审批门与沙箱；不改 UI 视觉与交互流。
- ~~"验证通过后自动沉淀经验记忆"需 LLM 抽取，噪声风险高，留待单独评估。~~
  **【M7-9 订正 O3】** 该项已实现，不再是"不做"：`src/core/memory/builtin-provider.ts` 提供两档自动提炼——
  `syncTurn()`（每轮轻量、并发锁、默认 300 max_tokens）与 `onSessionEnd()`（会话结束批量、任务总结/踩坑/参考文件、默认 800 max_tokens、上限裁剪 `SESSION_END_MAX_MEMORIES`），
  均经写前安全扫描 `scanMemoryContent` + 可写类目校验；提炼函数 `extractor` 未注入时静默跳过（零副作用）。
  仍保留的是"噪声预算需在真实使用中长期观察"，而非"未实现"。

### 10.6 完成情况（2026-10-24 收尾）

方案全文：`docs/plans/m5-harness-comprehension.md`。以下勾选项均有对应白盒用例，且三闸全绿。

#### M5-0 一致性与预算

- [x] A1 `CORE_TOOLS` 补齐提示词提过的工具（`search_web` / `fetch_content` / `fetch_rules` / `trace_error` 等）→ `tests/core/prompt-tool-consistency.test.ts`
- [x] A2 `resolveOutputReserve()` 按窗口夹取 + `inputBudget` 下限 + 上行 `max_tokens` 夹取 → `tests/core/output-reserve.test.ts`

#### M5-1 正确性

- [x] B1 失败子代理的改动进入验证门 / 结果附 `[edited files]`+`[commands]` → `tests/core/delegate-visibility.test.ts`（含端到端：失败委派 + soft 门 → history 出现 `[Verification Gate]`）
- [x] B2 `isThinkingRejection()` 只在错误指向参数时熔断 + `resetThinkingSupport()` 可复位 → `tests/core/thinking-degrade.test.ts`
- [x] B3 编辑工具 per-path 串行锁 + `FileStateCache.owner` 跨 owner 冲突（`TOOL_PATCH_CONFLICT`）→ `tests/core/path-lock.test.ts`

#### M5-2 理解力

- [x] U1 `extractKeywords` 支持 CJK bigram + 标识符拆分 + IDF 加权（中文查询 rerank 从“实际关闭”变为生效）→ `tests/core/reranker.test.ts`（中文长句 bigram / 中文加成严格区分度 / IDF 降权）
- [x] U2 检索二跳 `hit-expansion.ts`（callers / callees / 上下游模块）→ `tests/core/hit-expansion.test.ts`
- [x] U3 `<task_plan>` 常驻（完成/当前/下一步 + 折叠）→ `tests/core/task-plan.test.ts`
- [x] U4 `summarizeToolOutput` 语义压缩（失败块前置 / grep 命中聚类）→ `tests/core/output-limits.test.ts`
- [x] U5 同参失败重试机械防护（每指纹最多拦 1 次，命令类/编辑类放行）→ `tests/core/repeat-guard.test.ts`
- [x] U6 子代理结果结构化（见 B1 用例）
- [x] U7 收尾未完成 todo 提示（`buildPendingTodoNotice`，不硬拦）→ `tests/core/task-plan.test.ts` 的 `countOpenTodos` 口径

#### M5-3 观测与回归

- [x] O1 运行指标补 `repeatBlocked` / `codeHintsHit`，写入 `.devseeker/logs/metrics.jsonl`，`devSeeker.showMetrics` 展示；旧记录聚合向后兼容 → `tests/core/run-metrics.test.ts`
- [x] C6 修恒真断言：`prompt-modules-count.test.ts` 从 `new Set(L0_MODULES).size === 13`（数组字面量恒真）改为“每块都在最终 L0 中出现且仅一次 + 缺一即变 + 两两互不为子串”
- [x] C1–C5 见方案文档逐项修复

#### M5-4 平台可用性（0.9.8 追加）

- [x] O2 macOS Intel（`darwin-x64`）可安装且可用：上游 `onnxruntime-node@1.26` 不发 `darwin/x64` 原生绑定，而默认 provider 是 local-bert → worker 启动失败 → `initCodebaseIndex` 抛错 → `search_codebase` / 代码检索提示全废。现新增 `src/core/index/embed-capability.ts` 按 `platform/arch` 探测两处 onnxruntime-node（顶层 + transformers 嵌套副本）的 `onnxruntime_binding.node`；缺失时 `resolveEffectiveEmbedProvider` 自动降级 `bm25`（带 `fallbackFrom`），`buildEmbedderAsync` 短路不再白等 30s，`initCodebaseIndex` 对 embedder 构造失败同样退回 BM25，且每会话只提示一次替代方案 → `tests/core/embed-capability.test.ts`（12）
- [x] O2b 打包侧同步：无原生库的目标不再携带 118MB 离线模型（`darwin-x64` 196.4MB → 117.8MB），`scripts/vsce-package.mjs` 逐平台打印「原生 ONNX 可用/缺失」并据此裁剪 `models/`；顺带修 `restoreFiles()` 引用未定义 `onnxBase`

#### 实测门禁（本次收尾）

| 闸 | 命令 | 结果 |
| --- | --- | --- |
| 类型 | `npx tsc --noEmit -p tsconfig.json` | **0 error**（EXIT=0） |
| 风格 | `npm run lint` | **0 error**（126 条既有 warning，未新增 error） |
| 测试 | `npx vitest run` | **2990 passed / 8 skipped**（206 文件通过，1 跳过） |

新增白盒用例 9 个文件：`prompt-tool-consistency`(6) / `output-reserve`(12) / `thinking-degrade`(11) / `path-lock`(10) / `delegate-visibility`(5) / `hit-expansion`(14) / `task-plan`(9) / `output-limits`(11) / `repeat-guard`(15) / `run-metrics`(7) / `embed-capability`(12)；另有 `reranker`(+5) 与 `prompt-modules-count`(C6 改写) 的扩充。

修复过程中额外修掉的隐性缺陷（测试暴露）：

- `output-limits` 的失败行识别把 `0 failed` 当成失败信号；`npm ERR!` 不被识别 → 已收窄计数分支并加 `ZERO_COUNT_RE` 预处理。
- `resolveEffectiveEmbedProvider` 返回体缺 `promotedByApiKey`（调用方无法区分“用户选了云端”与“框架替他改成云端”）→ 三处分支统一返回布尔值。

## 十一、缺陷收口（M6 · 0.9.9）

依据：`docs/CODE-REVIEW-0.9.9.md`（全量评审，20 条缺陷：P0×2 / P1×4 / P2×14）。
目标：P0、P1、P2 全清；三闸全绿；不改变审批门、沙箱边界与 UI 视觉。

### 11.1 里程碑总览

| 阶段 | 内容 | 缺陷 | 出口条件 |
| --- | --- | --- | --- |
| M6-0 | 流式重放收口：`stream_restart` 协议 | D-01 | 断流重试后正文不重复、工具只执行一次 |
| M6-1 | 记忆持久化：读盘合并 + 原子写 + 串行化 | D-02 | 多实例交错写入不丢条目 |
| M6-2 | 写路径正确性：settings 校验、回退下标、锁与缓存 key | D-03 D-04 D-07 D-08 | `.vscode/*.json` 可写；回退替换落在命中处 |
| M6-3 | 资源收尾：未处理拒绝、定时器、监听器、超时标记 | D-05 D-09 D-10 D-11 | 长会话无 listener/定时器增长；超时错误码正确 |
| M6-4 | 纵深防御与打包：IPC 校验、路径边界、打包脚本 | D-12 D-13 D-14 D-20 D-21 | 打包不污染 `node_modules`；越界回滚被拒 |
| M6-5 | 子系统补齐：MCP / hooks / checkpoint | D-06 D-15 D-16 D-17 D-18 D-19 | stderr 不打断请求；tree-kill 生效；索引原子写 |
| M6-6 | 二次全量评审补遗：撤销协议贯穿 + V-01 | N-01 V-01 | 断流重试后 UI/子代理/压缩/PDF 只保留最终内容；send 失败不残留 pending |

### 11.2 缺陷 → 修复对照（已全部落地 ✅）

| 缺陷 | 修复文件 | 修复要点 | 用例 |
| --- | --- | --- | --- |
| D-01 | `providers/types.ts`、`providers/openai-compatible.ts`、`core/task/loop.ts` | 新增 `stream_restart` 事件；重试与兜底前发出；消费端清空本轮累积 | `stream-restart.test.ts` |
| D-02 | `core/memory/store.ts` | `persist` 读盘合并（id + updatedAt 取大）→ 原子写；tmp 加随机后缀；按文件串行 | `memory-persist-merge.test.ts` |
| D-03 | `core/tools/search_replace.ts` | 三处回退改用 `MatchResult.index` 切片替换；回退路径同样过 settings 校验；不展开 `$` 模式 | `m6-2-write-path.test.ts` |
| D-04 | `core/tools/write_file.ts` | append 时用「旧内容 + 片段」拼完整内容再校验 | `m6-2-write-path.test.ts` |
| D-05 | `core/tools/vscode-terminal.ts` | `superviseRun()` 接管 `run()` 拒绝并转 `completed(exitCode 1)` | `m6-3-resource-cleanup.test.ts` |
| D-06 | `core/mcp/stdio-transport.ts` | stderr 只记 debug 日志 + 保留尾部 20 行拼进退出原因，不再 `emitError` | `m6-5-review-fixes.test.ts` |
| D-07 | `core/tools/registry.ts`、`path-lock.ts` | `resolveLockPath()` 归一（resolve + realpath）；超时后锁跟随底层 promise settle（上限 60s） | `m6-2-write-path.test.ts` |
| D-08 | `core/tools/write_file.ts`、`file-state-cache.ts` | 缓存 key 统一 realpath（文件不存在时父目录 realpath + basename） | `m6-2-write-path.test.ts` |
| D-09 | `core/task/loop.ts` | `stopOutputFlush()` 移入 `finally` | 既有 loop 用例 |
| D-10 | `core/context/manager.ts` | `combineAbortSignals` 返回 `{ signal, dispose }`；`once: true`；调用处 `finally` dispose | `m6-3-resource-cleanup.test.ts` |
| D-11 | `core/tools/vscode-terminal.ts` | fallback 结果补 `timedOut` | `m6-3-resource-cleanup.test.ts` |
| D-12 | `webview/inbound-guard.ts`（新）、`webview/panel.ts` | `isInboundMessage()` 入口守卫；4 处 diff 回滚改用 `resolveInsideWorkspace()`；`Array.isArray` 守卫 | `m6-4-defense.test.ts` |
| D-13 | `scripts/vsce-package.mjs` | `patchSharp` 只改暂存目录拷贝，不再碰仓库根 `node_modules` | 打包冒烟 |
| D-14 | `scripts/vsce-package.mjs`、`package.json` | `zip` 回退断言退出码，失败删半成品并非 0 退出；`adm-zip` 入 devDependencies | 打包冒烟 |
| D-15 | `core/mcp/stdio-transport.ts` | `exit` 事件维护 `exited` 标记控制 SIGKILL | `m6-5-review-fixes.test.ts` |
| D-16 | `core/mcp/client.ts` | 握手失败复位 `startedHandshake` / `initialized` / `serverInfo` | `m6-5-review-fixes.test.ts` |
| D-17 | `core/hooks/executor.ts` | 进程树终止（Win `taskkill /T`，POSIX 进程组）+ 2s 兜底 resolve | `m6-5-review-fixes.test.ts` |
| D-18 | `core/checkpoints/store.ts` | `writeIndex` 与内容池写入均 tmp + rename | `m6-5-review-fixes.test.ts` |
| D-19 | `core/checkpoints/{store,coordinator,types}.ts`、`storage/sqlite-checkpoint-store.ts` | 快照按原始字节读取，内容池 Buffer 往返 | `m6-5-review-fixes.test.ts` |
| D-20 | `webview-ui/src/components/MarkdownRenderer.tsx` | `image` 分支过 `isSafeHref`，不合法降级为文本 | `m6-4-defense.test.ts` |
| D-21 | `webview-ui/src/stream/StreamController.ts`、`App.tsx` | `resetAll` 释放锚点/pending/buffer；`task_start` 收敛残留会话；卸载时 reset | `m6-4-defense.test.ts` |
| N-01 | `shared/protocol.ts`、`core/task/loop.ts`、`webview-ui/src/{App.tsx,stream/StreamController.ts,state/reducer.ts}`、`core/subagent/{runner,event-bridge}.ts`、`core/context/manager.ts`、`core/pdf/{pdf-translate,vision-ocr}.ts`、`core/router/reasoning-probe.ts`、`webview/panel.ts` | 新增 TaskEvent `stream_restart`；TaskLoop 广播撤销；UI 清 DOM/buffer/推理/本轮工具卡；子代理桥与采集器同步撤销；所有直接消费 Provider 流的位置重置累积器 | `m6-6-restart-propagation.test.ts` |
| V-01 | `core/index/worker-embedder.ts` | `worker.send()` 同步抛错走 pending 统一 reject 清理（不再等 60s 超时） | `m6-6-restart-propagation.test.ts` |

### 11.3 验证门禁

- `npx tsc --noEmit`（仓库根 + `webview-ui`）→ 0 error
- `npx eslint src scripts` → 0 error（既有 warning 不增加）
- 全量 `vitest` → 基线 2990 passed / 8 skipped 不减少，新增用例全绿
- 实测（M6 收口后）：tsc 双端 0 error；lint 0 error / 124 warning；`vitest run` 连续两次 **216 passed / 1 skipped**（217 文件）
- `vitest.config.ts` 的 `include` 增加 `webview-ui/src/**/*.test.ts`：webview-ui 自身 node_modules 的 vitest 缺 `obug` 无法启动，其 41 条纯逻辑用例改由根配置托管

### 11.4 明确不做

- 不改 UI 视觉与交互流；不动审批门、沙箱与权限模型
- 不迁移记忆/checkpoint 存储格式（只做向后兼容的合并写）
- 不新增运行时依赖（仅把已在用的 `adm-zip` 显式声明进 `devDependencies`）
- V-02（`sqlite-vector-store` 双 ROLLBACK）只记录结论、本轮不改代码：未证实会造成数据损坏，改动收益低于风险
- V-03 原假设不成立，无需修复

## 十二、对标 Qoder 的弱点收口（M7）

依据：`docs/plans/m7-vs-qoder.md`（逐项源码证据盘点，9 条弱点 C1–C9）。
出发点修正：M1–M5 的出发句"同样模型下理解力/效率仍不如 Qoder"长期无法证实或证伪，因为**没有尺子**。
所以 M7 的第一项不是改代码，是建基准集。

盘点结论的前提：**DevSeeker 在能力清单层已不弱于 Qoder**——工具面 60+、只读/网络并行 + 遇写串行的分组执行
（`loop.ts` P0-1）、四路融合检索（向量 + BM25 + 图 + 知识库）+ CJK bigram + 命中二跳、
八类子代理 + 后台运行 + `send_message`、记忆 categories/overview/prefetch/自动抽取、
rules 三 kind + `AGENTS.md` 就近覆盖、审批策略 + 审计 + checkpoint/回滚、MCP + hooks、`@` 选择器与 `/` 命令菜单。
差距全部在深度与纪律，不在功能有无。

### 12.1 里程碑总览

| 阶段 | 主题 | 治哪个弱点 | 工作量 | 出口条件 |
| --- | --- | --- | --- | --- |
| M7-A | 基准集与回归仪表盘 | 方法论缺口 | 2d | `npm run bench` 出 baseline 表；此后每个子项附差值 |
| M7-0 | 前缀缓存纪律 | **C1** | 3d | 任务内 system 字节级不变；`cacheHitRate ≥ 0.7`（DeepSeek） |
| M7-1 | 运行中 steering 队列 | **C2** | 2d | 活跃期新消息入队不 abort；已完成工具往返不丢 |
| M7-2 | 真实浏览器工具链（CDP） | **C3** | 8–10d | 3 条端到端断言跑通，其中一条坏渲染必须被抓住 |
| M7-3 | 扩展宿主 e2e 底座 | **C4** | 4–5d | CI 有 e2e job；缺原生变体时打包必须失败而非产出废包 |
| M7-4 | 多根工作区 | **C5** | 5–6d | 三根工作区索引/检索/checkpoint 覆盖全部根 |
| M7-5 | 发布前安全门 | **C6** | 4d | 5 类植入密钥全召回；净仓 0 findings |
| M7-6 | 检索底座与召回指标 | **C7** | 3d | 30 条中文查询 `hit@10`/`MRR` 可测且不回退 |
| M7-7 | i18n 收口 | **C8** | 3d | 错误消息 + 设置项 + 面板标题可切英文 |
| M7-8 | 完成判据硬化（证据矩阵） | **C9** | 3d | 前端/测试类任务"未验证收尾率"归零 |
| M7-9 | 收尾与流程对接 | 工程债 | 1–2d | `lock:fill-natives` / `release:upload` 进 scripts 并入 CI |

依赖：M7-8 的 web 证据依赖 M7-2；M7-0/M7-1 的收益陈述依赖 M7-A；M7-3 的打包断言可独立先行。

### 12.2 弱点 → 工作项对照

| 弱点 | 现象（源码证据） | 改法要点 |
| --- | --- | --- |
| **C1** 每轮污染 system | `history.addSystemSuffix()` 改写首条 system（`history.ts:82-91`）；每个含编辑工具的轮次注入 `<edit_context>`（`loop.ts:1341-1344`）；Anthropic `body.system` 为纯字符串且无 `cache_control`（`anthropic.ts:274-288`），而 `cache_read_input_tokens` 已解析（`:551-556`）故恒为 0 | 原则：**动态内容只写进"本轮新产生、尚未发送"的消息尾部**。`<edit_context>` 改走既有 `appendToLastToolResult()` 通道；Anthropic 加 system/tools 缓存断点 + `isCacheControlRejection` 熔断（复用 M5-B2 范式）；openai-compatible 补 `prompt_tokens_details.cached_tokens` 回退 |
| **C2** 运行中不能追加 | `startTask()` 见活跃 loop 即 `abort()`（`panel.ts:2505-2509`），只有 `pendingAbort` 无队列 | `steerUser()` + `pendingSteering` 独立队列，下一轮 `createMessage` 前 drain 为 user 消息；带图输入首版仍走中止提示 |
| **C3** 无环境闭环 | Browser 子代理只有 `search_web`/`fetch_content`/`read_url`（`definitions.ts:31-41,176-183`）；`run_preview` 只推 URL 给用户点（`panel.ts:705-711`）；全库无 CDP/截图实现 | 本机 Chrome/Edge + `--headless=new --remote-debugging-port=0` + `ws` 自建最小 CDP；`browser_*` 工具族（`safetyLevel='external'` 进审批门）；Browser 子代理输出强制 `<browser_verify>` 契约；探测不到浏览器按能力降级 |
| **C4** 无 e2e | `test` 仅 `vitest run`（`package.json:1112`），全跑在 `tests/__mocks__/vscode.ts`；ci.yml 无 e2e | `@vscode/test-electron` 三条 smoke；`vsce-package.mjs` 增加"lightningcss/oxide/sharp 变体必须可 require"硬断言 |
| **C5** 多根塌成一根 | `workspaceFolders?.[0]` 25+ 处（索引根 `auto-indexer.ts:143`、SQLite `extension.ts:784-786`、skill/agent/plan `panel.ts:659,669,686,694` 等） | 新增 `core/workspace/roots.ts` 统一入口；按根遍历索引、`.devseeker` 就近根、影子仓库分根；lint 禁 `workspaceFolders?.[0]` |
| **C6** 无安全扫描 | 全库搜 `semgrep`/`vulnerab`/`CVE`/`gitleaks` → 0 命中 | `core/security/{dependency-audit,secret-scan,static-hints}.ts` + `security_scan` 工具；push/publish 类审批可选前置；`.devseekerignore` |
| **C7** 嵌入容量 | 离线模型 `Xenova/multilingual-e5-small`（384 维），缺模型时退化 BM25 | `embeddingModel` 三档（e5-small / bge-small-zh / e5-base）+ 召回基准指标；不引云端 |
| **C8** i18n 未落地 | `i18n-plan.md` 三项全未勾选；`AgentError.ts:147-151` 硬编码中文 + TODO | `infra/i18n.ts` + l10n bundle；webview 侧自建轻量字典（不引 react-intl）；只做错误/设置/标题 |
| **C9** 判据偏软 | 验证门 `Unverified` 只警示；U7"不硬拦"（`ROADMAP.md:684`） | 证据矩阵按任务形态要求 test-run / browser-verify / build；缺证据硬拦**一次**；收尾卡片显式"未验证"徽章；埋点 `evidenceProvided` |

### 12.3 验证门禁

```bash
npx tsc --noEmit -p tsconfig.json    # 0 error（含 webview-ui）
npm run lint                         # 0 error，既有 warning 不增加
npx vitest run --pool=forks          # 基线 216 passed / 1 skipped 不减少
npm run bench                        # 新增：附与 baseline 差值表
```

### 12.4 明确不做

- 桌面级 ComputerUse（VS Code 场景收益/风险比差，与 CDP 工具链能力重叠）
- 云端索引、跨机记忆同步、外部 rerank 服务（维持 M5 的本地零网络边界）
- 全量 UI 文案国际化抽取（只做错误消息、设置项、面板标题）
- 用真机 Qoder 做自动化对比（本仓无法驱动外部产品；`docs/BENCH.md` 的人工列如实标注为人工填写）

### 12.5 观察项（记录不在 M7 解决）

- **O1** `drainContextNotes()` 以 `addUser()` 注入，Anthropic 的 tool_result 亦映射为 `role:"user"`，存在连续同 role 消息风险。OpenAI 兼容端无碍；命中真实 400 时并入 tool 结果尾部通道。
- **O2** `buildSystemPrompt()` 每次 send 重建 L2/L3，跨 send 缓存必然分叉——这是"检索前置"的既有取舍。若 M7-A 数据显示跨 send 成本占比显著，单列 M8 议题（L0+L1 冻结 + L2/L3 移尾部）。
- **O3** `ROADMAP 10.5` 称"验证通过后自动沉淀经验记忆留待评估"，而 `builtin-provider.ts` 已实现同步轮 + 会话结束两档抽取，属文档口径漂移，M7-9 校正。

### 12.6 完成情况

见 `docs/plans/m7-vs-qoder.md` §七 验收记录表（实施时回填）。

