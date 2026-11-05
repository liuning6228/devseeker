# Changelog

All notable changes to DevSeeker will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.2] - 2026-11-05

**回退 2.0.1**：那次修复方向错了。

### 为什么 2.0.1 是错的

2.0.1 把「协作三模式」当成覆盖了四模式选择器的 bug，于是在协作开启时把
「智能体 / 规划师 / 调试专家 / 智能问答」四模式重新露出来。但根据需求文档
`docs/plans/agent-team-requirements.md`，**这是设计本身**：

> **FR-1.2 专家模式（主智能体合体）**：专家模式是**一个统一的主智能体**，
> 内部聚合执行（Agent）、规划（Planner）、调试（Debugger）三种角色能力；
> 由主智能体根据任务阶段**自行决定**使用哪种角色。
> 用户只与主智能体对话，不感知也不干预角色切换。
>
> - R3：角色切换由主智能体自主决定，**用户无需也无权手动切换**；
> - R4：UI 可显示「当前角色」作为状态提示，但**不得做成可切换控件**；
> - AC-1.2.5：Given 专家模式，When 查看输入框，Then **不存在「切换专家」下拉或类似控件**。

2.0.1 新增的「工作模式」下拉正好违反了 AC-1.2.5，也与 FR-11.3
（专家模式无额外人工审批）冲突——它把协作模式切换重新塞回了确认弹窗。

宿主侧的实现也印证了这个设计：专家模式下宿主工作模式固定为 `agent`，
角色切换由 `switch_mode` 工具完成且**自动批准、不弹窗**（`panel.ts` 的
`switch_mode` 审批回调），即 FR-1.2 R2/R3 的落地。

### Reverted

- 删除 `webview-ui/src/mode-options.ts` / `mode-options.test.ts`
- `Composer`：恢复协作模式下三模式（智能问答 / 专家 / 团队）选择器，
  且切换瞬时生效、不弹确认
- `App`：`collabMode` 回到 `'qa' | 'expert' | 'team'`，默认 `expert`
- `SessionDrawer`：prop 恢复为 `collabMode`，组织架构 Tab 隐显依据回到「协作模式 == qa」

### Changed

- `README` 补明专家模式是三合一且**无手动切换控件**，避免同类误读重演
- `README` 修正裁决路由描述（v2.0 起所有请示均交主智能体，不再升级到人）

### 测试

- 全量回归：**269 个测试文件、3796 个测试用例通过**（回到 v2.0.0 基线）

## [2.0.1] - 2026-11-05 · 已回退

把「协作三模式取代四模式」当成 bug 修掉了，违反 FR-1.2 / AC-1.2.5。
详见 [2.0.2]。

## [2.0.0] - 2026-11-05

**重大更新**：新增多智能体协作系统，从「单 Agent 独战」升级为「团队协作」。

### Added

- **多智能体协作系统**（`src/core/collab/`）：
  - **三种协作模式**：问答模式（只读研究）、专家模式（并行咨询）、团队模式（Leader + Worker 分工执行）
  - **对话式团队组建**（FR-2）：四阶段流程（创建→需求沟通→方案审批→批量创建），支持文本触发组建（AC-2.7.5）
  - **群聊功能**（FR-3）：`group_create` / `group_add_member` / `group_rename` 三个工具，群成员条 UI 实时显示
  - **@ 提及与回复义务**（FR-4.2）：被 @ 者 60 秒未回应自动上报，no-op 强制转 blocked 并生成兜底回复（AC-4.2.3）
  - **裁决路由**（AC-2.5.x · v2.0 调整）：子智能体请示自动分类（破坏性操作/范围变更/外部信息/实现细节四类），**所有请示一律交给主智能体决定**，分类结果仅用于日志审计
  - **组织架构视图**（P5）：侧栏双 Tab（历史/组织架构），团队树可折叠，点成员筛选相关线程（AC-6.2.3）
  - **进度面板**（P6）：主窗口实时显示团队工作进度，可折叠/展开
  - **协作记录导出**（FR-9.3）：一键导出 JSONL，人话字段命名（from/to/text），支持影响判定追溯

- **Thread 存储层**（`src/core/collab/thread-store.ts`）：
  - SQLite 持久化（threads / thread_messages / mailboxes / mention_obligations / work_events 五张表）
  - `threadKey` 派生（字典序排序，双向对称）
  - 群改名不改 id（AC-3.4.2）

- **权限模式化**（`src/core/collab/mode.ts`）：
  - 3 模式 × 2 角色 × 7 能力矩阵
  - `isDelegateBlockedFor` 可选 ctx，关闭态与 v1.4.2 逐字节等价（C2）

- **Mailbox + 安全点**（`src/core/collab/mailbox.ts` + `collab-bridge.ts`）：
  - 优先级过滤 + 合并窗口 + maxItems
  - 接入现有 `steerUser` / `drainSteering` 通道，未改 `loop.ts`

### Changed

- **架构评审修复**（v1.5.3）：
  - `findRunningAgent` 增加 leader 分支，主子通道打通
  - `mailboxes.impact` 读取链路补齐，blocked 升级可见
  - agentId 回写（`claimPendingMember`），@ 投递映射成立

- **UI/UX 补齐**（v1.5.4）：
  - @ 提及高亮渲染
  - 子智能体窗口只读提示
  - 进度面板可折叠
  - 设置页协作未启用提示
  - ContextPicker @ 补全成员列表

### Fixed

- **裁决路由正则优化**（v1.5.8）：三次修复正则过窄问题，覆盖「删除旧表」「加导出功能」「再多做一个」等场景
- **权限不一致修复**（v1.6.0）：子 agent 不能建群（`canGroup` 加入 role 判断）
- **ContextPicker 键盘导航 bug**：用 filteredRef 代替 items，修复 @ 后无输入不弹成员列表

### 测试

- 全量回归：**269 个测试文件、3796 个测试用例通过**
- 新增测试：`decision.test.ts`（13 用例）、`mention-obligation.test.ts`（18 用例）、`group-rename.test.ts`（8 用例）、`thread-store.test.ts` 补充 renameGroup（4 用例）

### 已知限制

- 消息发送者归属：子 agent → 子 agent 消息 sender 一律记为 leader（待 ToolContext 加 agentId）
- 私聊转群：当前不实现（数据迁移代价高，可用建群替代）
- 真实会话冒烟：待人工在扩展宿主窗口内验证

> 协作功能由总开关 `devSeeker.collab.enabled` 控制，默认 `false`，关闭态与 v1.4.2 行为一致。

## [1.4.2] - 2026-11-03

修复长任务（尤其是子代理 Research / 大量 bash 输出）频繁失败的问题：上下文超过 Provider 窗口 90% 时
直接报「消息历史过长」并丢整轮成果。根因是单轮内几十次工具调用无法被「按轮压缩」，且安全帽只有终 止一条路。

### Fixed
- **轮内压缩**（`src/core/context/manager.ts`）：新增 `applyIntraTurnCompression` —— 单轮（或轮数 ≤ protectedTurns）
  时保留 system / 首条 user / 最近 6 条消息，把中间区段的工具结果替换为短桩；**不删消息**，`assistant.toolCalls`
  与 `tool` 回复的配对绝不会被打断。`compress()` 在用量 ≥55% 预算时启用；尾部保留的「最近工具结果」也服从单条上限。
- **紧急裁量**（`src/core/context/manager.ts`）：新增 `trimToBudget()` —— 短桩 → 更短桩 → 丢最旧工具调用组，
  把历史压到指定 token 目标内（system / 首条 user / 最近消息始终保留）。
- **安全帽不再直接终止**（`src/core/task/loop.ts`）：超过 90% 时先 `trimToBudget` 到 85%，压得下就继续跑；
  只有「system + 首条任务 prompt」本身超限时才报原错误。
- **子代理超限不再整轮失败**（`src/core/subagent/runner.ts`）：返回 `partial: true` 的部分成果（已收集正文 +
  跑过的命令 + 已改文件），主代理可据此继续或拆分重派；ContextManager 缺省窗口改为回退真实 `provider.contextWindow`，
  消除「按 128k 压缩、却被 32k 安全帽拦下」的账本不一致。
- **恢复链路**（`src/webview/panel.ts`）：`context_overflow` 时先常规 heavy 压缩，压不动再做紧急裁量，最后才降级到更大窗口模型。

> 兼容性：无新增配置键 / 命令 id / IPC 通道。上下文窗口仍由 `devSeeker.models.*.contextWindow`（或模型映射表）决定；
> 若「系统提示 + 首条任务」本身超过窗口 85%，仍会提示拆分任务 —— 这种情况无法安全裁剪。

## [1.4.1] - 2026-11-02

修复日志时间显示为 UTC（比本地时间慢 8 小时）的问题。此前写入与展示两侧都走 `toISOString()`，
而开发模式下 `pino-pretty` 按本地时区翻译终端输出，导致终端与日志文件、日志面板三者对不上。

### Fixed
- **日志写入时区**（`src/infra/logger.ts`）：新增 `isoTimeLocal()`，把 `pino.stdTimeFunctions.isoTime`
  （内部固定 `Date.prototype.toISOString()`，永远输出 UTC `Z`）替换为带本地偏移的 ISO 8601，
  如 `2026-11-02T00:53:47.123+08:00`。保留偏移量而非纯本地串，`new Date(time)` 仍能还原绝对时刻。
- **日志面板展示时区**（`src/webview/panels/logs-panel.ts`）：新增 `formatLocalTime(tsMs)`，
  把解析后用于展示的 `new Date(tsMs).toISOString()` 换成手写拼接的 `YYYY-MM-DD HH:mm:ss.SSS`。
  手写而非 `toLocaleString`，避免各平台 ICU 输出格式漂移。头部 `generatedAt` 同步改为本地格式，
  否则同一页面内两种时区并存。

> 兼容性：历史日志文件中的 UTC 时间戳不会被改写，面板按 `tsMs` 还原后展示仍是正确本地时间；
> 但若有下游按字符串直接比对 `time` 字段，需注意新旧格式不同（旧 `...Z`，新 `...+08:00`）。

## [1.4.0] - 2026-10-27

三项补强（B8 / B9 / B10）+ 全栈评审收口。依据 `docs/plans/three-gaps-plan.md`；路线原则不变：**一律带开关、默认值 = 现状行为、无证据不宣称变强**。
计划原建议分两版发（B8+B9 → 1.3.0，B10 → 1.4.0）；三项实际同批完成并一并验收，合并为 1.4.0 一次发布。

### Added

- **B9 · 行内补全（ghost text）**（`src/ui/inline-completion.ts`、`src/ui/general-prefs.ts`、`src/extension.ts`、`webview-ui/src/components/settings/SettingsView.tsx`）：
  首次注册 `InlineCompletionItemProvider`（此前 `grep` 全仓 0 命中）。**默认关闭**：`devSeeker.general.completions=false` 时
  **provider 根本不注册**（零开销，而不是在回调里 `return` 空数组）。provider 走 `level2` 档并在未配置时显式降级到默认 provider
  （`readRawLevelSettings` 不 trim，必须自己 `.trim()`；`llm:L2` 未配置时该 id 不注册，只能用 `getDefaultProvider('llm')`），
  凭据不可用时静默停用。计费新增 `UsageOperation='completion'`，且**只在请求成功聚合出文本后**才 `record`——缓存命中直接返回、取消/超时返回 `undefined`，两者都不计费。
- **B9 · 「设置 → 通用」开关框架**（`package.json`、`webview-ui/src/protocol.ts`、`src/ui/general-prefs.ts`、`SettingsView.tsx`）：
  `contributes.configuration` 由**单对象改为数组**，新增 `id: general` / `title: "DevSeeker · 通用"` / `order: 0` 分组
  （机制依据：`configurationExtensionPoint.ts:495-497` 支持数组，`settingsTree.ts:508-514` 每个元素生成一个分组）。
  面板与 VS Code 设置**写同一个键**；`applyGeneralPref` 走 `pickConfigTarget()` 决定 Global/Workspace（直写 Global 会被 workspace 值遮蔽，
  即“拨了没反应”），且**不做乐观 UI**：Switch 的 `checked` 只来自宿主回推。
- **B10 · Repo Wiki**（`src/core/wiki/{types,build,render,store,summarize,generate}.ts`、`src/webview/panels/wiki-panel.ts`、`src/ui/wiki-commands.ts`）：
  由代码图生成模块级 Wiki，落 `<ws>/.devseeker/knowledge/wiki/`。该路径是刻意的：`defaultKnowledgeRoot()` 是单一固定路径、
  `KnowledgeIndex` 只扫其下 `**/*.md`，因此产物**零代码改动**即进入 `search_knowledge`；`manifest.json` 非 `.md`，不会被当成文档收录。
  build / render 是纯函数（依赖注入 graph、now、root），**时间戳只进 manifest**——三个 `.md` 是模型的纯函数，字节级可复现，否则增量恒失败。
  增量按**渲染后内容 sha1** 比对（见下方「与方案的偏离」）；陈旧模块页会被删除，避免检索命中过期内容。
  `WikiModel.topSymbols` 是相对方案接口的**新增字段**：`SYMBOLS.md` 需要全局 TOP 200，而单模块 `maxSymbolsPerModule=20`
  截断后拿不到。命令：`devSeeker.wiki.generate` / `devSeeker.wiki.open`。
- **B10 · 可选 LLM 模块摘要**（`src/core/wiki/summarize.ts`）：`devSeeker.general.wikiLlmSummary` 默认 **false**（纯结构生成）；
  开启时只对 TOP 10 模块各调一次，`maxTokens:300`、`temperature:0`，并**显式** `thinking:'off'` + `reasoningEffort:'low'`
  （否则 reasoner 档会把预算烧在思考上）；单模块失败静默跳过，不影响整份 Wiki 产出。摘要改变页面内容，因此**必须带摘要重建模型**，
  否则写盘内容与 hash 不一致、`written===0` 的增量语义被破坏。
- **B8 · 真机 E2E 回归链**（`src/test-seams/e2e-seams.ts`、`test/e2e/*.test.js`、`.github/workflows/ci.yml`）：
  新增 5 条 seam 命令（`echoRound` / `checkpointRound` / `browserRound` / `completionProbe` / `wikiGenerate`），
  **仅 `ExtensionMode.Test` 挂载**——`plan §7` 明确禁止在生产路径加测试分支。原先 `this.skip()` 的两条 smoke 改为**真跑**，
  并补 `browser-cdp` 真机用例；CI 两侧（ubuntu+xvfb / windows）加 `--forbid-pending`，**skip 从此等于失败**。

### Changed

- **`CostTrackerRef` 稳定 façade**（`src/core/cost/shared.ts`）：`CostTracker` 无单例，且 `panel.ts` 原先用
  `(this as any).costTracker = new CostTracker(...)` 强写 `readonly` 字段做“异步替换”——initDb 完成后换实例，早先的引用全部指向旧对象。
  改为 `getCostTrackerRef()`：记账方（面板、补全、Wiki）持 façade，`initDb` 只 `swap()` 内部目标。
- **`deactivate` 关闭共享 SQLite**：此前进程退出不主动 `close()`，WAL 文件可能残留（测试与 CI 上是 flaky 温床）。
- **`initDb` 失败可见化**：此前初始化异常被吞成“功能静默不可用”，现在写日志并上抛到面板可见的错误。
- **`buildLaunchArgs` / `extraArgs` 注入点**：CDP 真机用例需要附加参数，但**默认参数集不变**（关沙箱不进生产路径）。
- **`getHotSymbols` 之外新增 `GraphIndex.listFiles()`**：图里只有 `graph_symbols` / `graph_calls` / `graph_imports` 三张表，
  没有文件表，Wiki 需要文件清单只能 `SELECT DISTINCT file_path ... ORDER BY file_path ASC`。

### Fixed

- **本轮全栈 code review 收口（1 P0 / 5 P1 / 10 P2）**：
  - **P0 空图生成会把已有 Wiki 删空**：图索引挂在面板实例上，面板没开过时 `getGraph()` 返回 `undefined` → `EMPTY_GRAPH` → 空模型 →
    `writeWiki` 把“新模型里没有的模块”当作已消失，删光模块页并把 OVERVIEW / SYMBOLS 覆盖成“暂无数据”。
    三层修复：命令层空图直接报错；`writeWiki` 在“空模型 + 已有产物”时整体跳过落盘（连 OVERVIEW 也不动）；
    `devSeeker.wiki.*` 取图前先 `createOrShow` 把面板建起来。
  - **P1 manifest 可被投毒做越界删除**：`manifest.json` 落在工作区内、可被仓库携带，删除时直接 `join(modulesDir, entry.file)`，
    一条 `"../../x.md"` 就能删到 wiki 目录之外。改为读 manifest 时按白名单（`^[A-Za-z0-9_-]+\.md$` + 40 位 sha1）过滤非法条目。
  - **P1 磁盘与 manifest 不一致时页面永不重建**：仅比哈希就跳过，用户手删 / git clean / 写盘失败后该页永久缺失，而界面显示“没有变化”
    → 写入前 `stat` 确认目标还在。
  - **P1 补全缓存跨文件串味**：缓存 key 用上文**长度**且不含路径，同构代码块（复制粘贴的 `it(...)`、模板化 `index.ts`）互相命中，
    把别的文件的补全插到当前光标处 → key 改为上文内容 sha1 + 文件路径 + 语言。
  - **P1 超时后迟到结果仍返回并计费**：`setTimeout(abort)` 后没有复查 `ac.signal.aborted`，provider 忽略 signal 跑完就照常交付 → 末尾补检查。
  - **P1 面板开启前的记账被丢弃**：无 sink 时补全 / Wiki 的累计只在内存，`initDb` 的 `swap()` 换实例即丢失
    → `carryOver()` 把内存累计合并进 `initialTotalByProvider`，并在 `hydrateTodayFrom`（会清零 today）之后 `addToday` 补回；
    **只在首次接持久层时合并**，否则重开面板会与 DB 基准双计。
  - **P2**：checkpoint seam 不 `close()` SQLite（Windows 留脏目录）；`listFiles()` 命中 5000 上限时未标 `truncated`；
    LLM 摘要原样插入 Markdown（围栏 / 行首 `##` 会拆掉页面结构，并随 `search_knowledge` 回流）；摘要超时后仍写入半截文本；
    `sessionDisabled` 无恢复路径（改为 10 分钟冷却，到期自动复活）；`initTelemetry` 全仓零调用（设置里第三个开关是死的）；
    `deactivate` 未先释放面板；模块改名后同名旧页残留（孤儿页）；`cost_persist_warning` 前端无消费者；
    slug 冲突（`src/a-b` 与 `src/a/b`）时 OVERVIEW 链接指向错误文件（抽出 `assignModuleFiles` 让落盘与链接同源）。
- **`findRelatedModules` 前缀误匹配**（`src/core/index/graph-index.ts`）：SQL 原为 `LIKE '<dir>%'` 且不补尾随 `/`，
  于是 `src/core` 会匹配到 `src/core-utils/...`；生产调用点传的是不带斜杠的 `dirOf(...)`，而测试传的是带斜杠路径，
  **测试恒过、生产串前缀**。改为规范化后 `${prefix}%`，根目录（空前缀）保持原语义，并补用例锁住。
  Wiki 的模块依赖上卷直接复用了这个修复。
- **`contributes.configuration` 变数组后的假红**：`tests/core/model-tiers.test.ts` 的“单一事实源防漂移”用例仍按单对象读
  `.properties`，改分组即 `undefined`。测试改为兼容数组/对象两种形态（合并各分组 `properties`）。

### 实测（本仓库，非声明）

`npm run test:e2e` **14 passing / 0 pending**；`npx vitest run` **251 files / 3529 passed / 2 skipped**；
`type-check` 通过、`lint` 0 error。Repo Wiki 在本仓库跑（372 个 `.ts`、建图 2062ms / 3331 符号）：
首轮 **9 模块 / 73 文件 / 200 符号 / 23ms**，二轮 **written=0 / skipped=9 / 17ms**；
`search_knowledge("浏览器会话")` 命中 `wiki/modules/src.md`(2.59) 与 `wiki/OVERVIEW.md`(2.19)。

### 与方案的偏离（四处，都是有意的，详细表见计划 §4.1）

1. **增量口径**：方案写 `sha1(文件清单 + mtime + size + graph.size())`，实现改为**渲染后内容的 sha1**。语义更强（内容没变就不写）、
   不需要 `stat`、Windows 上也不受 mtime 精度影响；两条验收（首次写出、二次 written=0）同样成立。代码注释已注明。
2. **`WikiModel.topSymbols`**：方案接口没有这个字段，是实施时补的（理由见上）。
3. **CI 不新加 webview 测试步骤**：方案原要求 `npm --prefix webview-ui test`，但 webview-ui 自带的 vitest 缺 `obug`、
   启动即 `ERR_MODULE_NOT_FOUND`；改为把它的用例纳入根 `vitest.config.ts` 的 `include`（组件用例用文件头切 jsdom）
   —— CI 现有的 `npm test` 就自动跑到，比新增一步更简单。
4. **`panel.ts` 不是“仅限 3 行”**：实际约 25 行（两个私有转发方法 + 3 处回推 + 1 个 `case`）。
   逻辑主体仍在 `ui/general-prefs.ts`，panel 只做消息路由——否则“不做乐观 UI”与“写后回推真值”无法成立。

## [1.2.0] - 2026-10-26

M9/M10 能力批次：真实浏览器的“看得见 + 点得准 + 有证据”闭环（B0～B3），及批次后复查优化与全栈评审收口。

### Added

- **B0 · page 会话与证据通道**（`src/core/browser/cdp-client.ts`、`session.ts`、`src/core/verification/ui-evidence.ts`、`gate.ts`）：
  `CdpClient` 新增 `sendTo(sessionId, ...)` + 事件可选 `sessionId` 过滤，`BrowserSession` 新增 `ensurePageSession()/attachPage()/pageSend()`
  —— 此前 `Page.*` 与 `Log/Runtime.enable` 全发到 **browser 级**会话，导致导航报 `-32601`、`browser_console` 在真机上**永远返回“无错误”**。
  同时补齐“浏览器证据”状态机（截图 / console 干净 / 断言 / 不可用）与 gate 信号，让前端类任务不再因“缺证据”必然误报。
- **B1 · 视觉回路（图像回灌）**（`src/core/task/loop.ts` + `src/core/tools/browser.ts`）：截图改为 **JPEG、长边 ≤1280**（`SCREENSHOT_MAX_EDGE`），
  按轮次 FIFO 回灌给模型（`attachTurnImages`，默认每任务 8 张，`devSeeker.vision.maxImagesPerTask` 可调）；
  截图**不塞进工具消息**（否则历史里重复计费），而是附在下一轮用户消息前。
- **B2 · 聚合 `browser` 工具**（`src/core/tools/browser.ts`、`src/core/browser/page-ops.ts`、`src/core/tools/safety-level.ts`）：
  7 个 `browser_*` 工具合并为 1 个 `browser{operation}`（16 个 operation），对齐既有“聚合 `lsp`”决策；
  新增 `ITool.resolveSafetyLevel?(args)` 钩子让**同一工具按 operation 分级**（`snapshot/console/tabs/wait/scroll` 只读免审批，
  `click/type/navigate/evaluate` 走 external 审批），“记住”键细化为 `approval:<tool>:<operation>`——否则一次记住等于放行全部操作。
  定位改为**页面内 `data-devseeker-ref` 持久映射 + 视口坐标**（不依赖 `backendNodeId`，navigate 后不会失效），
  点击前先滚到视口中央再取框；`snapshot` 附 DOM 文本摘要，`look` 提供 SoM（截图 + 视口内编号叠图）供模型“看屏幕”。
- **B3 · 证据回流**（`src/core/browser/verify-parse.ts`、`src/core/subagent/runner.ts`、`src/core/tools/agent.ts`）：
  Browser 子代理在结尾输出 `<browser_verify>{...}</browser_verify>`，解析为 `SubagentResult.browserVerify` 并经 `display.browserVerify`
  喂进主代理的证据状态机——**只认证据不认宣言**：`verdict:"pass"` 但断言有失败/有 console 错误一律降级 fail；
  结构化 fail 具有**一票否决**权（防止主代理自己的“截图看起来正常”盖过子代理的失败结论）。

### Fixed

- **批次后复查优化（R1–R3）**：
  - **R1 事件缓冲上限**：console/network 事件缓冲原为无界数组，HMR 失败/404 能在几秒内刷出上千条（内存 + 回传上下文双爆）
    → 各保留最近 200 条，丢弃数单独记账并按“剩余 + 丢弃”报真实条数（附提示行，不低估严重程度）
  - **R2 prompt 覆盖**：`BROWSER_PROMPT` 只列了 8 个 operation，模型不知道 `scroll`/`tabs`/`tab_switch` 存在
    → 按 read/write 分组列全 16 个，并加测试断言“每个 operation 都出现在 prompt 中”
  - **R3 安全边界披露**：子代理的写类浏览器操作不弹审批（既定产品决策）已写入路线图与本文，不改行为
- **全栈 codereview 收口（2 P0 / 4 P1 / 4 P2）**：
  - **P0 视觉回灌打爆纯文本模型**：`maxImagesPerTask` 只看配置不看 provider 能力 → 纯文本模型收到 `image_url` 被上游 400；
    改为同时要求 `provider.capabilities` 含 `vision`，并一次性告知模型“截图因模型不支持视觉而未附图”
  - **P0 验证门可被模板回显绕过**：`<browser_verify>` 的 verdict 正则不要求右引号闭合，模型**原样复述 prompt 模板**即被判 pass；
    改为：正则要求闭合引号、坏 JSON 只采信 fail/unverified、合法 JSON 的 pass 必须至少一条通过断言（否则降 unverified）
  - **P1 `evalFailed` 只增不减**：一次 evaluate 报错会永久污染证据态 → 成功时复位
  - **P1 smooth scroll 点错元素**：`scrollIntoView` 默认动画下紧跟的取框读到滚动前坐标 → 显式 `behavior:'instant'`（取框与滚动两处）
  - **P1 Enter 不提交**：`rawKeyDown` 不产生 keypress/char，表单 Enter 隐式提交失效 → Enter/空格改 `keyDown` + `text`
  - **P1 重连后 console 恒 0（假阴性）**：订阅状态跨连接持久，重连后新连接上 Log/Runtime 未 enable → 加**连接纪元**
    （`BrowserSession.epoch` + `disposeStale()`，重连与关闭共用并回收旧 client/旧进程），controller 记 `boundEpoch` 后重建订阅
  - **P2 console 双通道冒充**：`consoleDomainsReady` 由 `Log||Runtime` 改为只看 `Runtime`，Log 通道状态写入能力说明
  - **P2 prepare 并发双订阅**：并行子代理共享面板上的单例 controller → `prepare` 记忆化
- **收尾评审（对修复本身再评）新增 3 P1 / 4 P2，已修 5 项**：
  - **P1 `tabs` 发错会话**：`Target.getTargets` 是 browser 域命令，却走了 page 视图的 `send` → 真机必然 `-32601`；改为 browser 级 client
  - **P1 构建证据假阳性**：`buildSucceeded` 原先在 bash 返回 ok 时就置位，而后台 bash 无论成败都返回 ok、前台“进程 0 退出 + 输出有错”也算 ok
    → 改为只由 `absorbTestOutput` 的解析结论下发（passed 置位、failed/不可解析回滚），并新增 `hasBuildSucceeded()` 供审计
  - **P1 console 脏态可被洗白**：`display.consoleErrors` 是 drain 增量，读两次（先 3 条后 0 条）会把脏页面当干净页
    → 拆为 `consoleChecked` + `consoleDirty`（任务内粘滞，仅导航后清）
  - **P2 evaluate 语义失真**：审批拒绝被当“断言失败”，而任意 `1+1` 又能清掉真否决
    → 只认 `BROWSER_EVAL_THREW` 与 `display.evalResult` 的**严格布尔**
  - **P2 prepare 并发双订阅**：`tab_switch` 与其它工具并行时，in-flight 的 `doPrepare` 会在 reset 后仍置 `subscribed`
    → `switchTo` 先等上一次 prepare，`doPrepare` 末尾比对 target/session 后才挂监听
  - 附带修掉一个时序窗口：`resetVerificationState` 的 testPlan 预热原为 `void`，模型**首轮**就跑测试/构建时信号会丢 → 改为 `await`
- 回归测试 +7 例（`tabs` 会话归属、`evaluate` 布尔回传、console 粘滞与导航重置、evaluate 失败语义、`buildSucceeded` 三态），
  全量 vitest **3412 passed**（242 文件，2 skipped），`tsc --noEmit` 无错误

### Known limitations

- **后台子代理的证据不入状态机**：`isBackground` 的 Browser 子代理结果只回文本，其 fail 不会触发一票否决（待产品确认后改）
- **旧审批策略对聚合名不命中**：`approval-policy.yaml` 里 `browser_*` 规则对聚合名 `browser` 不再匹配（方向是放宽为弹审批，不是静默放行），
  需自行改写为 `browser*`
- **page target 被外部关闭后无自愈**：用户在浏览器里手动关掉当前标签页时，旧 sessionId 会持续报 “Session not found”，
  需 `tab_switch` 或重连才恢复（后续可在 `Target.detachedFromTarget` 上补自动 forget）
- **并行子代理的 verdict 相互覆盖**：同一轮两个 Browser 子代理一 fail 一 pass 时，后到的 pass 会清掉先到的否决
  （需记录 verdict 来源才能区分，属行为变更，暂记为边界）

## [1.1.0] - 2026-10-25

M8 能力批次：BM25 词法融合、命令安全去绕过、security_scan 污点/SBOM 增强、检索召回增益基线，及批次代码评审收口。

### Added

- **M8-1 · BM25 词法融合路接线**（`src/core/index/hybrid-lexical.ts` + `panel.ts`）：新增 `HybridLexicalController` 维护一份独立 BM25 索引，作为 `FusionSearcher` 的 `bm25` 融合源与向量主索引互补（精确标识符/符号名召回 + 语义漂移兜底）。此前 BM25 只是向量不可用时的**替代**（`resolveEffectiveEmbedProvider` 二选一），二者从不同时参与 RRF；本轮把「语义 + 词法」真正混合起来。主索引已是 bm25（无向量档）时词法分量自动**让路**（size=0），避免重复命中。懒建 + 并发共享 building、空库首用 auto-reindex、fsWatcher 增量转发、配置切换 invalidate 重建。能力补齐路线图见 `docs/capability-roadmap.md`
- **M8-2 · 命令安全去绕过**（`src/core/tools/safety-classifier.ts`）：`classifyCommand` 从「整条命令串正则邻接匹配」升级为**整串规则 + 分段（引号感知 shell 控制符）+ token/标志归一化**双层取最坏，关闭系统性漏判：长选项 `rm --recursive --force`、非相邻标志 `rm --no-preserve-root -rf`、包装前缀 `command/env/nohup rm -rf`、`find -delete` 批量删除、fork bomb `:(){ :|:& };:`、组合命令藏危险段。token 层只新增判定绝不削弱既有结论（先跑整串黑名单，历史正/负例全保留）。新增只读命令白名单 `READ_ONLY_COMMANDS` + `looksReadOnly`（双层设计第一层，供消费者/审计引用）。分类器是 bash/审批门/审批策略/终端池的单一事实源，一处加固全链路受益
- **M8-3 · `security_scan` 增强**（`src/core/security/taint-rules.ts`、`sbom.ts` + `security_scan.ts`）：新增 **semgrep 风格污点规则引擎**（source→sink 行内共现，数据驱动 `TAINT_RULES`），覆盖 SQL/命令注入、XSS、不安全反序列化、路径穿越五类，统一 critical/high/medium/low 分级（命令注入=critical）；新增 **CycloneDX 1.5 SBOM 生成**（从 `package.json` 声明依赖出组件清单 + purl，与 `npm audit` 结果按包名交叉核对标出带漏洞组件）。二者接入 `security_scan` 为 `targets='taint'/'sbom'`，并把各检查器（密钥/静态/污点/依赖/SBOM）严重度**归并为总体风险头**（`总体风险：CRITICAL/HIGH/…`）并入报告与 `display.overall`，供交接门禁消费。全程本地只读、零网络、runner 注入、纯逻辑可白盒测试（新增 `security-taint` / `security-sbom` 测试 + 工具集成用例）
- **M8-4 · 检索召回增益基线**（`src/core/index/recall-metrics.ts` + `scripts/bench-recall.mjs`）：把 M8-1 的混合召回红利**可度量**——新增 `compareRecall` / `evaluateRecallComparison` / `formatRecallComparisonMarkdown`，对同一查询集计算「基线 vs 候选」的 Δhit@k、ΔMRR 与逐查询首个命中名次的**改善/退化/不变**计数（含 miss→hit 新进入前 k、hit→miss 跌出前 k）。runner 加 `--compare <基线dump> <候选dump> --baseline-label vector --candidate-label bm25+vector` 模式，产出增益表写入 `docs/BENCH.md`；TS 与 mjs 双实现交叉断言防漂移。延续「无 dump 不伪造指标」口径，仅对真实检索结果打分。能力补齐路线图（`docs/capability-roadmap.md`）M8-1～M8-4 全部落地

### Fixed

- **M8 批次代码评审收口**（codeview，11 项发现中 10 项修复、1 项核实为误报）：
  - **M8-1 运行期降级双写**（`panel.ts`）：embedder 构造失败降级 BM25 时 `isVectorEmbedPrimary` 仍按配置报向量档，词法分量会建第二份 BM25 与主索引**共用同一 storePath**（交错写撕裂快照 + RRF 同源双票扭曲排序）；改为按 `initCodebaseIndex` 实际产出类型门控并在降级分支 invalidate 分量
  - **M8-2 过度拦截**（`safety-classifier.ts`）：`collectFlags` 把 PowerShell 单连字符长选项逐字母展开，`-Force`/`-Confirm:$false`/`-ErrorAction` 拆出 `r` 把 `del -Force report.txt` 等合法单文件删除**新判为 blacklisted**（用户不可批准）；改为长选项名白名单整体入集，短簇（`-rf`/`-Rfs`/`/s`）照旧逐字符展开，拦截面不缩水
  - **M8-2 只读契约**：`looksReadOnly` 补「动词×改写标志」否决（`sed -i` 原地改写 / `find -exec` 执行任意命令 / `git branch -D` 删分支不再判只读）；裸 `env` 不再因包装器跳过逻辑与白名单自相矛盾
  - **M8-3 假干净**（`security_scan.ts`）：staged 范围静态提示此前恒输出「0 findings」→ 改为如实披露「不适用（≠ 0 findings）」；覆盖度少扫披露（实际检查 N 文件/跳过大文件/800 上限截断）从仅密钥段提升为独立 `## 覆盖度` 段，任何 target 组合不丢失；SBOM 交叉核对三态化（audit 不可用 / 仅传递依赖漏洞未命中声明组件 / 真无漏洞）三种文案互不混用，且 sbom-only 组合也把 audit 严重度并入总体风险
  - **M8-3 杂项**：SBOM deps/devDeps 同名去重键由 bomRef 改为包名（版本范围冲突不再留双条目虚高计数）；`tsql-string-concat` 正则 `(:?` typo 修正为 `(?:`；`maxSeverityOf` JSDoc 与实现（空集返回 undefined）对齐
  - **M8-1 竞态**（`hybrid-lexical.ts`）：`invalidate()` 加 epoch 守卫——在途构建完成时纪元已变则结果作废（不回填 index、不清新轮 building），杜绝旧构建污染新状态
  - 评审项「watcher 空库守卫注释不成立」经核实为**误报**（`watcher.ts` `flush` 确有 `size()===0` 即返回），注释已改写为精确指向该守卫
- 回归测试 +15（分类器过度拦截/只读否决、SBOM 三态与去重、security_scan 覆盖度与总体风险集成、hybrid epoch 竞态），全量 vitest 3336 passed；四道门禁（type-check / lint 0 errors / vitest / bench `codeview-fix-1.0.1`）全绿

## [1.0.0] - 2026-10-25

首个正式版本，汇总 M7 能力批次与全量代码评审加固。

### Added

- **M7-2 · 真实浏览器工具族**（`src/core/browser/` + `src/core/tools/browser.ts`）：经一条 CDP 连接驱动本机 headless 浏览器，提供 `navigate / evaluate / screenshot / console / click / type / wait_for`，让 Agent「看见自己产物的运行结果」；`safetyLevel='external'` 纳入审批门与 `approval-policy.yaml`
- **M7-5 · `security_scan` 工具**（`src/core/security/`）：对「待提交内容（staged diff）+ 工作区跟踪文件」做本地安全扫描，输出 findings 表格（密钥 / 静态提示 / 依赖 CVE），只读不写不上传，`.devseekerignore` 控制噪声
- **M7-6 · 本地嵌入模型档位与检索召回度量**（`src/core/index/model-tiers.ts`、`recall-metrics.ts`）：把散落硬编码的模型常量收敛为单一事实源档位表（worker-embedder / auto-indexer / panel / download 脚本统一取用）；新增 `hit@k` / `MRR` 召回回归指标
- **M7-7 · i18n 引擎**（`src/infra/i18n.ts`）：纯函数、不 import vscode，中文为源语言、英文为覆盖层，core 层与单测可直接依赖
- **M7-8 · 证据矩阵**（`src/core/verification/evidence-matrix.ts`）：按「任务改了什么」判定「什么才算合格证据」，纯判定模块，缺失证据的硬拦/指标/徽章副作用留在 TaskLoop 与验证门
- **工作区多根支持**（`src/core/workspace/roots.ts`）：统一取主根路径，供面板与守卫复用
- **基准测试装置**（`bench/` + `npm run bench` / `npm run bench:recall`）：召回与关键路径基准，产出 `docs/BENCH.md`

### Changed

- 移除 `src/core/router/vision-prober.ts`（能力并入既有路由/工具链，避免重复的视觉探测旁路）

### Fixed

- **全量代码评审加固（P2/P3）**：
  - **webview 面板出口信任**（`git-panel` / `hooks-panel` / `rules-panel` / `preview-panel`）：面板此前直接采用前端回传的 `path` / `url` 去开文件 / 开外链，存在越权打开风险；分别加 `resolveInsideWorkspace` 工作区边界约束、渲染路径白名单、以及面板绑定 URL 比对守卫
  - **logs-panel**：解析器读 `level` 但主 logger 经 `formatters.level` 写字符串 `lvl`（数字 `level` 被替换）→ 级别恒退化为 `info`；改为优先取 `lvl`、回退 `level` 兼容 fallback logger，并从 `extra` 剥离 `lvl`；内嵌脚本 JSON 的 `</` 转义为 `<\/`，防止提前闭合 `<script>`
  - **markdown 解析**：剥白名单标签此前早于代码围栏抽取，会损坏 ``` 代码块内的合法 `<...>` 片段；改为仅在围栏外正文剥标签、围栏内原样保留
  - **liteparse** 首次并发加载竞态：以单一 in-flight Promise 同时充当记忆化与并发共享
  - **perf-probe** pending 映射无界增长：加 FIFO 上限淘汰最旧条目
  - **inline-edit 历史** 异步读-改-写丢失更新：以 Promise 链串行化 record / clear
  - **logger** 注释精确化（multistream 每流 level 为最低阈值而非区间上限）

## [0.9.9] - 2026-10-24

### Fixed

全量代码评审收口（评审报告：`docs/CODE-REVIEW-0.9.9.md`；计划与对照：`ROADMAP.md` §十一 M6）。共 22 项：P0×2 / P1×4 / P2×14 / 补遗×2。

- **M6-0 流式重放（D-01，P0）**：Provider 断流重试与非流式兜底此前会把已交付内容整体再吐一遍，消费端在生成器外累加 → 正文重复落库、工具可能执行两次。新增 `StreamEvent.stream_restart` 撤销契约，重试与降级前发出，TaskLoop 收到后清空本轮文本/推理/工具累积
- **M6-6 撤销协议贯穿（N-01，P1）**：上条的撤销只落在 TaskLoop 内部，旁路与直接消费者仍把作废内容拼进来。新增 `TaskEvent.stream_restart` 并由 TaskLoop 广播；webview 清 DOM/buffer/推理/本轮工具卡（`StreamController.reset` + `resetCurrentAttempt`）；子代理 `runner` 与 `event-bridge` 同步撤销并新增 `subagent_restart`；语义压缩、记忆提炼、PDF 翻译、OCR、reasoning probe 逐点重置累积器（此前语义压缩会**取到作废的那一份摘要**）
- **M6-1 记忆覆盖写（D-02，P0）**：`MemoryStore.load()` 只读一次盘、`persist()` 用本实例快照整文件覆盖 JSONL，同 workspace 三个活实例交错写入 → 记忆条目静默消失。改为「读盘 → 按 `id` 合并（`updatedAt` 大者胜）→ 原子写」，tmp 名加随机后缀并按文件路径串行
- **M6-2 写路径（D-03 D-04 D-07 D-08，P1/P2）**：`search_replace` 三级回退用 `String.replace` 只替换首次命中 → 改错位置且不报错（并绕过 settings 校验、会展开 `$&` 等替换模式），改为按 `MatchResult.index` 切片；`write_file` 智能 append 把**片段**交给要求完整内容的 `validateSettingsEdit`，`.vscode/*.json` 合法写入必失败，改为「旧内容 + 片段」拼完整内容再校验；路径锁 key 归一（`resolve` + realpath）且超时后锁跟随底层 promise settle（上限 60s）；`FileStateCache` 一侧 absPath 一侧 realpath 导致冲突检测被跳过，统一 realpath
- **M6-3 资源收尾（D-05 D-09 D-10 D-11，P1/P2）**：终端 `process.run()` 的 promise 无人接管 → 终端销毁时未处理拒绝最坏重启扩展宿主，改由 `superviseRun()` 转成 `completed`；工具输出心跳定时器移入 `finally`；`combineAbortSignals` 向任务级 signal 挂监听且不移除（长会话累积闭包 + MaxListenersExceededWarning），改为返回 `dispose()` 并在 `finally` 摘除；终端 fallback 超时不带 `timedOut` → 错误码归类错误
- **M6-4 纵深防御与打包（D-12 D-13 D-14 D-20 D-21，P2）**：webview 入站消息零校验、diff 回滚 `relPath` 无边界检查 → 新增 `src/webview/inbound-guard.ts`（`isInboundMessage` 结构守卫 + `resolveInsideWorkspace` 路径守卫 + `Array.isArray`）；打包脚本 `patchSharp()` 原地永久改写仓库 `node_modules` → 只改暂存目录拷贝；`zip` 回退不校验退出码 → 静默产出缺依赖废包，改断言退出码与产物、失败删半成品并非 0 退出，`adm-zip` 显式声明进 `devDependencies`；Markdown `image` 分支未过滤协议 → 与链接同套 `isSafeHref` 白名单；`StreamController` 异常路径不收敛会话 → `task_start` 收敛残留、卸载时 `resetAll()`
- **M6-5 子系统（D-06 D-15 D-16 D-17 D-18 D-19，P1/P2）**：MCP 把子进程任意 stderr 当 transport error → 拒绝所有在途请求（日志多的 server 必踩），改为只记 debug 日志并把尾部 20 行拼进退出原因；`close()` 的 SIGKILL 兜底用 `child.killed` 判断是死代码（`kill()` 后恒 true），改为以 `exit` 事件维护 `exited`；`initialize()` 失败后 `startedHandshake` 不复位导致无法重试；hook 超时只杀 shell，孙进程持有 stdio 时 `close` 永不到来导致 hook 链挂起，改为进程树终止（Win `taskkill /T` / POSIX 进程组）+ 2s 兜底 resolve；checkpoint `index.json` 非原子写；内容池以 utf-8 往返 → 非 UTF-8/二进制文件回滚后损坏，改为全链路 Buffer（含 `coordinator` 与 `sqlite-checkpoint-store`）
- **V-01（待验证项转修复）**：`WorkerEmbedder.embed()` 中 `worker.send()` 同步抛错时 pending 记录与 60s 定时器残留，改为走 pending 的统一 reject 清理

### Changed

- **测试门禁覆盖 webview-ui 纯逻辑用例**：`vitest.config.ts` 的 `include` 增加 `webview-ui/src/**/*.test.ts`。`webview-ui` 自身 `node_modules` 里的 vitest 4 缺声明依赖 `obug`、`npm test` 启动即失败，其 reducer / 组件纯函数用例（41 项）改由根配置托管
- 新增 M6 白盒用例：`stream-restart` / `memory-persist-merge` / `m6-2-write-path` / `m6-3-resource-cleanup` / `m6-4-defense` / `m6-5-review-fixes` / `m6-6-restart-propagation`
- 回归口径：`tsc`（根 + webview-ui）0 error、`eslint` 0 error / 124 warning、`vitest run` 连续两次 216 passed / 1 skipped（217 文件）

## [0.9.8] - 2026-10-24

### Added

- **M5 Harness 一致性与理解力优化**（方案：`docs/plans/m5-harness-comprehension.md`，进度：`ROADMAP.md` §十）：
  - **M5-0 一致性**：`CORE_TOOLS` 补齐提示词提过的工具（`search_web` / `fetch_content` / `fetch_rules` / `trace_error` …，修复 core 档位把教学工具全过滤）；新增 `resolveOutputReserve()` 按上下文窗口夹取输出预留，`ContextManager.inputBudget` 加下限 1，上行 `max_tokens` 同口径夹取（小窗口下压缩恒不触发 → 修复）
  - **M5-1 正确性**：失败子代理的 `editedFiles` 也回传并置位 `delegateUsed`（改动不再对验证门隐身）；`isThinkingRejection()` 只在错误指向参数时熔断 + `resetThinkingSupport()` 可复位；编辑工具新增 per-path 串行锁，`FileStateCache.owner` 跨 owner 写入报 `TOOL_PATCH_CONFLICT`
  - **M5-2 理解力**：`extractKeywords` 改为 CJK bigram + 标识符拆分 + IDF 加权（中文查询 rerank 从“实际关闭”变为生效）；新增 `hit-expansion.ts` 检索二跳（callers/callees/上下游模块）；新增 `task-plan.ts` → L3 `<task_plan>` 计划常驻；`summarizeToolOutput` 结果语义压缩（失败块前置、grep 命中聚类）；同参失败重试机械防护（每指纹最多拦 1 次，命令类/编辑类放行）；子代理结果附 `[commands]` 与失败时的 `[edited files]`；收尾未完成 todo 附提示（不硬拦）
  - **M5-3 观测**：`metrics.jsonl` 新增 `repeatBlocked` / `codeHintsHit` 两项（`devSeeker.showMetrics` 同屏展示，旧记录聚合向后兼容）；节流器每轮 `dispose`；parse-error 原文送达模型；清理死接线；并发上限统一为 `resolveGroupConcurrency()`
- 新增白盒用例（`tests/core/`）：`prompt-tool-consistency` / `output-reserve` / `thinking-degrade` / `path-lock` / `delegate-visibility` / `hit-expansion` / `task-plan` / `output-limits` / `repeat-guard` / `run-metrics`，并扩充 `reranker`（中文 bigram、IDF）。

### Changed

- **M5-C6 恒真断言清理**：`prompt-modules-count.test.ts` 的 `new Set(L0_MODULES).size === 13` 恒为真（数组字面量自带 13 个元素），改为校验“每个模块都真实出现在最终 L0 中且只出现一次 + 任缺一块即不等价 + 两两互不为子串”
- **M1-A 采样参数默认生效**：`TaskLoopConfig.sampling` 透传到 `createMessage`，默认 `temperature 0.2 / topP 0.95 / maxTokens 16384`（`src/core/task/agent-defaults.ts`），新增 `devSeeker.agent.temperature|topP|maxTokens`；此前三者全走服务端默认，同一需求两次运行结果不一致
- **M1-B 思考档位可控**：`CreateMessageOptions` 新增 `thinking` / `reasoningEffort`，`OpenAICompatibleProvider` 注入 `thinking` / `reasoning_effort`（`DEFAULT_FORBIDDEN_KEYS` 改为"显式传入即放行"）；首错 400 自动熔断降级并 warn，避免每次请求重试；新增 `devSeeker.models.<track>.levelN.thinking|reasoningEffort`（`auto` 由任务复杂度决定）
- **M1-C 上下文压缩分级**：阈值改为软 35% / 硬 55%，`charsPerToken` 按 CJK 占比动态估算（纯中 ≈2.0、纯英 ≈4.0），light 压缩按工具类型分级（read_file 12000 / bash 6000 / grep 4000 / 其他 8000）并保留头 70% + 尾 20% + **续读指引**；`MessageHistory` 去掉 `MAX_TURNS=20` 硬截断，改为旧轮次摘要替换
- **M1-D 工具输出分级截断**：新增 `src/core/tools/output-limits.ts`（read_file / search_codebase 24KB、bash 16KB、grep_code 12KB…），在 `applyToolOutcome` 中验证信号采集之后、写入 history 之前兜底，截断文案带"如何获取剩余内容"
- **M1-E 运行埋点**：新增 `src/core/metrics/agent-run-metrics.ts`，每次 `send` 记录 `turns / toolCalls / failures / timeouts / ttftMs / promptTokens / compressedRatio` 到 `.devseeker/logs/metrics.jsonl`，新增命令 `devSeeker.showMetrics`
- **M2 提示词与工具收敛**：L0 新增 `search-discipline` / `evidence-rules` / `failure-policy` / `convergence` 四模块并合并冗余表述，`PROMPT_BUILDER_VERSION` 已 bump；工具契约改由 registry 生成并移入 L1（消除手写列表与真实 schema 的双份真相）；新增工具档位 `core|full`（`devSeeker.tools.profile`，默认 core）；自动检索提示超时 1s → 3s 并在 `activate()` 预热，云端 embedding 优先
- **M3-H 子代理可写并行**：新增唯一可写内置子代理 `Implement`（`TOOLSETS.writer`、超时 600s），其每次写入走**主会话同一审批门 + 同一 checkpoint 会话**（`runner.ts` 透传 `approvalGate` / `auditSink` / `checkpointCoordinator`），`editedFiles` 回传主 loop 并入验证门；`DELEGATE_BLOCKED_TOOLS` 语义不变，新增 `isDelegateBlockedFor(type,name)` 按类型放行；同轮 `Agent` 并行上限 `devSeeker.subagent.parallelLimit`（默认 3），开关 `devSeeker.subagent.writeEnabled`（默认 true，置 false 一键退化为只读）
- **M3-I 图索引修复**：`resolveCrossFileCalls` 旧版用 `graph_symbols.name = callee_name` 精确匹配导致 `resolved=0`；改为 callee 名归一（`Class.method` / `pkg.Func` / `self.foo` 回退末段）+ 同文件优先 + 全库唯一才解析 + 唯一性只统计非测试定义
- **M3-J UI 事件节流**：新增 `src/webview/task-event-coalescer.ts`，`text_delta` / `reasoning_delta` / `tool_exec_output` 16ms 合并、`usage` / `context_stats` 200ms 节流，非缓冲事件先 flush 保证顺序；`onEvent` 补 `postMessage` 分段耗时告警
- **M4-A 理解力短板（D1–D4）**：
  - **A1 检索查询改写（D4）**：新增纯函数 `src/core/prompts/retrieval-query.ts`（`buildRetrievalQuery`），把最近 ≤3 条 user 文本（每条截断 ≤300 字符、去重）与当前输入拼接；`panel.ts` 以 `retrievalQuery` 驱动记忆树 / prefetch / `fusion.search` / 知识库 / `<code_hints>`，跟进轮（"继续"/"这个也改一下"）不再退化为噪声
  - **A2 AGENTS.md 自动发现（D2，对齐 Qoder）**：`RuleSource` 增 `'agents'`，`SOURCE_RANK` 调整为 `nested 3 > workspace 2 > agents 1 > global 0`；`rules/loader.ts` 增读工作区根 `AGENTS.md` 与 `getAgentsMdForFile(relPath)`（monorepo 就近取最近）；`panel.ts buildSystemPrompt` 并入 `allRules` / `selectedRules`
  - **A3 模糊度澄清闭环（D1）**：`reminder-injector.ts` 增 `ambiguityQuestions` 入参与 `RULE_AMBIGUITY_CLARIFY`（priority 75）；`loop.ts send()` 命中 `score>0.6` 时暂存 `pendingAmbiguityQuestions`，`injectRuntimeReminders()` 首轮注入后清空，检测结果真正进入上下文
  - **A4 记忆工具名 + 档位对齐（D3）**：`modules/memory-guidance.ts` 与 `tools/memory.ts` 的 `memory_search` → `search_memory`、`memory` → `update_memory`，与 `memory-policy.ts` 及 `CORE_TOOLS` 一致，core 档位下引导不再指向被过滤的工具
- **M4-B 质量与一致性（D5–D8）**：
  - **B1 融合后 rerank（D5）**：`FusionSearcherOptions` 增 `rerank`（默认 `true`），RRF(k=60) 后经 `keywordRerank(query, fused, { topK })` 重排，`rerank:false` 可回退纯 RRF
  - **B2 token 单账本（D6）**：新增无依赖 `src/core/context/token-estimate.ts`（CJK/2 + 其他/4），`manager.ts` re-export 保兼容且 `estimateTokens` 排除不上行的 `reasoningContent`；`loop.ts` 安全帽改 `estimateTokens(messages)`（CJK 口径），`providers/base.ts countTokens` 复用同一估算器
  - **B3 parse-error → Unverified（D7）**：`VerificationState` 增 `'Unverified'`，`gate.ts` 增 `state==='Unverified'` → 放行 + `parse-error` 警示（置于 Passed/Exceeded 判定之前）；`loop.ts absorbTestOutput` 与 `runHardVerify` 的 parse-error 不再误判 `Passed`/`Exceeded`，并把原始输出尾部（≤1500 字符）经 `injectParseErrorContext` 注入供模型判断
  - **B4 图索引激活期预热（D8）**：新增 `src/core/util/once.ts`（`createOnce` 幂等守卫）；`panel.ts createOrShow` 在 `initDb()` 后 `warmupGraphOnce()`，并使 `fusionWarmupOnce` 复用同一守卫，首轮 `<repo_map>` 更易就绪

### Fixed

- **macOS Intel（darwin-x64）装了不能用**：`onnxruntime-node@1.26` 的 npm 包只发 `darwin/arm64`、`linux/{x64,arm64}`、`win32/{x64,arm64}`，**没有 `darwin/x64` 原生绑定**，而默认 provider 是 local-bert → embedding worker 启动即失败 → `initCodebaseIndex` 抛错 → `search_codebase` 与代码检索提示全线失效（0.9.4–0.9.8 的 darwin-x64 包均如此）。现新增 `src/core/index/embed-capability.ts` 按 `platform/arch` 探测两处 `onnxruntime-node`（顶层 + transformers 嵌套副本）的 `onnxruntime_binding.node`；缺失时 `resolveEffectiveEmbedProvider` 自动降级 `bm25`（带 `fallbackFrom` 标记），`initCodebaseIndex` 对 embedder 构造失败同样退回 BM25，并**每次会话只提示一次**降级原因与替代方案（dashscope / ollama / openai-compatible）；`buildEmbedderAsync` 直接短路，不再白等 30s worker 超时。打包侧同步：无原生库的目标**不再携带 118MB 离线模型**（darwin-x64: 196.4MB → 117.8MB），`scripts/vsce-package.mjs` 每个平台打印「原生 ONNX 可用/缺失」并据此决定是否打包 `models/`；另修 `restoreFiles()` 引用未定义 `onnxBase` 的隐患
- **后台命令残留孤儿进程（T1）**：Windows 上用包装 shell 执行命令，目标进程是**孙子进程**，`child.kill()` 只杀 shell。原实现在 `taskkill /F /T` 之后又排了一个 2s 的**裸 PID 重试**——那时 shell 已退出，该重试对已逃逸的子进程完全无效，反而可能因 PID 复用**误杀无关进程**。现新增 `src/core/tools/process-kill.ts` 统一整树终止，`terminal-pool.ts` 与 `vscode-terminal.ts` 共用；`TerminalPool` 构造时注册 `process.exit` 兜底（`dispose` 摘除），宿主异常退出也不再留孤儿；`vscode-terminal` 的 `timeoutMs` 分支此前只对 shell 发 SIGTERM（超时后命令仍在后台跑），同样改为整树终止
- **测试侧不再制造孤儿**：`terminal-pool.test.ts` 新增「整树终止（心跳文件停止增长）」与「exit 兜底钩子注册/摘除」用例；原先的 kill 用例用**固定 sleep** 后终止，在慢机高并发下会正好落在包装 shell 创建子进程的窗口里（`taskkill /T` 的快照枚举与创建并发 → 子进程逃逸、锁住 cwd、临时目录无法清理），改为轮询到目标命令真正输出 `ready` 后再 kill
- **M4-C 白盒测试与验证门禁**：新增 D1–D8 逐项白盒单测（`retrieval-query` / `rules-agents-md` / `token-estimate` / `once` / `memory-guidance` + 扩充 `reminder-injector` / `task-loop-reminder` / `fusion-searcher` / `context-manager` / `verification-gate`），`tsc` 0 错、`lint` 0 error、`vitest` 全绿（2873 passed / 8 skipped）
- **测试临时目录不再堆积（T2）**：新增 `tests/helpers/tmp.ts`（`makeTempDir` / `makeTempDirSync`），在模块加载时注册 `afterAll`，于本测试文件结束时按 10 次 × 200ms 退避重试删除自己建的目录；`graph-index` / `graph-sync` / `sqlite-storage` / `sqlite-vector-store` / `skills-dedup` / `bash` 六处 `mkdtemp` 改用它（其中 `bash` 原先只有 3×500ms 重试，句柄滞后时删不掉）。此前每跑一次全量会在 temp 下新增约 90 个空壳目录（`graph-test-*` 38 / `sst-*` 28 / `svt-*` 19 / `skills-dedup-*` 4 / `dualmind-bash-*` 1），现连跑 3 轮全量为 0
- `sqlite-db.ts` better-sqlite3 打开损坏库时 `pragma` 抛错后未关闭原生句柄，残留句柄锁住文件导致 quarantine `renameSync` 在 Windows 报 `EPERM/EBUSY`（损坏自愈失效）：catch 内先 `nativeDb.close()` 再降级 sql.js
- `sqlite-vector-store.ts` `cosine_distance` 注册用模块级布尔标记，只有首个连接注册成功、后续连接静默回退 JS 全表扫描（损坏记录被跳过）：改为 `WeakSet` 按原生连接去重；`search()` 补零向量提前返回空（与 JS fallback 一致）
- `memory/store.ts` `persist()` 原子 rename 在 Windows 目标被瞬时占用时报 `EPERM/EBUSY` 致"记忆持久化失败"：新增 `renameWithRetry`（有限退避重试）
- `vitest.config.ts` 默认 `threads` 池下 better-sqlite3 原生模块在 worker_threads 退出时触发 `0xC0000005` 段错误：改用 `pool: 'forks'`（子进程隔离），全量用例稳定通过
- `tests/core/bash.test.ts` 的 PS2 卡死拒绝用例是 POSIX-only 行为（`checkCommandParseComplete` 在 `win32` 按设计 fail-open）：加 `it.skipIf(process.platform === 'win32')` 平台跳过
- `tests/core/get-terminal-output.test.ts` `wait_seconds` 高并发下 Windows `node` 冷启动超出 5s 造成假失败：`wait_seconds` 放宽到 12s、用例超时 25s
- 子代理 `bash` 写守卫的错误文案不再暗示"所有子代理都只读"：明确编辑必须走编辑工具（写前快照与审批门在那里），bash 写权限恒不放宽，否则可绕过 `approvalGate` / checkpoint
- 子代理结果正文补上 `[edited files: …]` 清单，主 Agent 不再只能靠 git diff 反推可写子代理改了什么

## [0.2.4] - 2026-08-05

### Fixed

- 用户在审批卡片挂起期间点 Stop 导致任务永久挂死：`ToolRunner` 的 `approvalGate` 裸 `await` 未与 `ctx.signal` 竞速，`approvalPending` 也未监听 abort。`ToolRunner` 改为 `Promise.race` + `ctx.signal`，Panel 的 `approvalPending` 登记时挂 `abort` 监听，`abort` 分支同时调 `cancelAllPendingApprovals` + `cancelAllPendingAsk` 兜底清理一切挂起的用户交互
- Plan 模式弹窗"批准并切回 Agent"后模型仍输出确认文本、不直接执行：`create_plan` 的 `onPlanWritten` 钩子返回 `void` 把用户决策丢弃，`tool_result` 硬编码为"下一步建议：用户批准后切回 Agent 执行"。改为返回 `PlanWrittenOutcome`，根据用户是否批准生成不同 `tool_result`（批准→"用户已批准，请立即执行，不要再询问"；未批准→"用户选择继续打磨"）
- 模式切换后模型在同一轮里看到互相矛盾的信号（工具清单已按新模式放开，system prompt 还写着旧模式约束）：`TaskLoop` 新增 `replaceSystemPrompt` / `appendSystemNote`，Panel 新增 `syncModeToActiveLoop`，在 `promptApprovePlan` 批准路径、`handleSwitchToAgentAfterPlan`、`approveSwitchMode`、`handleSetModeFromUser` 四个切模式入口同步重建 prompt 并追加模式切换说明
- Plan 模式 prompt 要求 Interview Phase 分阶段需求收集，但 `ask_user_question`（`safetyLevel='external'`）不在 Plan 白名单，模型根本调不到提问工具：`PLAN_EXTRA_ALLOW_TOOLS` 加入 `ask_user_question`
- Plan 批准切回 Agent 后 plan 路径要等下一轮才注入：批准时立即通过 `syncModeToActiveLoop` 的 note 把 plan 路径 + 立即执行指令写入 system prompt 末尾，模型当轮即可开始执行第一步

## [0.2.3] - 2026-08-02

### Fixed

- 推理过程中点击停止/暂停按键无响应：`runUntilTerminal` 的 STREAM_BROKEN 退避等待从不可取消的 `setTimeout` 改为可取消的 `sleepWithAbort`，用户点 Stop 后立即中断退避
- `runUntilTerminal` 循环每轮入口缺少 `signal.aborted` 检查：工具执行完成后进入下一轮前不检查用户是否已停止
- `runOneTurn` 入口缺少 `signal.aborted` 检查：预处理阶段（特别是 `compactWithSummary` LLM 回环调用，最长 10s）忽略用户停止信号
- `buildEditContextForTurn` 调用前缺少 `signal.aborted` 检查：CodebaseIndex 查询期间无法响应停止
- `compactWithSummary` 流消费循环缺少 `signal.aborted` 检查：Provider yield 的 abort 事件被忽略，不立即退出
- 中断任务需点击两次才生效：用户主动中止被误判为可重试错误后触发 fallback 自动重启任务。`TaskLoop` 的 abort 返回路径原本不带 `errorCode`，Panel 侧 `classifyErrorCode('')` 兜底判为 `timeout`（`next_level`），进而轮换 API Key 或降级到下一 Level 并创建新 `TaskLoop` 重跑同一任务
- 新增 `aborted` FailoverReason 及 `no_fallback` 策略，`classifyErrorCode` 优先识别 `TASK.LOOP.ABORTED`（精确匹配 `LOOP.ABORTED` 以避免误伤 socket 的 `ECONNABORTED`）
- `TaskLoop` 三处 abort 返回路径补齐 `errorCode: TASK_LOOP_ABORTED`；新增 `isAbortedByUser()` 供 Panel 在 `send()` 返回后判定用户中止（`abortController` 在 finally 中被置 null，故用独立标志位留存）
- Panel 的 try / catch 两处 fallback 入口新增用户中止守卫，中止后不再重启任务
- 任务启动窗口期（`send_user_input` 到 `this.taskLoop = loop` 之间的多次 await）收到的 abort 不再被静默丢弃：新增 `pendingAbort` 预约标志，`TaskLoop` 就绪后立即兑现；`abortController` 提前至构造时创建，`abort()` 去掉 `running` 守卫，`send()` 入口检查预约中止

## [0.2.2] - 2026-07-28

### Changed

- DeepSeek 模型默认升级到 V4 系列：`deepseek-v4-flash`（主力）/ `deepseek-v4-pro`（推理）
- 旧名 `deepseek-chat` / `deepseek-reasoner` / `deepseek-coder` 自动映射到 V4（已于 2026-07-24 停服）
- 更新 DeepSeek 定价参数（input 1 / output 2 / cached 0.02 CNY per M tokens，按 V4-Flash）
- provider enum 补齐 `openrouter` / `qwen-code`，与 `PROVIDER_TYPES` 8 项对齐

### Fixed

- 新安装用户填 API Key 后无回复：registry `buildProvider` 现从 `resolveApiKeys` 取首个 Key，避免实例带 `placeholder` 发 401 请求
- 幻影 L2/L3 Provider 注册：`readLevelConfig` 在 provider 为空且 level>1 时返回 undefined
- Webview ModelConfigPanel 与 VS Code Settings 页显示不同步：`pushModelConfig` 统一用 `PROVIDER_DEFAULTS` 兜底
- Provider 切换时 baseUrl 写空字符串污染 settings.json：空 baseUrl 改走 undefined + 兜底
- 无凭证 Provider 照样发注定失败的请求：`startTask` 前加 `hasUsableCredentials` 守卫，直接给出配置引导
- apiKey 掩码字符 `••••••••` 兜底过滤，防止意外写入 settings.json

## [0.2.1]

### Added

- 自主 AI 编码 Agent，支持 34+ 内置工具
- 双模型智能路由（LLM + VLLM），三级降级链
- 多 Provider 支持：DeepSeek / OpenAI / Anthropic / Qwen / Ollama
- 语义代码库索引（本地 BERT 嵌入 + BM25 保底）
- 四位一体模式：Agent / Plan / Debug / Ask
- 子代理系统：Research / Browser / Guide / Verify
- 联网研究：Tavily + 博查 + DuckDuckGo + Jina Reader
- Checkpoints & 回滚：自动快照、三粒度回滚、时间线面板
- Rules 系统：双源加载、glob 匹配、模式决策规则
- Skills 系统：/commit / /review / /refactor 可复用工作流
- Hooks 引擎：pre/post 生命周期事件
- Inline Edit：Ctrl+Shift+I 零对话改写
- Prompt Cache：四层稳定区排序，≥60% 缓存命中率
- 工具自愈 + 容错重试链
- MCP（Model Context Protocol）客户端支持
- SQLite 持久化（session / cost / usage）
- 成本追踪面板 + 性能探针

### Fixed

- 初始版本无修复记录
