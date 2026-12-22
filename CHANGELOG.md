# Changelog

All notable changes to DevSeeker will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.9.7] - 2026-12-22
### 记忆 / 检索 / 图索引基座修复与安全加固
- **记忆并发与数据安全**：记忆 JSONL 增加跨进程文件锁（stale lock 清理 + token 校验）与锁内 update patch，跨窗口并发写不再静默丢更新；create/merge 去重移入 scope 锁内；损坏 JSONL 行/非法记录写入 `*.invalid.jsonl` quarantine；加载时过滤不安全记录；安全扫描覆盖 title/content/keywords 与 create/update/createSystem/自动提炼；系统类别记录禁止工具层更新/删除；修复写入后路径归一化丢失、每会话提取预算跨会话清零、CJK 查询召回与 embedder 后置就绪导致记忆缺少向量等问题。
- **检索与索引生命周期**：向量索引重建改为 staging 表 + 成功后原子替换，单文件更新改为事务型 `replaceFile`，embedding 失败保留旧索引；auto-indexer 修复 manifest 精确快照、24h 跳过、缺失 manifest、截断扫描误删、embedding 指纹键名与 onScan 重建快照；Hybrid BM25 首次加载/手动重建对账；`codebaseIndex.maxFiles` 可配置且截断有状态提示；扫描器按字典序稳定截断。
- **检索质量与边界**：AST chunk 携带符号元数据并贯通 SQLite/BM25/搜索输出/重排；超长单行硬切与 chunk id 哈希防碰撞；BM25 增加体积保护、snake_case/camelCase 索引侧子词召回；BGE/E5 输入前缀分离；OpenAI/Worker/SQL 向量维度校验一致；负余弦分数重排修复；查询扩展过滤文件扩展名；实际检索文本在 rerank 前补齐。
- **图索引与 Repo Map**：提取器修复嵌套调用、class/impl 归属、箭头/函数表达式、Go method、Java receiver、Python/Go/Rust 限定名、TS/JS/Python 相对 import、re-export、纯 import 文件与 Python 绝对 import（resolver 确认文件存在）；新增 member 调用标记、import-aware 跨文件消歧、同名定义变化时重置旧边；修复 `maxSymbols` 增量判断、`maxCalls` 限制、文件替换事务与老库 `is_member` 迁移；`.jsx` 接入 TSX grammar；持久化图启动按 manifest 对账（新增/删除/修改/截断保护）；Repo Map 裸目录 focus、无热度全局回退、focus 定义展示与成员域 brief 去嵌套。
- **评测与验证**：`evals/` 扩至 25 条任务（含 successCriteria 与理解类内容断言），runner 记录 token/工具失败率/超时/重试/测试完整性/内容断言；新增 `eval:compare` 离线 A/B 对比脚本；`verify:optimization` 不再把合成召回 selftest 表述为真实 recall 质量；测试完整性增加测试文件/配置基线、`.skipIf`/`.runIf`/条件跳过、恒真断言识别与测试路径覆盖。

**验证**：`tsc --noEmit`、eval tsconfig、`node esbuild.mjs`、`node out/cli.js --help` 通过；全量 vitest 380 文件 / 4770 passed / 2 skipped；唯一失败为当前评审沙箱向 `~` 写临时目录触发 `EROFS`（环境限制）。ESLint 0 error。

## [3.9.6] - 2026-12-21
### Agent 理解与编码能力优化（WP-01～WP-12）
- **评测与验收自动化**：新增 `evals/` 真实模型端到端评测入口与 `docs/EVAL.md`；新增 `tests/core/optimization-acceptance.test.ts`（12 个确定性验收用例）与 `npm run verify:optimization` 聚合验收脚本，生成 `docs/OPTIMIZATION-VERIFICATION.md` / `.json`（目标对照、WP 矩阵、关键指标快照与失败详情），真实模型指标明确标为“需真实评测”。
- **工具面治理**：`CORE_TOOLS` 收窄到 25 个核心工具；16 个团队调度工具拆入 `TEAM_SCHEDULE_TOOLS`，仅协作开启 + `team` 模式放行；`create_plan` / `update_plan` 仅 Plan 模式可用；MCP `external` 工具在 core 档位放行且仍受 Plan/Ask 只读边界约束；Panel `toolFilter` 与 L1 toolContracts 使用同一门控参数。
- **编辑上下文与验证门**：主 loop / 成员 loop / 子代理接线 `codebaseIndex` 与图索引，编辑上下文升级为 LSP → GraphIndex → 多语言正则兜底；新增 `test-integrity` 写前测试基线快照与验证门拦截（删除测试、新增 skip/only、减少用例/断言）；新增收尾前只读自动 Review（阈值可配，单任务最多一次）。
- **多文件编辑底座**：新增 `apply_patch` 工具（Add/Update/Delete 多 hunk 解析、内存求值、失败回滚）与统一 `extractEditTargets`；checkpoint、路径锁、FileStateCache、scope-guard、子代理工具集、验证信号跟踪、编辑上下文/诊断、Panel 多文件 diff 与 Webview 按文件 revert 状态全链路适配。
- **Prompt / 检索 / 记忆**：新增 Anthropic / OpenAI / 推理模型 Prompt variant 与 `providerType` 回退；`FusionSearcher` 支持可插拔 QueryExpander / Reranker（符号查询确定性扩展），`GraphSearchSource` 扩展标识符与 callers/callees，召回夹具扩到 100 条真实路径；记忆新增去重合并、命中统计、置信度/被取代过滤、衰减排序与独立提炼模型/调用上限。
- **安全、MCP 与运行时**：bash 接入 OS 级沙箱（Linux `bwrap` / macOS `sandbox-exec`，默认禁网、`enforce` 无后端失败关闭）；MCP 新增 SSE / Streamable HTTP transport 与 `McpManager` 宿主接线（`.devseeker/mcp.json` 热重载、未信任工作区拒绝）；新增不依赖 VSCode 的 `HeadlessAgentRuntime` 与 `out/cli.js`（`npm run cli`）；拆分 `loop.ts` / `panel.ts` 公共类型、纯函数与编辑 Hook（保持兼容 re-export）。
- **验证**：`npm run verify:optimization` 抽查验收 12/12、步骤 8/8 通过；全量 vitest 370 文件 / 4670 用例通过（2 skipped）；type-check、evals type-check、bench、recall selftest、build 与 CLI 冒烟全部通过；4 平台 VSIX 打包通过。

## [3.9.5] - 2026-12-16
### 请求体超限恢复与最大循环轮次设置修复
- **请求体超限恢复**：payload 解析失败修复重试保留 system prompt 与工具 schema，保护性内容超过 64KB 收紧预算时发送尽量折叠后的较小 body，不再报误导性的 `maxRequestBytes=65536`；无法缩小时保留原始 payload 错误。
- **任务/成员上下文恢复**：`TaskLoop` 遇到 `PROVIDER.REQUEST.TOO_LARGE` / `PROVIDER.RESP.CONTEXT_OVERFLOW` / `PROVIDER.REQUEST.PAYLOAD_INVALID` 时自动折叠历史上下文并重试（最多 2 次）；常驻成员最终仍失败时自动重置其会话上下文并清空持久化 context，后续任务无需重建/刷新团队即可继续派发。
- **最大循环轮次设置修复**：修复设置页“最大循环轮次”输入框未绑定配置导致设置不生效；新增 `set_max_turns` / `max_turns` 协议读写与 25–500 夹取，非法值回落 150；修改后当前主任务立即更新，VS Code 原生设置变更同步生效。
- **测试**：新增 provider 修复重试、TaskLoop 上下文恢复、成员上下文重置、设置页与宿主 `maxTurns` 读写回归用例。

## [3.9.4] - 2026-12-15
### 写作用域闭环、会话回放、摘要与 embedding 稳定性优化
- **成员 Bash 写作用域**：新增 `devSeeker.collab.bashWriteScopeEnforcement`（默认 `block`）拦截显式越界写；依赖安装仅对 lockfile/node_modules 目标豁免，混合命令中的其它越界目标仍拒绝；bash 实际执行写入（含后续非 0 退出）计入 `changedFiles`/`bashChangedFiles` 来源。
- **verify_task 验收闭环**：工作区外文件必须由 Leader 在 `leaderOwnedPaths` 认领，否则 `scope=fail`；`git diff` / tier / 证据指纹只使用工作区内文件，避免 `/tmp` 路径导致 `git diff --check` 失败或指纹过期；新增 `scopeExternalFiles/scopeExternalUnapproved` 审计与结构化失败日志。
- **任务收敛与协作（3.9.3 修复的复核补强）**：保持无进展/预算/轮次上限不触发跨级降级；`send_message` 同步等待补齐超时；语义摘要缺少 XML 时重试一次并带响应预览；成员压缩默认阈值 0.30/0.45、保留 1 轮，并尊重用户显式主策略/路由级配置。
- **会话回放清洗**：新增 `mergeReplayMessages` 过滤过期/重复/边界重叠事件；重叠裁剪仅处理 >=2 条；`SessionEventStore.appendTurn` 写入侧仅按最新事件做 5s 幂等去重；清洗日志补充基线事件信息。
- **索引与可观测性**：Ollama embedding 超时不再重试且单次超时立即熔断（配置描述同步）；工具失败日志补充 `resultPreview`/异常摘要；验证 `parse-error` 日志补充 `outputTail`。
- **测试**：新增/更新 verify 作用域与外部文件、bash 写分析与混合命令目标豁免、会话回放清洗与写入幂等、成员压缩策略优先级、摘要格式重试、Ollama 超时熔断等回归用例。

## [3.9.3] - 2026-12-15
### 任务收敛、团队协作与摘要可靠性根治
- **无进展收敛不再错误降级**：新增 `TASK.NO_PROGRESS` 错误码；`TASK.NO_PROGRESS` / `TASK.BUDGET.EXCEEDED` / `TASK.LOOP.INFINITE` 统一分类为 `task_stopped`（`no_fallback`），避免 L1→L2→L3 三级重复空转消耗 token。
- **进展判定补全**：成功执行的新 bash 命令、协作状态推进工具（verify_task/team_task_update/assign_task/send_message 等）、无路径检索新查询、编辑后重读计为进展；用户 steering 与协作邮箱消息重置连续无进展计数。
- **团队协作死锁修复**：成员发起 `request_clarification` 时若 Leader 正阻塞在 `assign_task(wait=true)` 或 `send_message`，立即提前释放等待把“需澄清”结果交回 Leader；成员任务保留并在最终完成时改走 parent 邮箱汇报；`send_message` 同步等待补齐 620s `executionTimeoutMs`。
- **语义摘要分块容错**：按块字符量计算每块输出 token（4096..16384），不再统一压到 2048；单块 `reason=length` 时自动二分重试并合并，不再整单丢弃；摘要超时默认提升到 60s。
- **verify_task 作用域豁免**：新增 `leaderOwnedPaths` 参数与 `evaluateVerifyScope` 纯函数；自动记录 Leader 成功代改路径（限任务创建后）并写入 `scopeExempted` 审计；失败信息明确引导补传，消除越界配置导致的 verify/accept 死循环。
- **AST chunker 可诊断与兜底**：保留 `require` 原始异常与模块导出形态；增加 `createRequire(__filename)` 加载真实 node_modules 与 `out/tree-sitter.wasm` 本地定位兜底。
- **测试**：新增/更新收敛、failover 分类、MemberRuntime 提前释放、语义摘要分块重试、send_message 超时、verify_task 作用域豁免等回归用例。

## [3.9.2] - 2026-12-14
### Agent 效率优化、安全加固与用户级技能目录修复
- **团队工具超时**：为 `wait_agent` / `request_clarification` / `verify_task` / `assign_task` 声明与内部等待上限匹配的 `executionTimeoutMs`，避免长等待被默认 30s 误杀。
- **沙箱终端稳定性**：沙箱前台/后台命令统一走 `child_process` 降级；用户可见终端保留 shell integration 并新增无事件看门狗（仅只读命令自动回退重试）。
- **语义摘要可靠性**：摘要请求强制 `thinking:'off'`、`maxTokens` 提升到 16384，并加入连续失败熔断，避免 `reason=length` 截断循环失败。
- **协作流程收敛**：`verify_task` 支持只读评审任务；`team_task_update` accept/cancel 幂等；`assign_task` 增加写作用域失配预警；成本摘要推送 300ms 节流。
- **任务级预算与无进展收敛**：新增 `agent.taskMaxTokens` / `agent.taskMaxDurationMinutes` / `agent.taskNoProgressTurns`（默认 25），超限以 `TASK.BUDGET.EXCEEDED` 收口；事件合并与 checkpoint 轻量快照/串行写库降低热路径开销。
- **索引与网络**：Ollama embedding 连续失败熔断；`codeHints` 超时/失败冷却；`fetch_content` 手动重定向逐跳 SSRF 校验（含 Jina 代理白名单处理）；`grep_code` 支持单文件路径；`read_file` 受控放行 `/tmp` 日志并限制大小/后缀/防符号链接逃逸。
- **安全加固**：修复 `update_plan` 路径穿越/正则注入；修复 `write_file` / `append_file` / `translate_pdf` / checkpoint 回滚的符号链接逃逸；未信任工作区跳过 hooks 与 approval-policy；补充路径与重定向回归测试。
- **用户级技能目录**：支持 `skills.globalDir` 的 `~` 展开与相对主目录归一化；修正设置更新层级（workspace 覆盖优先）、设置写入与打开目录/重载竞态；新增外部目录 watcher 与技能列表自动刷新；`defaultScope=global` 且禁用用户级目录时隐式默认回落 workspace。
- **指标**：扩展 `activeDurationMs` / `wallClockMs` / `summaryFailures` / `terminalFallbacks` / `waitAgentTimeouts` 指标口径并纳入 `showMetrics`。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 352 文件 / 4548 用例通过（2 skipped）；eslint 变更文件 0 error；4 平台 VSIX 打包通过。

## [3.9.1] - 2026-12-14
### 卡死收口、交互可达与会话存储增量优化
- **错误分类修复**：`classifyErrorCode` 兼容点号形式 `PROVIDER.STREAM.BROKEN` / `PROVIDER.NET.OVERLOADED`（此前 stream broken 被误判为 timeout）。
- **任务收口防死锁**：`same_level_retry` 仅在确有恢复路径时抑制 `task_end`，否则必须转发错误事件；`context_overflow` 同级压缩重试增加次数上限，避免无限递归与 UI 永久 running。
- **交互可达性**：webview `ready` 先恢复 `history` 再重放待审批/待提问，避免重放卡片被清空；`get_terminal_output` 等待接入 `AbortSignal`，`ITerminalPool.waitFor` 支持取消并清理监听/定时器，Stop 即时返回。
- **进程终止统一**：新增跨平台 `createProcessTreeTerminator`（POSIX 进程组 + 后代枚举，Windows `taskkill /F/T`）；bash 降级路径超时/中止改为 SIGTERM → 150ms 排空 → SIGKILL 并释放 stdio，hook 执行器复用同一工具。
- **流式收口**：`StreamParser.hasFinishReason()` + OpenAI 兼容 Provider 在 `finish_reason` 后提供 300ms 尾块宽限窗口，网关不发 `[DONE]`/不关连接时不再干等 15s 误判断流，同时保留连接报错重试契约。
- **会话库归一化与增量保存**：schema v17 新增 `session_messages` 归一化表，`saveSession` 先让出事件循环并分块序列化，末尾追加只写新增消息行、前缀改写/缩短重建；写操作队列串行化；schema v18 增加 `messages_fingerprint` 跨实例增量安全校验。
- **旧数据后台迁移**：面板空闲时分批把旧版 `sessions.messages` JSON 迁移到归一化表（与任务/VACUUM 互斥、失败退避、完成打标），保留旧行回退读取兼容；删除/清空/裁剪级联清理消息行。
- **测试**：新增 task_end/交互重放/等待取消/进程树超时/流式 finish 宽限/会话归一化与跨实例指纹等回归用例。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 343 文件 / 4506 用例通过（2 skipped）；eslint 0 error；完整构建与 4 平台 VSIX 打包通过。

## [3.9.0] - 2026-12-14
### 卡死修复、启动优化与会话库维护
- **Stop 即时中断**：`AbortSignal` 贯通 bash → 终端管理器，前台/后台/child_process 降级、用户可见终端全部即时收口；修复点击停止后仍等 1–2 分钟的问题。
- **SQLite 后端加固**：新增宿主内置 `node:sqlite` 后端（better-sqlite3 ABI 不匹配时不再退化 sql.js）；按路径引用计数共享连接、realpath 归一、异步 `close()` 等收口；写盘失败 1s/3s/10s 退避重试。
- **安全兜底**：原生后端在已有库上打开失败（锁/权限/未知错误）时拒绝可写 sql.js 回退，改为内存 stub + 明确告警；损坏库仍走 quarantine；非普通文件路径直接拒绝。
- **启动优化**：会话库改为面板打开时懒加载；checkpoint GC 延迟 30s + 24h 去重；autoIndex 延迟 5s；索引状态/图预热延后；首屏不再重复加载 100MB+ 索引库。
- **索引/流式热路径**：图索引按「文件 + 旧/新符号名」定向解析与删除重连；partial JSON/参数 join 300ms 节流；临时文件按 toolCallId 串行写；`tool_args_delta` 16ms 合并后再 postMessage。
- **会话库维护**：`compaction_checkpoints` 每 owner 50 条/30 天、`session_events` 每流 200 条/14 天、`compaction_events` 每 session 50 条/30 天并瘦身 before/after 快照；面板空闲后延迟清理 + 按碎片阈值 VACUUM（副本演练 134MB → 70.7MB）。
- **测试**：新增 node:sqlite / sql.js 强制后端、close 在途写盘、共享连接引用计数、图索引删除重连、会话库维护等回归用例。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 335 文件 / 4483 用例通过（2 skipped）；eslint 0 error；完整构建通过。

## [3.8.3] - 2026-12-11
### 大型项目长任务理解力修复：预算派生、任务台账与摘要分块
- **请求体预算按窗口派生**：`devSeeker.agent.maxRequestBytes` 默认改为 0（自动），由模型上下文窗口折算（窗口 25%，夹取 64KB~1MB）；新增 `effectiveContextWindow` 统一主 loop / 压缩 / 子代理口径，避免小窗口模型输入预算被压到 1 token 而每轮误触发压缩。
- **工具结果分级截断**：按工具类型设置上限（`read_file`/`search_codebase` 16KB、`bash`/`get_repo_map` 8KB、`grep_code` 6KB），替代单一 8KB 一刀切，减少大文件读取被截断后反复重读。
- **语义摘要分块 map-reduce**：待摘要历史按消息边界切块逐块摘要后合并，单块失败整体回退机械压缩；摘要请求 system prompt 仅保留前 4KB，避免摘要请求自身被裁。
- **任务感知压缩**：当前任务 prompt 与所有 steering 永不进入摘要；heavy 级别语义摘要写回 history 并跳过机械折叠，medium 级别加 60s 冷却。
- **任务台账**：新增 `task-ledger`，跨折叠记录已读文件、已改文件与失败命令，每轮追加到本轮最后一条 tool 结果尾部（不改 system / 已发送前缀，保持前缀缓存），4KB 内。
- **重复失败硬拦截**：同一命令累计失败 8 次即停止；命令指纹按工作区根归一化路径写法（`cd X && ...`、重定向差异统一），代码修改后允许重跑。
- **工作区路径归一化**：新增 `path-normalize`，记忆加载与注入时把「basename 相同但已不存在」的旧绝对路径替换为当前工作区根；新增 `scripts/migrate-workspace-paths.mjs`（支持 `--dry-run` / `--include-specs`）批量迁移 `.devseeker` 内残留旧路径。
- **Bash 路径提示**：命令因路径不存在失败时，直接提示当前工作区根与相对路径用法，避免 `ls -d` 探测旧路径的死循环。
- **字节预算可观测**：指标新增 `byteBudgetFolds`、`droppedMessages`、`maxRemovedMessages`、`droppedSegments`、`toolResultBytes`、`maxToolResultBytes`。
- **嵌入输入上限**：新增 `devSeeker.codebaseIndex.embedMaxInputChars`，超长分块按上限截断，避免嵌入静默失败。
- **tree-sitter 加载加固**：从多种导出形态筛选可用 `Parser`（`mod.Parser` / `mod.default.Parser` / `mod.default`），修复线上 `Parser.init 缺失`。
**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 通过；eslint 0 error；完整构建通过。

## [3.8.1] - 2026-12-08

### worktree 合入安全、跨进程租约与事件清理修复

- **worktree 合入校验**：patch 应用前按任务写作用域检查变更文件，作用域外拒绝并保留 worktree；合入前备份受影响文件，任务 meta 记录 worktree、文件与备份路径。
- **临时文件安全**：worktree 目录 0700、patch 0600；未跟踪文件跳过 `.env`、密钥、证书、软链与特殊文件；拒绝 symlink/submodule patch。
- **合入并发**：进程内 merge queue + `.devseeker/locks/worktree-merge.lock` 跨窗口锁，避免多个成员同时 `git apply`。
- **隔离逃逸**：worktree 模式下 Bash/编辑工具无条件拒绝工作区外路径；无法解析写入路径的 Bash 命令直接拒绝。
- **Bash 识别修正**：按 shell 片段/命令位置分析，`cat src/rm.ts`、`grep cp` 不再误报；`find -delete/-exec` 正确识别。
- **事件清理**：session_events 只使用带 after 快照的压缩事件计算 replay 基线，避免误删旧基线所需事件。
- **后端能力**：SQLite 暴露 `backend/crossProcessSafe`；sql.js 下写租约退回进程内并告警。
- **worktree 生命周期**：创建失败自动清理，7 天以上残留目录自动回收；patch buffer 提升到 128MB。
- **会话修复**：显式 Repair 对非前缀/分叉快照增加确认，避免覆盖回放外的新消息。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 325 文件 / 4423 用例通过（2 skipped）；eslint 0 error；完整构建通过。

## [3.8.0] - 2026-12-08

### 任务级 git worktree 强隔离

- 新增 `devSeeker.collab.taskIsolation`：`shared`（默认）或 `worktree`。
- 写任务在独立 git worktree 中执行，Bash、脚本、编译器与编辑工具写入互不干扰。
- 基线自动纳入已跟踪的未提交修改，并复制主工作区未跟踪源码；`node_modules/.venv/venv` 以软链共享。
- 任务完成后导出 binary patch 并应用回主工作区；冲突时保留 worktree 并让任务失败，避免静默覆盖。
- 任务失败/中断/创建失败自动清理 worktree；启动时 `git worktree prune` 回收失效元数据。
- worktree 内禁止依赖安装，避免穿透 `node_modules` 软链污染主工作区。
- `TaskLoop` 支持空闲时切换 `workspaceRoot`；指标固定写主工作区。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 325 文件 / 4420 用例通过（2 skipped）；eslint 0 error；完整构建通过。

## [3.7.1] - 2026-12-08

### 事件保留、成员回放、安全恢复与跨进程写租约

- **session_events 独立保留策略**：新增 `agent.sessionEventMaxPerSession`（200）与 `agent.sessionEventRetentionDays`（14）；压缩基线之前的事件优先清理。
- **成员回放**：schema v15 为 session events 增加 `scope/owner_id`，成员每轮写入独立事件流；压缩回放可选择主 agent 或成员，并在 after 快照后叠加同流后续 turn。
- **安全自动恢复**：会话加载时仅在「快照是回放前缀」时自动补齐并备份；快照有回放外内容或分叉时只告警。新增 `agent.sessionRecoveryMode`（off/warn/auto）。
- **跨进程写租约**：schema v16 新增 `write_reservations`，支持多窗口共享、20s 心跳、60s lease 过期回收；SQLite 增加 `busy_timeout`。
- **Bash 写入分析**：识别重定向、`tee`、`sed -i`、`mv/cp/rm`、git 写操作与包管理器锁文件；Bash 写入同时校验成员自身写作用域与其他任务 reservation，无法解析路径时按 `writeScopeEnforcement` 保守处理。
- **评审修复**：主 agent 回放不再误选成员事件；自动修复增加会话切换/任务启动竞态保护；只读评审任务禁止 Bash 写入。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 324 文件 / 4417 用例通过（2 skipped）；eslint 0 error；完整构建通过。

## [3.7.0] - 2026-12-08

### 请求体预算根因修复、会话事件回放与团队协作安全

- **Safety Cap 根因修复**：先按 `maxRequestBytes` 做语义/机械字节压缩并写回 history，再对真正要发送的 messages 做 token 安全帽判断。修复 1M 上下文窗口 + 128KB 请求体预算下，内存旧历史被误判为“903,219 tokens 超过 90%”而终止子代理任务的问题。
- **机械字节折叠**：新增 `mechanical-byte` 压缩原因；超预算时保留系统提示、当前任务 prompt 与最近交换，其余折叠并落检查点，后续轮次不再重复扫描数 MB 旧消息。
- **压缩事件生命周期**：新增 `agent.compactionEventMaxPerSession`（默认 50）与 `agent.compactionEventRetentionDays`（默认 30）；保护 replay 基线，精简旧事件快照。
- **token 校准持久化**：schema v13 新增按 provider/model 的校准比例存储，7 天衰减；Safety Cap 统一计入消息与 tool schema。
- **会话事件与回放**：schema v14 新增 `session_events` 与 `base_event_seq`；压缩回放合并快照与后续轮次事件。
- **团队协作安全**：任务依赖创建校验统一走 DAG 校验；任务执行预占写作用域，支持 `collab.writeScopeEnforcement`（off/warn/block，默认 warn）。
- **会话完整性**：新增 `validateSession` / `repairSessionFromEvents` 命令，校验快照与事件重放一致性，修复前自动备份。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 323 文件 / 4406 用例通过（2 skipped）；eslint 0 error；完整构建通过。

## [3.6.3] - 2026-12-08

### 团队成员超时回收、主↔成员消息显示与确认去重

- **成员任务硬超时**：新增 `devSeeker.collab.memberTaskTimeoutMinutes`（默认 30 分钟），到期中断成员 loop、按失败结算并唤醒 Leader，避免子代理无限运行。
- **运行时状态校正**：`list_agents` 与健康监督用任务板终态校正成员运行时；`done/accepted/failed/cancelled/in_review` 的残留 running 会请求中断回收。
- **主↔成员消息显示**：`send_message` 用真实 agentId 写入 DM 线程，落库后立即刷新当前聊天窗口；成员完成汇报同样即时刷新。
- **重复投递修复**：任务/消息不再同时走 runtime 和成员邮箱，避免下一个安全点二次注入导致重复确认/重复执行。
- **重复确认去重**：任务已 confirmed 时再次调用 `confirm_task` 返回成功但不再追加第二条聊天记录。
- **迟到汇报保护**：终态任务上的残留运行回收不会产生假的“任务完成/中断”汇报。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 319 文件 / 4390 用例通过（2 skipped）；eslint 0 error；完整构建通过。

## [3.6.2] - 2026-12-07

### 压缩可靠性、手动回放、usage 校准与团队任务校验

- **P0 请求体保护增强**：`maxMessageBytes` 改为按整条 ContentPart 序列化字节裁剪；steering 消息不再因预算被丢弃；发送前统一修复未完成 toolCalls/孤立 tool 结果。
- **摘要可靠性**：摘要携带 system prompt、maxTokens 与模型覆盖；拒绝空摘要/截断/超时半截；失败可观测并允许每任务一次重试；切点不平衡时拒绝语义摘要。
- **压缩事务**：新增压缩互斥锁；主 agent/成员/子代理支持按 LLM Level 配置 soft/hard 阈值。
- **手动压缩与审计**：新增 `Compact Session`、`Show Compaction Checkpoints`、`Show Compaction Replay` 命令；手动压缩会持久化 history。
- **追加式压缩事件**：schema v12 新增 `compaction_events`，保存 before/after 快照、provider/model/usage、范围与字节数，可回放最近压缩结果。
- **provider usage 校准**：用真实 promptTokens 校准 CJK token 估算，按 provider/model 隔离，并计入 tool schema 估算偏差。
- **团队任务校验**：依赖图新增自依赖/重复/缺失/环检测；写作用域重叠在派发时给出 advisory 提醒，忽略已完成/已删除任务。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 317 文件 / 4384 用例通过（2 skipped）；eslint 0 error；完整 `npm run build` 成功。

## [3.6.1] - 2026-12-07

### 任务感知压缩、语义检查点与会话级持久化

- **显式任务边界**：TaskLoop 记录 `taskStartIndex`，steering 不再被误判为新任务；第一个任务（下标 0）同样生效。
- **任务感知压缩**：优先按需丢弃旧任务；当前任务尽量完整保留，超限时保留任务 prompt + 最近交换，更早交换折叠为摘要。
- **工具结果剪枝**：超预算时先做 head/tail 修剪，支持 `agent.toolResultPruneChars/HeadChars/TailChars` 配置，并保证修剪后不超过阈值。
- **语义摘要**：字节压力超过 80% 时调用 LLM 摘要；摘要必须小于被替换内容，且每个任务最多尝试一次；失败回退机械摘要。
- **路由级预算**：新增 `models.llm.level1/2/3.maxRequestBytes` 与 `maxMessageBytes`，未配置回退主 agent 全局值。
- **会话级检查点**：新增 `compaction_checkpoints` 表（schema v10）；压缩结果写回 history，原始被替换消息保存为 checkpoint，支持审计/回放。
- **边界同步**：ContextManager 语义压缩、heavy history fold、字节语义压缩后都会同步任务边界下标。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 312 文件 / 4358 用例通过（2 skipped）；eslint 0 error；`npm run build:ext` 成功。

## [3.6.0] - 2026-12-07

### 请求体字节预算与 payload 修复重试

- **主 agent 预算设置**：新增 `devSeeker.agent.maxRequestBytes`（默认 128KB）与 `devSeeker.agent.maxMessageBytes`（默认 64KB）。
- **Provider 字节级保护**：发送前按真实 UTF-8 字节数校验请求体；超限先截断单条内容、优先省略旧的/体积大的消息，再发送；仍超限则返回 `PROVIDER.REQUEST.TOO_LARGE`，不再发出坏请求。
- **payload 修复重试**：识别 `Failed to parse the request body as JSON` / `unexpected end of hex escape` 等 400，用更严格预算重建请求体并同级重试一次；新增 `PROVIDER.REQUEST.PAYLOAD_INVALID`。
- **重试语义修正**：`PROVIDER_BAD_REQUEST` 不再无条件原地重试 5 次；只有 `STREAM_BROKEN` 走原有重推。
- **子 agent/成员继承**：子代理、团队成员、语义摘要回环请求均继承主 agent 的请求体预算，避免子 agent 独立配置绕过限制。
- **日志**：请求体裁剪时记录原始/最终字节数、截断/省略消息数，不记录正文。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 311 文件 / 4347 用例通过（2 skipped）；eslint 0 error；`npm run build:ext` 成功。

## [3.5.0] - 2026-12-07

### 团队群聊评审：任意成员发起、屏障收集、Leader 汇总发布

- **评审轮次**：新增 `ReviewRound` 状态机与 SQLite 持久化（schema v9），记录发起人、参与者、意见、过程评论、缺员、汇总与任务 id。
- **任意成员发起**：新增 `start_group_review`，Leader 与团队成员均可发起；成员发起时可用 `initiatorStatement` 记录自己的意见，避免给自己派发任务。
- **只读评审**：参与者收到 `readOnly` 评审任务，禁止编辑文件；评审 prompt 要求输出结论/风险/建议/需裁决。
- **屏障与单次汇总**：等待全部参与者或 deadline，只向 Leader 发送一次 `[评审汇总请求]`；评审期间群消息只记为 comment，不再逐个唤醒 Leader。
- **Leader 收口**：新增 `publish_review_tasks`（Leader 专用），一次提交评审总结并发布任务；summary-only 可不带 tasks。Leader 结束轮次未收口时自动 follow-up。
- **持久化恢复**：扩展重载后，未完成的评审轮次用现有意见进入汇总，避免永久卡住；删除团队时终止进行中的轮次。
- **成员协作**：评审期间成员 @ 非参与者队友会投递邮箱，不额外派发任务；`list_agents` 展示评审进度。
- **任务执行**：发布后的任务沿用现有非阻塞派发，各成员运行时独立执行，可跨成员并行。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 310 文件 / 4341 用例通过（2 skipped）；eslint 0 error；`npm run build:ext` 成功。

## [3.4.0] - 2026-12-07

### 成员定义版本化、中断接管与团队测试互斥

- **AGENT.md 版本化**：团队成员定义写入 `template/template_version/template_hash`；`list_agents` 展示 `current / stale-clean / stale-modified / unknown / future`，未手改旧模板自动升级，手改/未知文件保留并提示。
- **刷新成员定义**：新增 Leader 专用 `refresh_member_agents`，按方案刷新 AGENT.md 而不重建团队；默认只刷新未手改定义，手改需 `overwriteModified=true`。
- **确认门一致性**：`assign_task` 任务 prompt 固定加入 `confirm_task` 开工前置；成员 systemPrompt 改为所有非评审指派任务必须确认；缺确认失败时附带成员定义诊断。
- **中断语义**：`interrupt_agent` 新增 `disposition=fail|review`；主动中断汇报改为 `[任务已中断]`；`review` 且有改动时任务落 `in_review`，支持 `verify_task(leaderTakeover=true)` 接管验收。
- **依赖与收口**：`accepted` 也满足依赖；验收后立即释放下游；`countOpenTeam` 纳入 `failed`；`team_task_update` 新增 `cancel`，失败任务必须 reopen/cancel 才能收口。
- **确认可见性**：`team_task_get` 输出确认的理解/计划/文件/风险。
- **测试互斥**：新增团队级重型测试锁，覆盖成员与 Leader 的 vitest/jest/npm test；`list_agents` 显示当前测试锁。
- **清理**：删除团队时同步清理定义审计、运行时签名与测试锁；已取消/改派任务不再产生失败汇报。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 306 文件 / 4326 用例通过（2 skipped）；eslint 0 error；`npm run build:ext` 成功。

## [3.3.0] - 2026-12-07

### Leader 交付验证：任务级变更清单、证据指纹与分层验收

- **任务级 changedFiles**：成员写工具成功后自动记录变更文件并增量落任务板；任务完成/失败均持久化。
- **证据指纹**：`report_task_evidence` 对 changedFiles 计算 SHA-256 指纹；文件在证据后变化即判定证据过期。
- **verify_task**：新增 Leader 验证工具，低成本检查 scope/diff/证据指纹/目标测试/非 owner review：
  - 变更越出成员真实 scope → fail（不再把 relevantPaths 当作写权限）；
  - `git diff --check` / `git diff --stat`；
  - T1+ 且有 testCommand 时实际重跑目标测试，`runTests=false` 不能跳过；
  - T2/T3 必须有 approved review。
- **验收门**：`team_task_update(accept)` 必须基于同一 revision 的 `verificationCheck=passed`，验证后任务变化则拒绝验收。
- **风险分级**：T0 文档 / T1 单模块 / T2 跨模块或接口 / T3 auth/db/migration/release/package/security；用于测试与评审强度。
- **任务详情**：`team_task_get` 展示 changedFiles、任务确认、证据、verificationCheck 和 review，不再输出原始 meta JSON。
- **写前确认**：`confirm_task` 未确认时直接拒绝写工具（不只检查完成时）。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 303 文件 / 4304 用例通过（2 skipped）；eslint 0 error；`npm run build` 成功；`npm run package` 生成 4 个平台 vsix。

## [3.2.0] - 2026-12-07

### 团队任务确认、任务板验收与硬收口

- **任务确认门**：新增成员 `confirm_task`，开工前提交理解/计划/风险；`requireConfirmation` 任务在写工具执行前强制检查，未确认不能改文件；确认记录写入任务 meta 与主↔成员线程。
- **Leader 任务板 API**：新增 `team_task_list` / `team_task_get` / `team_task_update`。Leader 可查看、验收（accept）、驳回（reject/rework）、重新排队（reopen）；成员只能查看自己的任务。
- **验收状态**：新增 `in_review / accepted / changes_requested`；`done` 只表示成员完成，`accepted` 才是 Leader 验收通过；reopen 会清除旧确认/证据/评审并重新入队。
- **硬收口门**：Leader 轮次结束若任务板仍有未收口任务（含 done 未验收、changes_requested），自动起一轮系统 follow-up，要求用任务板 API 验收/驳回；`wait_agent(drainAll)` 也以 `countOpenTeam=0` 为准。
- **成员私聊收口**：成员向空闲同伴发消息改为只读咨询任务并持久化到任务板，禁止绕过任务板直接改代码。
- **结构化团队简报**：新增 Leader `report_team_brief`，输出结论/workstream/文件/测试/风险/下一步。
- **动态任务 brief**：`assign_task` 按 relevantPaths + 任务文本检索代码命中，注入 `<task_brief>`，不再只依赖 runtime 创建时的旧 domain brief。
- **健康监督增强**：成员运行时记录 `lastEventAt`；`list_agents` 对 5 分钟无工具/轮次进展给出“可能卡住”提示。
- **评审修复**：非 assign 聊天任务不计入团队收口；reopen 清理旧状态并重新提交运行时；任务板工具补充 limit/revision 校验。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 301 文件 / 4297 用例通过（2 skipped）；eslint 0 error；`npm run build` 成功；`npm run package` 生成 4 个平台 vsix。

## [3.1.2] - 2026-12-07

### 修复成员身份丢失导致证据/沟通/隔离失败

- **关键修复：ToolRunner 透传 agentId**。`TaskLoop` 已传入 agentId，但 `RunToolOptions` 未声明、`ToolContext` 未赋值，导致成员工具看到匿名身份：`report_task_evidence` 报“只有团队成员可以提交任务证据”，`send_message` 被当成 Leader，终端/浏览器/Skill 去重/审批记忆隔离全部退化为默认 key。
- **身份敏感工具诊断**：ToolRunner 对 `send_message`、`report_task_evidence`、`submit_review`、`request_clarification`、`assign_task`、`list_agents` 等工具在缺少 agentId 时记录明确 warn，不再静默走匿名路径。
- **验收失败可诊断**：任务因缺少证据失败时，若本次任务中 `report_task_evidence` 调用失败，错误信息会附带失败原因，区分“工具没调用”和“工具调用失败”。
- **回归测试**：新增 ToolRunner→ToolContext agentId 透传测试，以及真实 TaskLoop→ToolRunner→工具链的成员身份集成测试。
- 3.1.1 的终端/浏览器/去重/审批隔离依赖本修复；请升级到 3.1.2。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 299 文件 / 4290 用例通过（2 skipped）；`npm run build` 成功。

## [3.1.1] - 2026-12-07

### 子 agent 资源隔离与共享状态收口

- **Bash 终端按 agent 隔离**：`VscodeTerminalManager` 从单例改为按 `agentId` 的沙箱/用户终端池；shell integration 就绪状态、dirty 标记、后台 session 均按 agent 分离，成员销毁/scope 变更/团队删除时释放终端。
- **终端输出归属校验**：`get_terminal_output` 只允许读取当前 agent 的 `terminal_id`；后台 session 记录 `agentId`。
- **浏览器按 agent 隔离**：`BrowserController` 改为每 agent 独立 controller/Chrome profile，避免并行成员共享页面、标签、console/network。
- **Skill 去重按 agent 隔离**：`SkillDedupTracker` 的 ALREADY LOADED 状态不再从 Leader 串到成员。
- **审批记忆按成员隔离**：成员不能复用 Leader 的“记住”授权；Leader 保持原键避免升级失效。
- **仅保留最新安装包**：仓库树只保留 v3.1.1 的 4 个平台 vsix。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 298 文件 / 4286 用例通过（2 skipped）；eslint 0 error；`npm run build` 成功；`npm run package` 生成 4 个平台 vsix。

## [3.1.0] - 2026-12-04

### 团队协作硬门：澄清、证据、评审

- **成员名册与按域沟通**：成员可调用受限 `list_agents` 查看队友角色、workstream、ownedPaths 与状态；domain brief 自动注入团队名册和最近群聊摘要；成员在群里 `@` 队友时，队友会收到按域消息（不广播全员）。
- **澄清 Gate**：新增 `request_clarification`。成员对任务/接口/验收有歧义时提问并暂停，任务进入 `waiting_clarification`（schema v8 持久化）；Leader 用 `send_message` 答复后从澄清点继续；超时会中止当前任务，禁止猜测执行；扩展重载后按异常恢复提示重新澄清。
- **验收证据门**：新增 `report_task_evidence`。任务带 `acceptance` 或 `testCommand` 时，成员结束前必须提交逐条验收结果与测试证据；缺少证据会被判定任务失败，不能只写一句“完成”。
- **评审闭环**：`assign_task(reviewOf=<task_id>)` 创建非 owner 只读评审任务；评审任务禁止编辑文件、必须用 `submit_review` 写回 `approved/changes_requested` 与 findings；结论同时写回被评审任务与评审任务，并同步群聊摘要。
- **成员无固定轮次上限 + 健康监督**：团队成员移除硬 `max_turns`，由 Leader 通过 `list_agents / wait_agent / interrupt_agent` 监督运行时长、阻塞和卡死；长任务建议先询问进度，方向错误可中断重派。
- **规划与任务契约**：workstreams 增加 codeEvidence/ownedPaths/blockedBy/inputs/outputs/acceptance/testCommand；依赖释放自动带上上游摘要与接口，减少重复调研。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 298 文件 / 4285 用例通过（2 skipped）；eslint 0 error；`npm run build` 成功；`npm run package` 生成 4 个平台 vsix。

## [3.0.0] - 2026-12-04

### 团队监督控制面与任务板（对齐 deepseek-harness 的核心不变量）

- **Leader 控制工具**：新增 `list_agents`（成员状态/队列/阻塞/容量，不激活成员）、`wait_agent`（等待下一条成员消息；`drainAll=true` 等到全部空闲且任务板无 pending）、`interrupt_agent`（停止当前任务、保留队列）。三者仅 Leader 可用，成员与普通子代理不可见。
- **运行时中断**：`MemberRuntime` 支持中断当前任务、重复中断去重、按任务 id 去重提交、空闲等待；成员执行器正确检查 `loop.send()` 返回值，避免中止/失败被误记为成功。
- **caller 投递语义**：`assign_task(wait=true)` 与 `send_message` 等待成员的场景改为 caller 投递——结果直接返回调用方，报告只写线程记录，不再重复入 Leader 邮箱或重复唤醒。
- **任务板依赖与修订**：schema v6 新增 `blocked_by` 与 `revision`；`assign_task` 支持 `dependsOn=[task_id...]`，依赖未 `done` 时保持排队，完成后自动释放；`finish/cancel/requeue` 递增 revision 并支持 `expectedRevision` 乐观校验，store 层提供 `reassign/release` 原语。
- **成员描述快照**：运行时创建时持久化 agent 名、角色、scope、provider、prompt 长度与创建时间；恢复/排障与 `list_agents` 不再依赖可能已被改写的 AGENT.md。
- **收口纪律**：执行阶段提示词加入依赖、监督工具与 `wait_agent({drainAll:true})` 收口要求；最终完成以任务板无 pending + 成员空闲为准。

**验证**：`npm run type-check`（主工程 + webview-ui）；全量 vitest 296 文件 / 4269 用例通过（2 skipped）；eslint 0 error；`npm run build` 成功；`npm run package` 生成 4 个平台 vsix。

## [2.9.2] - 2026-12-04

### 团队模式：主 loop 结束 ≠ 团队任务完成

- **团队级忙碌状态**：团队快照新增 `pendingTaskCount`（成员 queued+running）；主窗口显示蓝色「团队成员执行中：N 个任务未完成」条，状态栏显示 `👥 团队 ×N`。派发、成员完成、异常恢复时实时刷新。
- **完成判定收口**：不再以主 loop 的 `task_end` 作为团队完成；只有 `pendingTaskCount=0` 且 `leaderPending=0`（Leader 已消费全部汇报）才显示收口完成。
- **恢复时主动唤醒**：面板 ready、恢复执行中团队、切换会话、用户放弃续跑主任务时，若 Leader 邮箱仍有未消费汇报且 Leader 空闲，自动起一轮处理，不再依赖用户再发消息。
- **paused 一致性**：团队模式下先 `resumePausedMembers` 把 paused 成员恢复为 active，再续跑未完成任务；移除「paused 直接跳过」。
- **收口纪律提示词**：`assign_task` 派发后不要宣称整体任务完成，等成员汇报后验收/汇总；需要同步结果才用 `wait=true`。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest 295 文件 / 4253 用例通过；eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.9.1] - 2026-12-04

### 子 agent 异常恢复与真正的上下文续接

- **成员上下文持久化**：按 `agentId` 把 TaskLoop 对话历史存入 `meta`（`member_context.*`），运行时以 `initialMessages` 回灌；崩溃/重载后可带着之前的工具结果与判断继续，而不是从零重跑。
- **持续落盘**：每轮结束、每个安全点（1.5s 节流）、任务结束（强制）保存；裁剪上限 80 条消息 / 512KB，按用户轮次丢弃最旧段，超大正文/工具输出截断，超长内联图片替换为占位。
- **自动恢复**：重载后恢复执行中团队、切回团队模式、打开含执行中团队的会话时，自动把 `running` 任务回退 `queued` 并重新入队；中断任务追加「已恢复上下文，先核对工作区再继续」提示，成员窗口写系统恢复消息。
- **并发去重**：成员运行时创建按 `agentId` 复用 in-flight Promise，恢复与新派活并发时不会重复执行同一任务。
- **清理**：删除团队时同步清空成员上下文。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest 295 文件 / 4253 用例通过（新增上下文持久化/裁剪用例）；eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.9.0] - 2026-12-02

### 团队模式：主 agent 只调度，成员窗口双向对话，单群讨论

- **主 agent 不直接开发**：团队模式下编辑类工具（`write_file` / `search_replace` / `append_file` / `delete_file`）对 Leader 关闭；执行阶段提示词明确「只负责调度、监督、验收、答复成员」，需要改动时用 `assign_task`，scope 不足先用 `set_member_scope`。
- **成员窗口双区**：上半为执行过程（轮次 / 工具 / 正文片段 / 用时，可折叠）；下半为「主 agent ↔ 成员」聊天气泡——主 agent 靠右、成员靠左、系统消息居中，用户只读。常驻成员此前没有事件桥、上半区为空，本版已接入。
- **双向对话落窗**：`assign_task` 会把 Leader 的「指派任务」写进主↔成员线程；成员的完成汇报与主动提问写回同一窗口；Leader 只收到摘要与显式消息，不接收逐条工具流水。
- **成员提问实时响应**：Leader 空闲时立即唤醒处理；运行中在下一个工具安全点消费并回复。
- **侧栏清理**：团队模式下隐藏历史「我 ↔ 子 agent」人机私聊；用户向团队子 agent 私聊或团队群发言会被宿主拒绝。
- **单群讨论**：每个团队固定一个预建群 `group--review-<teamId>`，任何话题（方案、评审、排障、交接）都在群内讨论；由主 agent 发起第一条消息并 @ 成员，成员在群内发言；团队模式下禁止 `group_create` 新建群。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest 295 文件 / 4250 用例通过；eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.8.9] - 2026-12-02

### 团队成员写作用域改由主智能体设置

- 新增 Leader 专属工具 **`set_member_scope`**：按成员名 / 角色 / member id / 物化 agent 名定位，设置相对路径或 glob（空数组 = 收回写权限）。
- 宿主统一处理：校验团队模式与调用方必须是 Leader → 归一化并拒绝 `**` / 绝对路径 → 落库 → 非覆盖式重新物化 AGENT.md → 销毁该成员旧运行时 → 写工作事件 → 推送快照。**立即生效，无需重启**。
- 成员运行时与一次性子代理均硬禁 `set_member_scope`（`MEMBER_EXCLUSIVE_DENY` + `DELEGATE_BLOCKED_TOOLS`），成员无法给自己扩权。
- 组织架构成员行只**展示**「只读 / 可写 N」，移除用户侧内联编辑与 `update_member_scope` 消息；团队启动提示要求 Leader 发现 scope 缺失时先 `set_member_scope` 再 `assign_task`。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest 295 文件 / 4249 用例通过（新增 5 例 `set_member_scope` 工具用例）；eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.8.8] - 2026-12-02

### 团队模式：双区聊天 + 只读成员/评审群 + 成员作用域在线编辑

- **主窗口双区**：上半区 = 进度条 + 主 agent 的 LLM 工作过程（思考、工具调用、子 agent 派发，可折叠）；下半区 = 纯对话（用户与主 agent 文本）+ 审批/提问/计划卡。工具卡不再混入对话流。
- **子 agent 窗口**：上半区为执行过程，下半区为「主 agent ↔ 成员」记录，用户只读；专家模式的「人↔专家」对话保持可输入。
- **用户只与主 agent 交互**：团队子 agent 私聊与团队群消息由宿主拒绝，不再仅靠 UI 禁用。
- **团队评审群**：每个团队固定 `group--review-<teamId>`（主 agent + 全部成员），方案批准时自动创建、成员增删同步并写系统消息；用户只读旁观，组织架构提供固定入口。
- **成员定义自愈**：`assign_task` 解析不到 AGENT.md 时自动按方案重新物化并失效缓存；手写 AGENT.md 立即生效，无需重启。
- **运行时按签名重建**：成员 runtime 记录 `scope + AGENT.md mtime`，变化时销毁重建，改作用域/定义即时生效。
- **写作用域在线编辑**：组织架构成员行显示「只读 / 可写 N」，内联编辑相对路径/glob；走宿主落库并重建运行时，替代直接改 sqlite（会被内存快照覆盖）。物化默认不覆盖已存在的 AGENT.md，只在批准方案时重写。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest 294 文件 / 4244 用例通过（新增 `MemberRuntimeManager.dispose` 用例）；eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.8.7] - 2026-12-02

### 修复：切换 Embedding 引擎后无法重建代码库索引

**现象**：在设置里配置/切换另一套 embedding（如云端 qwen、自建 openai-compatible）后，索引长期停留在「未建立」，手动重建也失败；日志可见 404 / 429 / `embedding worker 意外退出`。

- **引擎生效规则收窄**：`local-bert` + 已保存 `embedApiKey` 不再无条件提升为 dashscope，只有「未显式选择引擎」时才云端优先。设置页新增「当前实际生效引擎」提示，local-bert 下可直接清除残留 Key。
- **切换配置立即失效旧索引实例**：此前配置变更只清 embedder 缓存，`CodebaseIndex` 仍持有旧 embedder / 旧向量维度，手动重建与检索会继续走旧引擎（甚至把新索引覆盖回旧维度）。现在会释放旧实例连接并按新配置重建。
- **配置指纹绕过 24h 防重跑**：新增 embedding 配置签名，签名变化时忽略 24h marker。修复「重启时自动重建被跳过 → 打开面板发现维度不匹配清空旧数据 → 索引归零却无人重建」。
- **失败原因可见**：自动 / 手动重建失败会弹出错误并在索引黄条展示 `lastError`，不再只写日志。
- 自动索引实例用后即释放 DB 连接，避免 sql.js 回退时旧内存快照覆盖新索引。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest 294 文件 / 4242 用例通过（新增 2 例：配置指纹触发重建、显式 local-bert 不被提升）；eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.8.6] - 2026-12-01

> 本版合并了原计划的 2.8.5（常驻成员）与 2.8.6（循环防呆 + 任务持久化）。

### 1 · 团队常驻成员 + 任务队列（原 2.8.5）

**背景**：团队成员的"子 agent"此前实际是**一次性子代理**——Leader 用 `Agent` 同轮并行派发，
每个成员一次调用即销毁，没有跨任务上下文，也不是"被指挥的专家"。

- 每个成员一个**常驻 `MemberRuntime`**（独立 TaskLoop + 任务队列），上下文跨任务保留；
- Leader 用新增的 **`assign_task`** 投递任务：默认非阻塞，成员完成后把汇报写进 Leader 邮箱，
  Leader 在下一个轮边界消费；需要立即拿结果时传 `wait=true`；
- 运行中追问：`appendSystemNote` 注入，成员下一轮生效；空闲追问则作为新任务执行并等待；
- `Agent` 派发 `team*-expertN` 被拒绝并提示改用 `assign_task`；
- 切出团队 `pauseAll`、切回 `resumeAll`、删团队/关面板 `dispose`；
- 成员权限保持"专家同源"：L0/L1/L2 提示词、`skill`、终端、写作用域（越界拒绝）、审批门与写锁；
  Leader 独占：`switch_mode` / `ask_user_question` / `todo_write` / `create_plan` / `create_skill` /
  `memory` / `report_progress` / `Agent` / `create_agent` / `group_*` / `assign_task`；
- 修正执行阶段提示词中"成员没有终端/只读工具集"等过时描述。

### 2 · 连续重复调用提醒（参考 deepseek-harness guard/repeat-tool-reminder）

- 原实现只有"只读发现类 + 上次失败"的硬拦截；新增**不阻断**提醒：同一调用连续 3/5/8 次时，
  在工具结果末尾附一条"先分析上次结果/换方法"的建议；5 次起附参数预览；
- `todo_write` / `report_progress` / `create_plan` / `update_plan` 不计数也不打断连续；
  `get_terminal_output` 重置计数；新用户消息重置；
- 提醒写入**工具结果**而非 system prompt，保持"system 跨轮全等"的 prompt 缓存纪律。

### 3 · 成员任务持久化（schema v5）

- 新增 `member_tasks` 表（queued → running → done/failed/cancelled）；
- `assign_task` / `send_message` 先落库再入队；执行前后更新状态；
- 扩展重载/崩溃后：`running` 回退为 `queued`，成员首次唤醒时按序恢复；
- 删团队取消未完成任务；面板 dispose 回退 running 供下次恢复；
- 已知边界：任务内容持久化，但成员**对话上下文**仍为内存态（恢复后重新累积）。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest **294 文件 / 4241 用例通过**
（新增 21 例：成员运行时 6、assign_task 4、成员任务存储 5、重复提醒 6）；
eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.8.4] - 2026-12-01

### 1 · 设置面板新增「技能」页：用户级技能可视化配置

**背景**：2.8.1 起的 `devSeeker.skills.enableGlobal / globalDir / defaultScope` 只在
VS Code 原生设置里，DevSeeker 自己的设置面板没有入口，用户找不到开关。

- 设置页新增 **「技能」Tab**（LLM / 视觉模型 / 索引配置 / **技能** / 通用 / 协作 / 审批）：
  - 开关「启用用户级技能目录」；
  - 编辑「用户级技能目录」（留空 = `~/.devseeker/skills`）；
  - 选择「默认创建位置」（workspace / global）；
  - 回显**实际目录**，并提供「打开目录」「重新加载技能」按钮；
  - 页内说明创建方式（对话 create_skill / 手写 SKILL.md / 工作区覆盖用户级）。
- 新增协议：`get_skills_config` / `update_skills_config` / `open_skills_dir` /
  `reload_skills` 与 `skills_config` 推送；写盘与原生设置同源（Global）。
- 「重新加载技能」清空 SkillLoader 缓存，手动新增/修改 SKILL.md 后无需重载窗口。

**验证**：`tsc --noEmit`（主工程 + webview-ui）；全量 vitest **290 文件 / 4220 用例通过**；
`esbuild` 与 `vite build` 构建成功。

## [2.8.3] - 2026-12-01

### 1 · 团队成员 = 专家模式成员：提示词与技能能力对齐

**背景**：团队模式的成员此前实际按"只读子代理"在跑——只拿到物化时手写的 AGENT.md，
没有主智能体那套 L0 身份协议、L1 工具契约与技能清单、L2 规则与记忆；且 `skill`
被全局委托黑名单拦掉。成员既不知道项目规则/技能，也用不了技能，与"多个专家成员"
的设计目标不符。

- **新增成员提示词组装**（`src/core/collab/member-prompt.ts`）：
  `composeMemberSystemPrompt` = L0 身份协议 + L1（mode + 工具契约 + skills）
  + L2（rules + memory）+ L3 environment，再拼接 AGENT.md 的成员身份段
  （团队身份 / 职责 / 写作域 / 沟通 / 回报格式）。
- **派发时组装**（`panel.buildTeamMemberSystemPrompt`）：rules（含 AGENTS.md 就近匹配）、
  skills、memory 均取运行时快照；工具契约按**成员实际白名单**生成，提示词不会点名不可用工具。
  runner 新增 `buildTeamMemberPrompt` 依赖，失败自动回退 AGENT.md。
- **放行 `skill`**（`toolset-resolver`）：`mode=team` 的 worker 可用技能（只读加载 SKILL.md）；
  qa 模式与专家模式的临时子代理仍禁用。
- **Leader 独占不变**：`switch_mode` / `ask_user_question` / `todo_write` /
  `create_plan` / `update_plan` / `create_skill` / `memory` / `report_progress` /
  `Agent` / `create_agent` / `group_*` 仍不可用于成员；编辑类仍受 writeScope 约束。
- 团队成员与 Leader 的聊天/审批链路不变（`send_message` → `resume`；成员回报走邮箱轮边界）。

**验证**：`tsc --noEmit`；全量 vitest **290 文件 / 4220 用例通过**
（新增 9 例：team/worker 放行 skill、expert/qa 仍禁、控制类工具仍拦、
`MEMBER_EXCLUSIVE_DENY` 覆盖计划/技能/记忆/进度、写作用域、提示词拼装顺序）；
eslint 0 error；`esbuild` 与 `vite build` 成功。

## [2.8.2] - 2026-12-01

### 1 · 自定义 Embedding 服务器：必填项可见、输入不被回推清空

**背景**：索引已支持 `openai-compatible` 自定义服务器（Base URL / 模型名 / 向量维度 / API Key），
但界面把 API Key 标为"可选"，且宿主回推 `embed_config` 时按空值覆盖本地态——
用户输入的 Key 会被其它字段的防抖回推抹掉，看起来像"填不进去"。

- **设置页「索引配置」**：
  - provider 选项改为「openai-compatible（自定义 / OpenAI 兼容）」；
  - 必填项明确标注：`API Key（必填）`、`模型名（必填）`；Base URL 提示"以 `/v1` 结尾，
    请求路径自动拼 `/embeddings`"；
  - 未配置 Key 时显示红色提示"创建索引会失败"；
  - 自建无鉴权服务可填任意非空占位（如 `sk-local`），仍按协议发送 `Authorization: Bearer`；
  - 维度提示"不确定先点连接测试，按实际返回维度填写"。
- **修复 API Key 输入被清空**：宿主从不回传明文 Key，回推时只带 `embedApiKeySet`；
  webview 现在对 `apiKey` 字段始终保留本地输入，不再被其它字段的回推覆盖。
- **配置描述更新**（package.json）：`embedApiKey` 由"可选"改为"dashscope / qwen /
  openai-compatible 必填"；`embedBaseUrl` / `embedModel` / `embedDimension` 补充自定义服务器用法。
- **错误文案**：建索引缺少 Key 时引导到设置页，并说明无鉴权自建服务可填占位。
  Key 仍为必填（不放宽为可用空值）。

**验证**：`tsc --noEmit`（主工程 + webview-ui）通过；嵌入相关 43 个用例通过；
`esbuild` 与 `vite build` 构建成功。

## [2.8.1] - 2026-12-01

### 1 · 用户级技能目录：自定义 skill 跨工作区共享

**问题**：`create_skill` 只写入 `<workspace>/.devseeker/skills/`，换一个工作区就看不到；
而放进扩展安装目录不可行——打包后只读，且升级会整目录替换。

- **两级加载**（`SkillLoader` 新增 `globalSkillsDir`）：内置 < 用户级 < 工作区，
  同名后者覆盖。用户级默认 `~/.devseeker/skills`，与全局规则 `~/.devseeker/rules`
  同一约定；目录不存在时静默跳过，不影响无工作区场景。
- **`create_skill` 新增 `scope` 参数**：`workspace`（默认，仅本项目）/ `global`
  （用户级目录，本机所有工作区共享）。全局目录被禁用时返回明确错误；
  未打开工作区也可创建全局技能。
- **新增设置**：
  - `devSeeker.skills.enableGlobal`（默认 `true`）：是否加载用户级目录；
  - `devSeeker.skills.globalDir`（默认空 = `~/.devseeker/skills`）：自定义路径；
  - `devSeeker.skills.defaultScope`（默认 `workspace`）：`create_skill` 未传 scope 时的默认值。
  设置变更会即时失效 SkillLoader 缓存。
- **修复 `/` 菜单只列内置技能**：之前 `get_skills` 只读静态 registry，
  自定义技能（工作区/全局）即使能被 `skill` 工具调用也不出现在菜单；
  现在合并「内置 registry + SkillLoader（内置种子/用户级/工作区）」，同名以后者为准。

**验证**：`tsc --noEmit`、eslint 0 error；全量 vitest 289 文件 / 4211 用例通过
（新增：全局与工作区合并优先级、全局目录缺失、`scope=global` 落盘与回读、
全局禁用报错、`defaultScope=global`、非法 scope）。

## [2.8.0] - 2026-11-30

### 1 · 协作模式下 Plan → Agent 直接返回（无需审批）

**问题**：协作模式（专家/团队）下被切到 Plan 后，模型无法切回 agent——
`switch_mode` 只在 agent/debug 白名单里（`isToolAllowedInMode` 的 `MODE_META_TOOLS` 分支），
而 Composer 在协作模式下用 qa/expert/team 顶替了四模式选择器，用户也看不到、
退不出 Plan；唯一的出口 `create_plan` 审批在"没写计划"时根本不会出现。

- `isToolAllowedInMode(..., { collabPlanReturn })`：协作模式下 Plan 放行 `switch_mode`；
  调用方排除 `qa`（其内部模式是只读的 `ask`，放行 agent 会绕过只读承诺）。
- `SwitchModeTool` 新增 `getCurrentMode`：Plan 内只接受 `target=agent`，其它目标直接
  `TOOL_ARGS_INVALID`；工具描述同步为"协作模式下 plan→agent 直接生效"。
- `approveSwitchMode`：协作模式（qa 除外）的 Plan→agent 静默放行并清 `planReady`；
  其余情形维持原设计（非协作 Plan 出口仍是 `create_plan` 审批）。
- Plan 段 system prompt 增加返回指引（`renderModePromptSection(..., { planReturnDirect })`），
  避免模型继续沿用"需要用户批准"的旧语义停下来反问。

### 2 · 自动进入 Plan 的可见回执与工作模式回退入口

**问题**：发送消息时 Plan 决策树会静默 `setMode('plan','auto_plan')`；
协议里的 `ModeStatusPayload.switchDetail` 从未被填充，webview 的横幅是死代码；
协作模式下工作模式又不显示，用户既不知道被切了模式，也没有手动出口。

- `pushModeStatus` 在 `auto_plan` / `auto_spec` 时填充 `switchDetail`（from/to/reason/suggestion），
  横幅文案模式名中文化并展示 suggestion。
- 修正 `auto_spec` 分支误传 `auto_plan` reason 的问题。
- Composer 在协作模式下当宿主工作模式偏离默认值（qa→ask，expert/team→agent）时，
  显示「工作模式：X · 切回 Y」chip，一键回退（只改工作模式，不动协作模式）。
- 删除 App.tsx 中未使用的 `cycleMode` / `currentModeLabel`。

### 3 · ripgrep 15 路径归一化

- `runRg` 解析 `--json` 时去掉 rg 15 新增的 `./` 前缀，保证结果稳定的根内相对路径
  （同时修复 `tests/core/rg-search.test.ts` 在 rg 15 下的失败）。

**验证**：`tsc --noEmit`（主工程 + webview-ui）通过；全量 `vitest run`
289 文件 / 4205 用例通过；`esbuild` 与 `vite build` 均成功。

## [2.7.5] - 2026-11-12

### 1 · 修复「升级/重载后团队突然消失」（DraftPort 现场）

**证据**（`DraftPort/.devseeker/logs/runtime.log` + `devseeker.sqlite`）：
- 23:15 安装 2.7.4 后扩展两次重载；panel 无 `currentSession`；
- 23:17 第一条消息新建会话 `s-mwdoyv2g-phdgz12v`；
- 团队 `team-mwca1y4a-au4a`（DraftPort，executing）仍属于旧会话 `s-mwca1y03-sdzoz5cx`，
  库里 5 个团队、10 个会话都在，**数据没有丢**。
- 侧栏只列「当前会话」的团队 → 用户看到的就是"团队突然没了"。

- **重载后恢复承载执行中团队的会话**：`ready` 时若其它会话存在 executing 团队，
  自动 `handleLoadSession(该会话)`，把 `runtimeCollabMode`/override 切回 `team`，
  并新增出站 `collab_mode_changed` 让前端模式选择器同步。选择顺序由纯函数
  `pickSessionToRestore()` 决定（优先还有 active 成员的团队；全部 paused 也恢复，
  因为团队仍在）。普通会话仍不自动恢复，保持既有「不自动恢复会话」决策。
- **侧栏可见的「切回」提示**：`teams_snapshot` 增加 `otherExecutingTeams`（当前会话以外、
  phase=executing 的团队 + 所属会话标题，最多 3 个）；当前会话没有团队时，
  组织架构 Tab 顶部显示黄色提示，一键 `load_session` 切回。
- 新增 `TeamStore.listExecutingAcrossSessions(limit)`（跨会话按 updated_at 倒序）。
- 测试：`tests/core/team-store.test.ts` 1 例（只返回 executing、倒序、limit）；
  `tests/core/team.test.ts` 3 例（优先 active、全 paused 仍恢复、空列表）。

## [2.7.4] - 2026-11-12

### 1 · 智能体详情视图（先出 mockup，再实施）

交互目标：点**主智能体**看「总体进度 + 主对话」；点**子智能体**看「与主智能体的对话 +
它自己的执行过程（可折叠，与进度窗同构）」。原来点成员只看到聊天窗口，执行过程散在
主对话的 Agent 卡里，切走就丢。

- **设计稿先行**：新增 `docs/plans/mockups/09-agent-detail.html`（可交互：侧栏点主智能体/成员切换、
  进度与执行过程均可折叠），并在索引页加入口。
- **主智能体视图**：主对话区顶部保留 `ProgressPanel`（总体进度）；打开成员窗口时隐藏它，
  避免与「执行过程」重复占位。
- **成员视图**：`ThreadPane` 标题栏下新增 `SubagentRunPanel`——「第 n/max 轮 · x 次工具 ·
  用时 · 状态」，主体按轮次展示工具调用（✓/✗/耗时）与正文片段，底部给结束摘要；点头部折叠。
- **数据通路**：`subagent_event` 增加 `agentId`（运行实例，事件桥 `setAgentId` 在派发前补上）；
  `threads_snapshot` 增加 `participants`（id/name/role），前端用 `role='worker'` 的 id 定位该成员
  这次运行的执行过程。
- **前端归档**：新增 `webview-ui/src/state/subagent-runs.ts`（纯函数 + 有界容器：LRU 8 个运行、
  120 步、正文 4000 字），与 reducer 里随消息卡片的 `subagent_event` 分离；文本事件按 250ms
  节流刷新，避免每个 token 触发整页重渲染。
- **测试**：`webview-ui/src/state/__tests__/subagent-runs.test.ts` 8 例（start/turn/tool/text/end、
  重复 tool_end 幂等、restart 清正文、正文截尾、运行中状态、按 agentId 分桶、agentType 回落、LRU 淘汰）。

## [2.7.3] - 2026-11-12

### 1 · 群聊派发：Leader 在群里发任务 → 成员执行 → 回报到群窗口

问题：`send_message` 到 `group--<gid>` 只写线程（`recipientIds: []`），成员**收不到**；
成员也不能在群里发言；`group_create` 的返回文案还在承诺「@ 会创建 60 秒回复义务」
（v2.3.11 已撤销）。所以「主智能体通过群聊派发任务」这条链路实际是断的。

- **Leader → 群 → 成员的扇出**：`onMessageSent` 群分支在写完线程后按 `threadKey` 排队，
  串行对群内每个 `worker` 调 `resume(buildGroupDispatchPrompt(...))`；成员回报写回同一群窗口
  （sender=成员、recipientIds=[leader]），全部跑完给 Leader 邮箱投一条回执并 `wakeLeaderIfIdle`
  验收。`group_send` 立即返回，不阻塞 Leader 的回合；同一群的多批任务串行执行（Q-8=A）。
- **成员可在自己所在的群发言**（FR-11.2 R4）：`guardCollabSend` 对 `group--` 目标不再一律
  拒绝非 Leader，改为「必须是该群参与者」；成员的群消息只通知 Leader，不扇出给其他成员，避免互刷。
- **派发提示词**：新增 `buildGroupDispatchPrompt()`（群名 / Leader 名 / 原任务 / 「直接执行、
  回报到群」三要求），并补单测。
- **文案纠正**：`group_create` 返回不再承诺 @ 回复义务，改为说明「群内任务会被逐个派发给成员」；
  `send_message` 的群分支结果改为「已派发（串行执行），回报会出现在群窗口」。
- **派发防护**：会话已切走 / 群已归档 / 成员 `paused` / 成员不在可续跑窗口 → 跳过并在群里
  追加系统提示；单个成员失败不阻断后续成员。

### 测试

- `tests/core/prompts.test.ts` 新增 `buildGroupDispatchPrompt` 用例（群名/Leader/原任务/
  「直接执行」/回报目标）。
- 全量 `vitest run`：288 文件 / 4190 用例通过（2 skipped）；双端 `tsc --noEmit` 0；`npm run build` 通过。

## [2.7.2] - 2026-11-12

### 1 · 团队成员 = 专家模式全量工具（需求口径明确化）

问题：用户要求「子 agent 是专家模式所有的功能，这样组成团队才有意义」；此前实现把成员收窄成
「只读 + 跨仓 grep + 无终端」，4 个成员在跨仓取证任务里 20 轮全部空转
（`runtime.log` 里 `read_file` 对工作区外路径持续 `TOOL.EXEC.PERMISSION_DENIED`）。
文档只写「能力同源」而未枚举工具面，是实现漂移的根因；已在 FR-11 把口径写死。

- **`MEMBER_AGENT_TOOLS = ['*']`**：成员与专家模式同源（读 / 检索 / LSP / 终端 / web / 测试），
  收窄只剩两处：① 编辑类工具受方案 `scope` 约束（scope 空 = 编辑只读，路径由 `scope-guard` 校验）；
  ② Leader 专属：`agent`/`create_agent`（不派生）、`group_*`（组织结构）、
  `ask_user_question`/`switch_mode`/`todo_write`/`skill`（用户级控制）、
  `create_plan`/`update_plan`（计划落盘）。
- **成员终端可写**（`allowBashWrite=true`）：与主 loop 共用同一份 `approval-policy.yaml`
  （`safe=auto` / `risky=confirm`）——`cat` 不再弹窗，`npm test` / `git commit` 按项目策略确认。
  子代理 loop 之前拿不到 overrides/policy（默认表把 safe 也判 confirm），现由
  `SubagentRunnerDeps.getApprovalPolicy` 透传，面板缓存最近一次加载结果。
- **计划工具纳入委托黑名单**：`create_plan`/`update_plan` 不经 scope 守卫，放行等于给了一条
  绕过写作用域的旁路；计划文件归 Leader。
- **成员工具集由代码拥有**：`getSubagentRegistry` 对 `team*-expertN` 覆盖
  `allowedTools = MEMBER_AGENT_TOOLS`、`maxTurns ≥ 30`——升级即生效，不需要重新批准方案。
- **轮次预算 20 → 30**（`MEMBER_AGENT_MAX_TURNS`）。
- **出方案强制 scope**：`buildPlanPrompt` 与 panel 的 JSON 骨架改为「每位成员都必须写 scope，
  分析/建议类至少给 `docs/`」，避免再出现「Agent-4 无 scope → 建议书一个字也写不了」。
- 移除 v2.7.1 的「成员只读终端」限制（`checkMemberShell` 与相关用例）：与「全量工具」冲突。
  越界风险改由两道机制承担——编辑类走 scope、终端按审批策略；终端写入不受 scope 约束，
  由 Leader 验收（已在架构文档写明）。

### 2 · 评审修复（3 BLOCKER + 2 SHOULD）

- **审批门/审计与终端写权限判据统一**：原先「门/审计」按 `writeCapable` 注入、`bash` 写权限按
  `teamMember` 打开——无 scope 成员与 `subagent.writeEnabled=false` 两种配置下，终端写入
  **完全无审批、无审计**，一键回退开关也失效。现统一为
  `mayBashWrite = teamMember && writeEnabled`、`writableLike = writeCapable || mayBashWrite`，
  门/审计/策略三者同源。
- **计划工具下沉为成员专属拒绝**：把 `create_plan`/`update_plan` 加进全局
  `DELEGATE_BLOCKED_TOOLS` 会误伤内置 planner preset 与 `toolsets:['plan']`（它们靠
  `create_plan` 落盘计划）。现改为 `MEMBER_EXCLUSIVE_DENY`（`member-agent.ts`）+ runner
  的 `opts.teamMember` 分支，只拦成员。
- **成员专属拒绝补齐可写面**：`create_skill`（写 `.devseeker/skills/**`）、`memory`
  （增删持久记忆）、`report_progress`（团队进度只能 Leader 上报）一并纳入成员专属拒绝；
  全局名单保持不变。
- **Leader 侧文案与成员能力对齐**：`buildPlanPrompt` 与派发骨架原先写「成员只有只读终端、
  不跑测试」，与成员 prompt/实际权限相反；统一为「与专家模式同源、终端可写、跑测试可由成员做、
  你负责验收」，并注明 `read_file`/`list_dir` 仍只限工作区内（跨仓取证走终端）。

### 测试

- `tests/core/member-agent.test.ts`：工具集断言改为「`*` + `isDelegateBlockedFor` 收口」，
  覆盖无 scope / 有 scope 两种可见集合；Leader 专属工具仍走全局黑名单，
  计划/技能/记忆/进度四项断言「不在全局黑名单、只在成员专属拒绝」。
- 全量 `vitest run`：288 文件 / 4189 用例通过（2 skipped）；双端 `tsc --noEmit` 0；`npm run build` 通过。

## [2.7.0] - 2026-11-11

### 1 · 代码库索引支持 Qwen MaaS（DashScope 原生 embedding 协议）

背景：官方示例（`dashscope.TextEmbedding.call` + `base_http_api_url`）走的是 DashScope **原生**路径
`{base}/services/embeddings/text-embedding/text-embedding`，与已有的 `openai-compatible`
（`{base}/embeddings`）不是同一个协议，直接把 URL 填进 openai-compatible 会 404。

- 新增 `codebaseIndex.embedProvider = 'qwen'`：请求
  `POST {baseUrl}/services/embeddings/text-embedding/text-embedding`，body 为
  `{ model, input: { texts }, parameters? }`；响应按 `output.embeddings[].text_index` 回填，
  同时兼容网关透传的 `data[].index` 形状。鉴权、429、5xx、超时重试与 openai-compatible 一致。
- 默认端点 `https://cn-beijing.maas.qianwenaiapi.com/api/v1`、默认模型
  `qwen3.7-text-embedding-flash`，可用 `embedBaseUrl` / `embedModel` 覆盖；Key 用
  `embedApiKey`（留空回退 `qwenVl.apiKey`）。
- 维度：按模型表默认 1024（qwen3.7-text-embedding-flash / text-embedding-v4 / text-embedding-v3）。
  服务返回维度与配置不一致时**明确报错并给出应填值**，而不是把错误维度写进向量库；
  设置页「连接测试」会回报实际维度，照着填即可。
- 修复 `embedDimension` 的「package.json 默认值吞掉按模型查表」缺陷：改用 `inspect()` 只认用户
  显式配置，openai-compatible 的 `text-embedding-3-small/large` 现在会正确取 1536 / 3072
  （此前被强制成 1024，服务端返回 1536 时向量库维度校验直接失败）。
- 设置页：嵌入引擎下拉新增 `qwen（Qwen MaaS 原生协议）`，补齐端点 / 模型 / 维度提示；
  `probe_embed` 支持 qwen。
- 测试：`tests/core/codebase-embedder.test.ts` 新增 9 例（端点与请求体、`text_index` 乱序回填、
  `data[]` 兼容、显式维度才带 `parameters.dimension`、维度不一致报错、业务错误码、401、分批）；
  `tests/core/auto-indexer.test.ts` 新增 1 例（qwen 分派：无 Key 软跳过、默认端点/模型/维度），
  并把配置桩补上 `inspect()`（维度语义从「吃默认值」改成「只认显式配置」）。

## [2.6.0] - 2026-11-10

修复「任务被中断（宿主崩溃 / 断电 / VS Code 被 kill）后无法回到中断前状态继续」：
根因有三层——消息只在任务收尾落库（整轮丢光）、标记里只有一句输入摘录（不知道做到哪）、
恢复后的半成品历史会让 Provider 报 400。三层一起修，并给出「从中断点继续」入口。

### 1 · 轮级落库（loop.ts + panel.ts）

- `TaskLoopConfig` 新增 `onTurnEnd(turn)`：在一轮的 assistant 文本与 tool 结果都进 history 之后回调；
  异常一律吞掉，不影响主循环。
- panel 侧 `scheduleTurnPersist` 用“dirty + 单飞行”队列写快照：同一时刻最多一个写者，
  写期间结束的轮次合并成一次补写，保证最后落库的一定是最新快照（旧快照不会盖新快照）。
- 写盘走 `persistCurrentSession(loop, { quiet: true })`：只 upsert 会话，不刷会话列表、
  不重算总成本（收尾时仍做一次完整版）。SQLite 自身 200ms debounce 原子写盘，
  崩溃最多丢当前这一轮。

### 2 · 中断点进度（inflight.ts）

- `InflightTask` 新增可选 `progress`：`lastTurn` / `lastAssistantHead` / `editedFiles` / `toolCalls`，
  每轮覆盖写 meta 一行（有裁剪上限，不会把标记撑大）。
- 向后兼容：无进度时不写 `progress` 键，旧标记解析结果与历史断言不变；
  `parseInflightProgress` 宽松解析，字段坏了就整体丢弃。
- 提示文案从“需要打开那个会话看看吗”改为带位置的“上次的任务被中断了（第 4 轮，12 次工具调用，
  改了 3 个文件）：…”。

### 3 · 从中断点继续（panel.ts）

- 启动提示改为三按钮：**从中断点继续** / 只看会话 / 忽略。
- 「继续」= 先真实加载会话（`currentSession.messages` 即续跑上下文）→ 再发一条
  `buildResumePrompt()` 生成的 user 消息：原任务、中断轮次、中断前最后一句、已改文件，
  并要求“先自查工作区状态再继续，不要从头重做”。
- 团队仍在 `executing` 时追加注记：成员已随进程结束，需要重新派发，不要假设还在跑。
- 防护：webview 重载（宿主仍在跑）不弹误报；已有任务在跑时不自动续跑；
  提示框停留期间若已发新任务（标记被覆盖）则跳过，不抢走新任务的恢复点。

### 4 · 恢复期历史修复（history.ts）

- `MessageHistory.restore` 在既有的“未配对 tool_calls 剥离”之外，
  **同时丢弃无声明者的孤儿 tool 消息**。轮级落库后更容易出现“并行两个调用只落库一条结果”
  的中间态，此时残留的 tool 消息会让 Provider 返回 400（会话一继续就报错）。

### 5 · 中断记忆补写（panel.ts）

- 用户选择「只看会话 / 忽略」时补写一条任务连续性记忆（目标 / 改动文件 / 最后做到哪），
  避免下次开新会话时彻底断片；续跑场景不写，避免与正常收尾的沉淀重复。

### 6 · 评审修复（codeview 发现的四个缺陷）

- **任务归属会话**：任务运行中切会话 / 新建 / 清历史都会 abort 当前 loop，而 `finally` 的落库
  原先以 `currentSession` 为目标——那时它可能已是另一个会话，旧任务的消息会整份写进新会话，
  两个会话互相污染。新增任务身份（`loopIdentities: WeakMap<loop, {sessionId, taskId}>`）：
  落库写回任务自己的会话、不改写 `currentSession`、
  不用当前 `costTracker` / `modeManager` 覆盖归属会话的成本与 planId；归属会话已删除则不复活。
  同一归属守卫覆盖 `finally` 里的镜像回复、线程沉淀、义务扫描、方案采集与 checkpoint 落盘。
- **在飞标记按任务归属**：`endInflightTask(loop)` 只在标记仍属于本任务时清除，否则
  「中断 → 立刻发新任务」的场景会把新任务的中断提示一并删掉。
- **还原任务头**：续跑那轮的 user 消息是系统指令，标记里的「原任务」改取会话首条 user，
  避免连续中断后原目标被续跑指令递归覆盖；待写槽位由 `startTask` 覆盖，早期返回不残留。
- **逻辑任务 id**：在飞标记改按「会话 + 逻辑任务 id」归属。Provider 降级会重建 loop，
  若沿用 loop 自带 id，子 loop 既清不掉父 loop 留下的标记（正常完成也误报「上次被中断」），
  又会把自己的轮次写进新任务的恢复点。id 与 loop 一起存在 `WeakMap` 里，fallback 递归透传。
- **续跑不打掉恢复点**：选「从中断点继续」时不再预先清标记——续跑可能因「已有任务在跑 /
  无可用 Provider」根本没发车，那标记是唯一入口；发车后由新标记自然覆盖。
- **不做时间节流**：轮级落库改为每轮必写。节流窗口内完成的轮次既没进 DB、progress 却已跳到
  后面，崩溃后两者对不上，会让「最多丢一轮」的承诺不成立；补写目标改为当次待写 loop，
  避免旧 loop 的快照顶掉新任务的轮次。
- **暂停后续跑也写标记**：`resumeTask()` 走的是 `runWithProvider`（不经 `startTask`），原先不复位
  「在飞标记」的待写位——从暂停恢复的这次运行中途崩溃就没有恢复入口。现在同样置位，
  并沿用暂停前的原始任务头（而不是占位文案「[用户暂停后继续]」）。

### 7 · 遗留缺口收口（FR-10.1/10.2、FR-1.4 R2、成员通信与读写边界）

- **暂停有了 UI 与真实积压队列**（FR-10.1 AC-10.1.3 / FR-10.2 R1~R3）：新增 `task_paused`
  出站消息与 `resume_task` / `terminate_task` 入站消息，webview 顶部渲染暂停横幅
  （「继续 / 终止」，显示积压条数）。暂停期间用户输入**只入队不发车**（之前会直接开新任务，
  等于把暂停变成"换句话继续跑"）；「继续」按到达顺序把积压消息并进历史由下一轮消费；
  「终止」把它们写入会话并标注 `[已降级｜任务已终止，该消息未被消费]`，不丢记录。
  新增命令 `devSeeker.terminateTask`；切会话/新建/清历史时暂停态按「终止」语义落盘。
- **成员在团队存续期内始终可达**（FR-2.4 R3/R5）：`continuableRegistry` 只有 5 分钟窗口，
  长任务里「成员↔成员 / 用户↔成员」的消息稍晚就发不出去。panel 新增按会话归属的
  `memberResumers`，`send_message` 与线程发言统一经 `findMemberResumer()` 解析；
  同时修掉子代理 `resume()` 沿用**已 abort 的父任务 signal** 导致追问一开跑就被中止的问题。
- **团队↔专家不再互相拒绝**（FR-1.4 R2 / AC-1.4.1 / AC-1.4.2）：`TeamMemberRecord.state`
  扩为 `pending | active | paused`；切到专家/问答时把执行中团队的 active 成员置 `paused`
  并落库（成员保留、界面显示「已暂停」），切回团队恢复 `active`。原来那条
  "团队正在执行，切到其它模式前请先停止/结束团队" 的硬拒绝已删除；同时不再把
  `collabModeOverride` 强行拉回 team（否则等于拒绝降级），暂停成员不接受新消息。
- **成员读面 deny-list**（设计 §7.2）：写有 scope 兜底、读却完全开放。新增
  `checkReadDeny()`：`read_file` / `list_dir` / `grep_code` 命中 `.env*`、`*.pem|key|p12|pfx`、
  `id_rsa|id_ed25519`、`.npmrc` / `.netrc`、`.git/**`、`.devseeker/**` 一律拒绝并回原因给模型。
- **同文件写锁接线**（设计 §7.2）：`WriteLockTable` 原先零调用点。`TaskLoopConfig` 新增
  `onToolSettled`（成功/失败/被过滤都会触发），`runner.ts` 的 `toolGuard` 在成员写前
  `acquire`、落定后 `releaseOwner`；`AgentTool` 新增 `isTeamMember` 让**只读成员**也走
  读面守卫（此前只有带 scope 的成员才装 toolGuard）。锁表按会话重置，避免旧 owner 挡住新会话。
- **跨会话共享状态收口**：`pendingLeaderDmMirror` 单槽改队列（多个 DM 窗口各自都能拿到镜像，
  带会话归属）；`planningAwaitingPlan` 只在仍是当前任务时清除（旧任务收尾曾把它清掉，
  让新任务那轮的解析失败静默无声）；checkpoint 的 `finalizeTurn` 只在仍是当前任务时执行
  （旧任务会把新任务 `beginTurn` 后缓存的待回滚文件当自己的写进去）。

### 8 · 第三轮评审修复（需求再梳理 + codeview）

- **BLOCKER · 暂停期积压消息落库**：`pausedContext.queue` 原先是纯内存，宿主重启 = 用户说过的话
  静默消失，且暂停收尾已清掉在飞标记、连「上次被中断」的入口都没有。现在入队即写会话
  （前缀 `[暂停中｜未消费]`）；继续时按序并进历史并把队列渲染成真实 user 轮；终止时原地改标
  `[已降级｜任务已终止，该消息未被消费]`；加载会话时把无人能消费的残留改标
  `[已降级｜暂停已结束，该消息未被消费]`。`persistCurrentSession` 落库时补回队列条目，
  避免暂停收尾那次 upsert 把它们抹掉。
- **SHOULD · 系统提示不再冒充用户消息**：`startTask` 增加 `origin`（`user` / `system`），
  暂停中只有用户输入入队；`wakeLeaderIfIdle` / 方案派发 / 邮箱兜底 / 中断续跑一律标 `system`，
  暂停时只提示不排队（DM 消息本身已在邮箱里，恢复后由 SP-1 消费，不会双投递）。
- **SHOULD · 恢复指令显式化**：继续时追加「按顺序逐条处理并逐条给出结果」的指令，
  保证 AC-10.2.1「积压 N 条 → 下一轮消费这 N 条」不靠模型自觉。
- **SHOULD · 图片不再静默丢弃**：带图消息入队时把「N 张图片不随队列重放、请重新发送」写进
  落库文本（用户回看记录能看到），而不是只弹 5 秒 toast。
- **SHOULD · 打断语义对齐需求**（FR-10.1 R1/R2/R3）：`pauseTask` 改为**本轮结束后**生效
  （`onTurnEnd` 边界快照 + abort，正在写的文件会写完）；Composer 与主区域会话面板都提供
  「⏸ 打断」+ 行内二次确认（「本轮结束后暂停？[确认][取消]」）与「暂停中…」态；
  原有立即中止按钮改称「■ 停止 / 立即停止」，两种语义不再共用一个 ⏸。
  暂停时把 loop 里待生效的 steering 一并转入积压队列（否则 abort 会当作用户主动停止而丢弃）。
- **SHOULD · 派发闸真正拿到目标类型**：`guardSpawn: () => this.guardCollabSpawn()` 丢了
  `subagentType` 参数，导致 v1.6 的「专家模式拒绝 Implement（可写类型）」与本次新增的
  「暂停成员不得派发」两道闸都不生效——改为透传 info。
- **SHOULD · 成员续跑表生命周期**：删除团队时按成员 id 清理 `memberResumers`（否则已删成员
  仍能响应并消耗 token），并给表加上 128 条上限（每次派发都会产生新 agentId）。
- **SHOULD · 数量上限口径**：`guardCollabSpawn` 的计数从「只数 active」改为「非 pending」，
  避免「切专家 → 派满临时子代理 → 切回团队 → 再派满」把 maxSubAgents 抬高一倍。
- **SHOULD · FR-6.1 R5**：团队降为专家/问答且正停在组织架构 Tab 时，自动切回历史会话并
  `aria-live` 播报「已切回历史会话」。
- **NIT**：删掉 `startTask` 里已不可达的「清除暂停上下文」分支、修正 `memberResumers`/`writeLocks`
  注释错位、去掉 App 里重复的换会话注释、删掉 `pausedContext.images` 死字段。

### 测试

- 新增 `tests/core/loop-turn-end.test.ts`：逐轮回调、回调时 tool 结果已进 history、
  回调抛错不打断、未提供回调行为不变。
- 新增 `tests/core/history-restore.test.ts`：尾部未配对剥离、完整配对保留、
  部分配对的孤儿 tool 消息丢弃、system 锚点。
- 扩充 `tests/core/inflight-task.test.ts`：进度构造/裁剪、序列化向后兼容、
  `buildResumePrompt`、提示文案含位置。
- 扩充 `tests/core/team.test.ts`：成员暂停/恢复纯函数（active→paused、pending 不动、
  重复暂停不计数、paused→active、`isMemberPaused` 边界）。
- 扩充 `tests/core/scope-guard.test.ts`：读面 deny-list（密钥/`.git`/`.devseeker` 被拒、
  普通源码放行、非读路径工具不受影响）。
- 扩充 `tests/core/loop-turn-end.test.ts`：`onToolSettled` 在成功/失败/被过滤时都会回调、
  回调抛错不打断主循环。全量 288 文件 / 4180 用例通过（2 skipped）。

## [2.5.0] - 2026-11-10

按需求 v1.6 落地「团队模式 = 多个专家」：成员与 Leader 能力同源（agent/planner/debugger）、
成员可受限写、成员可与 Leader/同伴通信，同时把专家模式收窄为「单专家、无协作」。

### 1 · 权限矩阵收窄（mode.ts）

- `MODE_CAPABILITIES.expert`：`canDirectMessage` / `canGroup` 由 `true` 改为 **`false`**；
  `canSpawn` 保持 `true`，依据从 FR-11.1 R4 改为 **FR-1.2 R7（临时只读子代理）**。
- `DELEGATE_BLOCKED_TOOLS` 补 `group_create` / `group_send`：改为「默认拦、由模式放行」，
  否则专家模式（无协作）也能建群。
- panel 新增两道门：`guardCollabSend` 的 `canUseCommTool` 检查（运行时）与
  主 loop `toolFilter` 的 `isCommToolAllowed`（执行前），关闭协作时直接放行（C8）。

### 2 · 成员专家化（member-agent.ts）

- `MEMBER_AGENT_TOOLS` 从只读 8 件套扩展为**三角色工具集**：
  执行（读 + 编辑工具）、调试（`get_problems`）、通信（`send_message`）。
  不提供 `bash` / `get_terminal_output`（图灵完备，无法按 scope 校验）与
  `update_plan`（绕过 scope，且成员没有 `create_plan`）。
- `memberAgentSystemPrompt` 改为「三角色能力 + 写作用域 + 沟通方式」，
  不再写“你只有只读工具”。
- `MemberAgentSpec` 带 `scope`，供物化与派发时使用。

### 3 · 受限写（scope-guard.ts + runner/loop/agent 接线）

- 新增 `src/core/collab/scope-guard.ts`：
  `checkWriteScope` / `isPathInScope`（目录前缀 + `*` / `**`）/ `extractWriteTargets` /
  `WriteLockTable`（同一文件只允许一个 owner，供后续并行使用）。
- `TaskLoopConfig` 新增 **`toolGuard`**：参数级守卫，在 `toolFilter` 之后、审批门之前执行；
  越界直接拒绝（不进审批、不落 diff）。
- `RunSubagentOptions.writeScope`：非空时子代理可取回编辑工具；
  `writeCapable` 从「仅 Implement」扩展为「Implement **或** 带 scope 的成员」。
- `AgentTool` 新增 `resolveWriteScope`，panel 按 `subagentType` 的 `-expert<N>`
  反解成员下标并精确匹配团队前缀，两条派发路径（legacy / new）与 `resume` 追问都注入 scope。

### 4 · 方案字段（team.ts / prompts.ts / panel.ts）

- `OrgPlanMember` 新增 `capabilities?` / `goal?` / `initialTask?` / `scope?`；
  `TeamMemberRecord` 新增 `scope?` / `goal?`（随 members 序列化持久化）。
- `parseOrgPlan` 解析四个新字段（非法值丢弃）；新增 `parseMemberCapabilities` / `parseMemberScope`。
- `planSignature` 纳入 `scope`：改作用域等于改写权限，必须算新方案。
- 批准方案时把 `scope` / `goal` 写进成员记录。

### 5 · 成员 → Leader 消息通道（FR-2.4 R3/R5）

- `send_message` 新增 **leader 分支**：Leader 没有可 resume 的 runner，
  不再走 `findRunningAgent`，改走 `onMessageSent` → 线程 + 邮箱。
- panel `onMessageSent` 对 leader 目标：`enqueueLeaderSteering`（SP-1 消费）+ 
  `wakeLeaderIfIdle`（空闲时踢一轮，失败不造幽灵会话）；同时把窗口里的发送者显示为成员名。

### Fixed · 评审（v2.5.0 收口）

第一轮评审拓到 2 个 BLOCKER + 4 个应修项，已全部修掉：

- **成员 scope 会绑错人（BLOCKER）**：`resolveMemberWriteScope` 原来用
  `description.includes(role) || includes(name)`，空 role 时 `includes('')` 恒真、
  role 互为子串时按数组顺序命中 → A 的作用域发给 B。
  改为**按 `subagentType` 的 `-expert<N>` 反解成员下标**（与物化顺序一致）；
  第三轮评审后**删除** description 兜底（它会让任意子代理凭描述命中成员），
  非成员 agent 一律不授写权限；新增 `memberIndexFromAgentName` + 单测。
- **bash 完全绕过 scope（BLOCKER）**：`sh -c "echo > f"` / `node -e` / `find -delete`
  都能无审批写任意文件，`findWorkspaceMutationReason` 的引号剔除注定拦不全。
  成员工具集**移除 `bash` / `get_terminal_output`**；需要跑测试时把命令写进汇报，
  由 Leader 执行（Leader 有全量工具）。prompt 同步写明“你没有终端”。
- **`group_add_member` / `group_rename` 不在能力表**：专家模式仍可改群。
  补进 `COMM_TOOL_CAPABILITY`（`canGroup`）与 `DELEGATE_BLOCKED_TOOLS`。
- **`toolGuard` 异常时 fail-open**：写权限边界改为 fail-closed（抛错即拒绝）。
- **后台子代理没有身份**：`runBackgroundAgent` 把 `bg_*` 传给 `runFn`，
  `runSubagentBackground` 透传到 `agentId`；`send_message` 新增自聊拒绝（`from === to`），
  避免 `dm--leader--leader` 幽灵线程。
- **签名/可见性收口**：`parseMemberScope` 复用 `normalizeScopeEntry` 并排序（`./src` ≡ `src`，
  顺序不影响 `planSignature`）；`isWriteTool` 复用 `EDIT_TOOL_NAMES`（避免新增编辑工具时静默放行）；
  协作启用时通信工具不再受 `tools.profile` 限制（默认 `core` 不含 `send_message`）。
- **专家模式禁用 `create_agent`**：该工具会写 `.devseeker/agents/*/AGENT.md`，
  不属于“临时只读子代理”，与 §7.2“expert 只保留 agent”对齐（`canUseCommTool` 特判）。

### Fixed · 第三轮评审：需求落地的端到端缺口

前两轮修的是“链路是否接对”，这一轮修的是“链路是否真的会被走到”——
权限矩阵是真的，但数据源与触发条件没接上，等于受限写/团队协作整体没生效：

- **出方案 schema 不含 `scope`（BLOCKER）**：`handleTeamStartPlanning` 的硬编码 JSON 只有
  `name/role/duty/reason`，`buildPlanPrompt`（零调用）同样没有；模型永远不输出 scope
  → `parseMemberScope` 恒空 → 全员只读，`scope-guard` / `toolGuard` / `writeCapable` 全是死代码。
  两处 schema 补 `capabilities` / `goal` / `initialTask` / `scope`，并写明“不写 = 只读”；
  方案卡片（`renderPlanMessage`）开始展示 `可写：…` / `（只读）`——用户批准的是含写权限的分工。
- **执行阶段 prompt 自相矛盾**：`renderTeamPhaseSection('executing')` 仍写“子智能体拿不到编辑工具”，
  与成员 prompt 的“可写范围”直接冲突 → 改成“成员在 scope 内可写，scope 外由 Leader 执行”，
  并补充“成员没有终端，测试由 Leader 统一跑”。
- **scope 反查 fail-open（BLOCKER）**：`teams[0]` 兑底 + `description` 模糊匹配会把别团队/别的成员
  的 scope 发给任意子代理。改为**必须** `team<key>-expert<N>` 精确命中团队与下标，
  非成员 agent 一律 `undefined`（删掉兑底）。
- **团队只在第一轮成立（BLOCKER）**：`collabModeOverride='team'` 在 `startTask.finally` 清空，
  而 UI 默认 expert → 第二轮起 Leader/成员的 `send_message` 被整体收窄，出现“能派活、能写、不能汇报”。
  改为：存在 executing 团队时保留 override（`finally` 不清）；重载/切回会话时恢复；
  团队执行中拒绝把模式降到其它值（FR-1.4 R2 的 paused 尚未实现）；`effectiveCollabMode`
  在无 executing 团队时忽略残留 override。
- **专家模式“临时只读”未强制**：`guardSpawn` 带上 `subagentType`，expert 拒绝 `Implement`（可写类型）。
- **`update_plan` 绕过 scope**：它不在编辑工具名单、成员又没有 `create_plan` → 从成员工具集移除，
  规划能力改为体现在汇报的任务拆解里。
- **成员 prompt 过度承诺**：删“与主智能体同级别”“越界并上报主智能体”（实现只回给成员自己）。
- **`goal` / `initialTask` 无人消费**：`goal` 进成员 systemPrompt，`initialTask` 进派发清单
  （成员是 fresh 上下文，不写进 prompt 等于没分配）。

### Added · 协作邮箱收尾兜底（与 M7-1 steering 兜底同构）

- 成员发给 Leader 的消息只在轮边界（SP-1）被消费；若这批工具调用正好落在最后一轮，
  消息会一直 `queued` 到下一次用户输入，用户只看到徽标 +N。
- `startTask` 收尾新增 `maybeResumeForLeftoverMailbox`：有未读 **P0/P1** 时补一轮
  “处理收件箱”任务（新一轮 turn 1 的安全点会把消息注入上下文），并提示用户可见的系统文案。
- 纪律：每个用户轮次**只续一次**（`mailboxResumeUsed`，用户新输入/切会话时重置），
  防止模型反复发消息拖成无限续跑；用户 Stop、Provider 降级（fallback 接管）、协作关闭都不续；
  只看 P0/P1——P2/P3 本来就延迟消费。
- `Mailbox.pendingCountByPriority()` 新增（只数 `queued`，`delivered` 不算）。

### 测试

- 新增 `tests/core/scope-guard.test.ts`（15 条）；
- `mode-permissions` 新增模式能力门/群工具约束/受限写工具层放行用例；
  `member-agent` / `prompts` / `team` / `send-message` 同步更新；
- 本轮新增：`buildPlanPrompt` / `renderPlanMessage` 的 scope 可见性（防 schema 脱钩）、
  Leader 别名自聊拒绝、成员工具集不含 `bash`/`update_plan`、`goal` 进 prompt、
  `pendingCountByPriority` 按优先级计数（delivered 不计）；
- 全量 **286 文件 / 4145 用例**通过（2 skipped）。

## [2.4.2] - 2026-11-10

把窗口缓存从「能用」推到「可长期运行」：补齐字节预算、文件压缩、块读与生命周期。
同时修掉评审发现的 1 个用户可见 BLOCKER 与 3 个接线缺陷。

### P1 · 字节预算（`ThreadBuffers`）

- 每个窗口从「只限 200 条」改为 **条数 + 字节双约束**（默认 200 条 / 512KB），
  另加全局 `totalBytes`（8MB）与 `maxThreads`（12）两道护栏；
- `bytes` 增量维护（`estimateMessageBytes` + `WeakMap` 缓存），`TextEncoder` 按 UTF-8 计量；
- 淘汰至少保留 1 条：单条消息本身超预算时宁可让窗口略超，也不清空（清空比多占几百 KB 更糟）。

### P2 · 块读 + 阈值压缩（`thread-spill`）

- `readTail()` 改为**从文件尾按 64KB 倒着读**，内存峰值 = 一页 + 一个块，与文件总大小无关；
  按 Buffer 字节找换行，多字节字符（中文/emoji）跨块不会被截成 U+FFFD。
- `maybeCompact()`：`stat.size` 超过 `max(2MB, 3×一页)` 时把尾部一页重写到 `*.tmp` 再 `rename`
  原子替换，文件回落到一页以内；多读几页再按 seq 取最新，避免乱序 append 把新消息压掉。
- `readTail` 按 seq 去重（淘汰批次可能重复落盘）。

### P3 · 异步写 + per-file 串行队列

- `appendSpill` / `maybeCompact` / `purgeSpill` 全部异步且走同一文件的串行队列，
  不再用 `*Sync` 阻塞扩展宿主；队列在空闲后自动清理。

### P4 · 生命周期与会话归属

- 删线程 / 删团队 / **删会话** / **清空历史** 都会带走对应缓存（之前只删团队）；
- 启动时 `gcSpill()`：清崩溃残留的 `*.tmp`，并按 200MB 预算淘汰最久未用的文件（不注册定时器）；
- `default/` 孤儿目录自动并入最近会话（早期 UI 无会话时的兜底写法）；
- 缓存归属会话：前端传真实 `sessionId` 优先，只有 `'default'` 才回落到宿主当前会话。

### Fixed · 评审发现的 BLOCKER

- **「加载更早」是死按钮**：`perThreadCap` 原为 200，与每页条数相等，
  `apply()` 从头部淘汰时正好把刚拉回的更早一页丢掉 → `firstSeq` 不变，再点还是同一页，
  且每次点击白写 200 条落盘。现在向前翻页（本批最早 seq 小于当前 firstSeq）
  会**粘性放宽条数上限**（每次 +一页，封顶 5 页），淘汰只发生在封顶之后。

### Fixed · 其余评审项

- **切会话竞态**：`save_thread_spill` 在途消息可能属于已切走的会话，改用前端真实 id；
  `thread_spill` 回包带 `sessionId`，前端不匹配直接丢弃（否则旧缓存会灌进新会话缓冲）。
- **purge 未入队**：删除也走 per-file 串行队列，避免在途 append 把刚删的文件重建出来。
- **Composer 隐藏时高度塌陷**：`display:none` 下 `scrollHeight` 为 0，自适应高度加
  `offsetParent` 守卫，否则切回主对话时输入框被压成一条线。
- `pickVictim` 用 `=== undefined` 判断（空串 threadKey 不再误判为“无窗口”）。
- `leaderIds` / `sidebarSessionId` 改走 ref：它们被 `useEffect(..., [])` 首渲染闭包捕获，
  直接依赖会永远停在初始值。

### Fixed · 第二轮评审（P1–P5 复审）

第一轮修完后复审又拓到 4 个深层问题，已全部修掉：

- **落盘缓存只写不读（最严重）**：`hydrate()` 用 `if (map.has) return` 短路，而
  `load_thread_spill` 是异步文件读、`get_thread_messages` 同步先回 → 缓冲一定已存在
  → **spill 永远不会被采用**（每个淘汰批次都白写盘）。改为按 `seq` 合并，
  且**内存优先**（落盘只能补前段，不能把 DB 新内容盖回旧版）。
- **「加载更早」封顶后仍会死**：prepend 触到条数/字节上限后依旧从头部淘汰。
  现在 prepend 同时放宽字节上限（×5）；若本批完全装不下（firstSeq 没前移）则
  **放弃本批**并置 `hasMoreBefore=false`，不再重复请求、不再白写落盘。
- **可见窗口被 LRU 挤掉**：`apply/hydrate` 新增 `protectKey`（当前主区域窗口），
  后台线程的迟到回包不能再把用户正在看的窗口淘汰掉。
- **大消息线程反复压缩**：压缩保留集改为同时受条数与字节约束（之前只按 200 条，
  平均 >10KB/条 时压缩后仍超阈值，每次 append 都重写 2MB+）。

### Fixed · 其余两项

- `thread_messages` 也带 `sessionId`：切会话后迟到的主数据回包同样丢弃，
  不再只堵 `thread_spill` 一半。
- `purgeSpill` 加**墓碑**（path → 5min TTL）：删会话后 webview 在途的淘汰批次
  不会把刚删的目录重建出来；另加运行期预算兜底（每 500 次写入触发一次 `gcSpill`，
  依旧不注册定时器）。

### Fixed · 第三轮评审（收口）

复审第二轮时又拓到 1 个 BLOCKER 与 5 个收口项：

- **`'default'` 被当成不匹配（BLOCKER）**：前端以 `sessionIdRef` 校验回包，而宿主启动时
  **故意不恢复 currentSession**，UI 长期停在 `'default'`、宿主回的是“最近会话”
  → `thread_messages` 与 `thread_spill` 双双被丢，重载后打开任何窗口都是空白，
  秒开缓存也永不生效。新增纯函数 `acceptThreadPayload()`：`'default'` 作**通配符**放行。
  这正是“修串台反而把主路径关掉”的典型，已加 3 条单测锁住。
- **降级不粘（按钮闪烁）**：`hasMoreBefore=false` 只生效一次，线程来一条新消息就变回 true。
  新增 `blockedBeforeSeq` 粘性标记，只有**一次成功的 prepend** 才解除；
  被新消息挤出头部导致 firstSeq 前移不算。
- **hydrate 预算不一致**：已翻过页的窗口（cap > perThreadCap）用 512KB 裁剪会把
  刚翻出来的历史砍回去。改为与 `apply` 对齐的 5× 字节预算。
- **压缩可能清空缓存**：尾部是 >4MB 单条时 `readTail` 返回空 → `keep=[]` 会把文件重写成空。
  改为“读不到完整行就不动原文件”。
- **GC 绕过队列与墓碑**：启动 GC/预算淘汰的删除也走 per-file 串行队列 + 墓碑，
  不再与在途 append / rename 打架。
- **`sessionId` 改为必填**（`ThreadMessagesPayload`）：可选会让新增 producer 忘带时
  静默绕过校验，又回到“A 的缓存写进 B”。

### Tests（累计）

- `thread-buffers.test.ts` 20 条、`thread-spill.test.ts` 23 条、`thread-route.test.ts` 14 条，
  全量 **285 文件 / 4107 用例**（2 skipped）。

## [2.4.1] - 2026-11-10

修「点主智能体后回不去主对话」：**Leader 的会话被当成普通窗口，把 Composer 整体顶掉了**。

### 现象

点组织架构里的主智能体（或侧栏的 `dm--user--<leaderId>` 窗口）后：

- 主区域换成会话面板，全局 `Composer` 被条件渲染**卸载**；
- 协作模式选择（智能问答/专家/团队）、模式选择器（智能体/规划师/调试）、草稿全部消失；
- 再点回主对话时 `Composer` 是重新挂载的，草稿和展开状态都回不来——
  用户看到的就是“发送窗口不会还原”。

### 根因

`v2.3.8` 起，`handleOpenAgentChat` 对所有 agent（含 Leader）一律 `ensureThread` 并回推
`open_thread`；`v2.3.12` 又把“打开窗口”实现成“用 `ThreadPane` 替掉 `MessageList`”。
两条叠在一起，Leader 这个本来只有一条输出流的角色，被硬造出一个镜像窗口。

### Fixed

- **主智能体 = 主对话**：`handleOpenAgentChat` 识别 Leader 后不再建 DM 线程，
  只回推 `open_thread { threadKey: '' }`；前端空 key → `closeMainThread()`。
- 新增纯函数 `isLeaderDmThread(threadKey, leaderIds)`（`thread-route.ts`）作为唯一判据：
  侧栏点过期 Leader 镜像窗口、`open_thread` 回包、OrgTree 点击都走它。
- `Composer` 改为 **`display:none` 隐藏而非卸载**：草稿、展开状态、
  “@ 引用”等内部状态在窗口切换中不丢（这才是“还原”的关键）。
- `closeMainThread()` 一并复位 `mainThreadView`，下次打开不会沿用上次的「合并」视图。
- OrgTree 主智能体行：点击时**清空成员筛选**并回主对话，
  避免筛选项残留让侧栏看起来“东西都不见了”。
- 侧栏点到 Leader 镜像窗口时给一句提示（“主智能体就是当前主对话，已返回”），
  否则侧栏高亮被清掉，看起来像点了没反应。

### Fixed · 落盘串台（同时修）

`ThreadBuffers.apply()` 之前把 LRU 淘汰的**整窗**消息和当前窗口的溢出消息混进同一个
`evicted` 数组，调用方统一用本次 `payload.threadKey` 落盘 → A 窗口的消息被写进 B 的缓存文件，
A 秒开失效、B 还可能加载出 A 的内容。现在分开返回：
`evicted`（当前窗口溢出）+ `evictedThreads`（各自带 threadKey），分别落盘。

## [2.4.0] - 2026-11-10

每个窗口一份独立缓冲：**迟到回包不再丢弃，只丢弃渲染**。

### Added

- `webview-ui/src/state/thread-buffers.ts`：按 `threadKey` 分桶 + 按 `seq` 合并；
  固定容量（200 条/窗口、12 个窗口），超出从头部淘汰，LRU 淘汰整窗但**绝不淘汰当前窗口**。
- 可见性只影响“是否渲染”：迟到回包属于哪个 `threadKey` 就写进哪份缓冲，
  切回时先 `paintFromBuffer` 秒开，再发一次请求与 SQLite 对齐。
- `src/core/collab/thread-spill.ts`：淘汰部分 append 到
  `.devseeker/cache/thread-buffers/<sessionId>/<safeKey>.jsonl`（JSONL，容忍坏行）；
  协议新增 `save_thread_spill` / `load_thread_spill` / `thread_spill`。
  落盘只是“重载后秒开”的缓存，**SQLite 仍是权威副本**。

### 为什么不是“每条都落盘”

webview 没有 fs 权限，落盘要走宿主 IPC；每条一写就是一次 IPC + 一份双写。
批量淘汰落盘在性价比上更合理，且缓存失败不能影响主链路。

## [2.3.14] - 2026-11-10

对「聊天窗口切换逻辑」连做两轮评审后的收口修复。第一轮发现 1 BLOCKER + 4 SHOULD FIX，
修完第二轮又发现 fillHeight 的 flex 链断裂等问题，一并修掉。

### BLOCKER

- **会话面板打开后审批不可达**：主区域用 `ThreadPane` 替换了 `MessageList`，而内联审批卡
  渲染在 `MessageList` 的 ToolCard 里；`orphanApprovals` 又只收「没有内联卡片」的请求
  → 运行中的任务停在审批上、界面无任何提示。现在 `inlineApprovalHostMounted` 与
  `MessageList` 渲染条件严格互斥：面板打开时全部待审批走浮层。
- **`fillHeight` 的 flex 链是断的**：只给消息区加 `flex:1`，父节点不是 flex 容器 →
  长会话把输入框挤出可视区且消息不滚动。现在根节点在 `fillHeight` 时成为 flex 列。

### SHOULD FIX

- **IME 组字被 @ 补全吞掉**：`isComposing` 守卫提到 `onKeyDown` 第一行，
  否则中文选词上屏被当成"选中成员"（会凭空插入成员名且丢字）。
- **切线程后 @ 补全残留 / 草稿串台**：`ThreadPane` 用 `key={threadKey}` 重建；
  `ThreadView` 的隔离键从 `title` 改为 `threadKey`（群改名不再误清草稿）。
- **会话面板里无法中断**：`ThreadPane` 标题栏新增「⏸ 中断」（Composer 被隐藏时唯一入口）。
- **群聊文案承诺「被 @ 的成员必须回复」但宿主不建群聊 @ 义务**：
  群聊改为「群内发言会交给主智能体转达」；user-agent 保持"必须回复"（该分支确有义务）。
- **Leader 状态语义**：`planning/requirement` 不再映射成 `pending`（会被渲染成"待审批"），
  只有 `executing` 显示在岗绿点。
- **Leader 行筛选无取消路径**：与成员行一致改为 toggle。
- **`beforeSeq` 分页回 replace**：宿主对"加载更早"回 `append`，
  不再整体替换缓冲丢掉新消息。
- **`open_thread` 双拉竞态**：宿主已拉过一次，前端 `skipFetch`，避免旧快照覆盖新内容；
  `history` 与 close 对称清 `pendingGapRef`。
- **主区域会话区高度**、**agent-agent 渲染 disabled 输入框**、**合并视图标注
  「本会话全部工作事件」**、**OrgTree tooltip 与实际行为对齐**。

### 测试

- 新增 `webview-ui/src/components/org/__tests__/thread-view.test.tsx`（4 例，jsdom）：
  @ 补全插入、切线程收起补全、IME 组字不发送不插入、只读会话 disabled 输入框
- 全量：283 文件 / **4058 用例通过**（2 skipped）

## [2.3.13] - 2026-11-10

补齐 07-prototype 里剩下的两处交互细节。

### Added · @ 补全（对齐原型的 picker）

- `ThreadView` 输入框：输入 `@` 弹出候选（线程参与者，去掉"我"），
  `↑/↓` 选择、`Enter/Tab` 确认、`Esc` 关闭、鼠标点击可选。
- `@` 后出现空白即视为普通文本，不误弹。
- 由 `ThreadPane` 把 `participantNames` 作为候选传入主区域会话。

### Added · 群成员状态点

- 群聊成员条每个成员前加状态点：`active` = 实心绿（在岗）、
  `pending` = 虚线黄（待审批）、其余 = 空心灰（空闲）。
- 状态来源：`teams[].members[].state`（Leader 视为在岗），
  由 App 汇总成 `memberStates` 传给 `ThreadPane → ThreadView`。

### Changed · 输入框提示文案对齐原型

```
运行中的智能体将在下一轮看到你的消息 · 被 @ 的成员必须回复（最迟下一轮）· 输入 @ 可补全
```

只读窗口的提示改为「要与团队沟通，请用主对话或成员窗口」
（旧的"请用底部输入框"在侧栏内联视图移除后已不成立）。

### 测试

- 双端 tsc 通过；全量 281 文件 / 4054 用例通过（2 skipped）

## [2.3.12] - 2026-11-10

按 `docs/plans/mockups/07-prototype.html` 重做主区域交互。核心差异：**用户要的不是"侧栏里的小窗口"，
而是"点智能体 → 主区域切到它那个会话，并在标题栏切换 对话 / 合并"**。

### Added · 主区域会话面板（ThreadPane）

- 新增 `webview-ui/src/components/ThreadPane.tsx`，标题栏与原型 `.hd` 对齐：
  `◧/⇄/◨ + 会话名 + 类型 + [对话|合并] + 记录 + ×`。
- `对话` 视图渲染消息流 + 输入框（`agent-agent` 自动只读）；
  `合并` 视图渲染**双泳道时间线**（work 事件 × 聊天消息按时间交错）。
- 打开会话时全局 `Composer` 隐藏，避免"两套发送入口"。

### Changed · 交互改成原型行为

| 交互 | 原型（07-prototype） | 旧实现 | 现在 |
|---|---|---|---|
| 点组织架构里的智能体 | 主区域切到它的会话 | 仅筛选窗口列表 | **打开该成员会话到主区域** |
| 点团队名 | 切团队 + 打开主窗口 | 折叠/展开 | **切团队 + 打开主窗口**（三角仍负责折叠） |
| 点窗口列表 | 主区域显示该会话 | 侧栏内联只读面板 | **主区域显示** |
| 显示方式 | 标题栏 [对话/合并] | 无 | **有** |
| 待审批成员 | 虚影不可点 | 无对话按钮 | 仍不可对话（只能筛选） |

- `SessionDrawer` 移除内联 `ThreadView`（它同时是"两个视图共享缓冲"串台问题的根源），
  侧栏只保留「组织架构 + 窗口列表 + 时间线」。
- 宿主 `open_thread` 事件改为直接在主区域打开（点子智能体「对话」与切团队共用）。

### 测试

- 双端 tsc 通过；全量回归见输出

## [2.3.11] - 2026-11-10

对 v2.3.9/v2.3.10 的修复再做一轮评审，修掉 **2 BLOCKER + 4 SHOULD FIX**。

### BLOCKER

- **群聊 @ 义务必然误报**：v2.3.9 给群分支补了 `MentionObligationStore.create`，但群成员
  ①收不到投递（`recipientIds` 为空）②没有写群线程的权限（群只允许 Leader 发言），
  于是 60 秒后**必然**弹「@ 提及超过 60 秒未回应」，并把成员的 `pendingCount` 顶到上限，
  使其 `send_message` 被拒 —— 表现为「专家不说话」。
  现在群聊**不建义务**，`mentions` 只留作 UI 展示；`group_create` 的返回文案同步删掉那句承诺。
- **窗口唤醒造幽灵会话**：`wakeLeaderIfIdle()` 在 `currentSession` 为空时（面板刚打开/
  新建会话后是默认状态）调 `startTask`，后者会**新建**一个以 nudge 为标题的会话；
  那个会话里没有团队，Leader 等不到上下文、mirror 直接 return，DM 窗口依旧单向，
  历史里还多出一条「你在对话窗口收到一条用户消息，请处理。」的怪会话。
  现在先 `ensureCollabSession()` 并提示「正在准备会话，请 1 秒后再发一次」，且加 `taskStarting` 防并发起两轮。

### SHOULD FIX

- **S-1 每轮都把 assistant 全文镜像进 Leader DM**：主对话聊 50 轮就灌 50 条，未读永远清不掉；
  且用 `list(sid)[0]` 取团队（多团队会认错）、文本幂等会吞掉合法重复回复。
  改为**仅当本轮由该 DM 窗口发起**时镜像一次（`pendingLeaderDmMirror`），
  Leader 身份从 `thread.participants` 反查，幂等条件改为「上一条是 Leader 且文本相同」。
- **S-2 切会话后侧栏仍停在旧窗口**：新增的归属校验会让发言被拒，而用户找不到“重新打开”入口。
  `history` 到达时一并清 `activeThreadKey` / `threadMessages` / `hasMoreBefore`。
- **S-3 旧命名专家目录永久残留**：2.3.7~2.3.9 的 `team<N>-expert<M>` 不会被新前缀清理命中，
  且仍可被 Leader 用旧 `subagent_type` 静默派发到过期职责。
  新增 `isLegacyMemberAgentName()` + `cleanupLegacyMemberAgents()`：物化时清扫旧命名目录，
  且只删**内容确为本工具生成**（systemPrompt 含「你是团队「」）的那些。
- **S-4 主区域窗口没有「加载更早」**：加 `mainThreadHasMoreBefore` 状态与 `onLoadMore`，
  与侧栏能力对齐。

### 测试

- `member-agent.test.ts` +2（旧命名识别 / 不误伤新命名与用户 agent）
- 双端 tsc 通过；全量回归见输出

## [2.3.10] - 2026-11-09

清掉 v2.3.9 里明确记录的三条已知限制。

### 1 · 群聊不再绕过频率 / 去重 / 防震荡

- `guardCollabSend` 对 `group--` 目标**不再提前放行**：仍限 Leader，但随后照常走
  对聊挂起 → @义务上限 → `guardSend`（长度/频率/作用域） → 同源去重 → 出口计数。
- 作用域闸把**群键自身**计入合法收件人（否则会被当成"未知收件人"拒掉）。
- 效果：Leader 在群里循环刷同一句话会被"同一条消息 5 分钟内已发过"拦住，
  每分钟出口频率也计入 `OutboundRateCounter`。

### 2 · 成员专家产物可清理 + 命名可反算

- `memberAgentName(teamKey, index)` 改为**从 teamId 派生**短键：
  `team-mw4y4nz6-bjno` → `teamz6bjno-expert1`。名稳定、可反算，不再怕会话内增删团队。
- 新增 `pruneStaleMemberAgents()`：批准方案时**删掉方案缩员后多出来的目录**；
  `handleDeleteTeam` 调用 `removeTeamMemberAgents()` 把该团队的全部成员目录清掉，
  并 `agentLoader.invalidate()`。
- 失败只 `warn`：清理属于卫生工作，不阻断业务动作。

### 3 · Leader 的回复也会落回「人↔Leader」窗口

- 新增 `mirrorAssistantReplyToLeaderThread()`：每轮落库后把最终 assistant 文本
  追加到 `dm--<leaderId>--user` 线程（幂等：与上一条相同则跳过），
  并推送刷新——于是那个窗口不再只有用户自己说的话。

### 测试

- `member-agent.test.ts` +4（teamId 派生稳定性/不碰撞/目录名安全/数字兼容）
- 全量：281 文件 / **4052 用例通过**（2 skipped）

## [2.3.9] - 2026-11-09

对 v2.3.7/v2.3.8 做完整代码评审，修掉 **4 BLOCKER + 6 SHOULD FIX**。

### BLOCKER

- **B1 人↔成员窗口是单向的**：子代理 `resume()` 的返回被丢弃，窗口永远只有用户自己那一条。
  现在把 `summary` 回写成 agent 消息（发送者用成员名），窗口オ成为双向。
  Leader 窗口的回复仍出现在主对话区（Leader 只有一条输出流），窗口内会有明确提示。
- **B2 主区域窗口串台 + 跨会话写入**：主区域与侧栏共用 `threadMessages`，
  侧栏切窗口会把主区域内容换掉；`mainThreadKey` 也不随会话清理。
  现在主区域用独立缓冲 `mainThreadMessages` + `mainThreadKeyRef`，`history` 到达时全部重置；
  宿主侧新增 `thread.sessionId !== sid` 与 `kind === 'agent-agent'` 拒绝。
- **B3 第二个团队覆盖第一个团队的专家定义**：`buildMemberAgentSpecs` 里 `teamIndex = 1` 是硬编码，
  两团队都写 `team1-expert1/AGENT.md`。 改为参数化（按团队在会话中的序号）。
- **B4 窗口发言唤不醒空闲 Leader**：邮箱只在 SP-1 轮边界消费，Leader 空闲时永远不会处理。
  新增 `wakeLeaderIfIdle()`：无运行任务时踢一轮（nudge 文案不带正文，避免与邮箱注入重复）。

### SHOULD FIX

- **S1 多团队认错 Leader**：`teamStore.list(sid)[0]` 改为按 agentId 反查所属团队（leaderId 或 members）。
- **S2 归属/越权校验**：`send_thread_message` 校验线程属于当前会话且不是 agent-agent；
  `open_agent_chat` 校验 agentId 属于本会话团队（不再为任意 id 建线程）。
- **S3 群不存在时谎报成功**：`onMessageSent` 可返回 `false`，`send_message` 据此返回
  “群聊 xxx 不存在或已归档”。
- **S4 群聊丢 @ 义务**：群分支补上 mentions 解析 + `MentionObligationStore.create` + `markAnswered`，
  与私聊一致（FR-4.1/4.2）。
- **S6 主区域对 agent-agent 线程也显示输入框**：主区域按 `kind` 禁用输入，宿主也已拒绝。
- **S7 中文输入法误发送**：`ThreadView` 与主 `Composer` 的 Enter 发送均加 `isComposing` 判断。

### CONSIDER

- 切窗口清空草稿（`ThreadView` 用 `title` 作依赖）。
- 用户/群消息不再写 `recipientIds`（成员邮箱无消费者，只会积累永不结算的死行）。
- 群消息 `sender.name` 改用成员名/团队名，不再显示 agentId。
- `subagent_type` 先 `trim()` 再解析（自定义 agent 是精确匹配，空格漂移会让整轮派发失败）。
- `group_create` 返回文案改为 `to=group--<groupId>`（与新的 send_message 一致）。
- `open_agent_chat` 存储未就绪时不再静默返回，改为 hold 提示。

### 明确未做（已知限制）

- **群聊绕过频率/去重/防震荡**：`guardCollabSend` 对群目标仍提前放行（仅校验 Leader 身份）。
  群刷屏防护需要先把“收件人”概念扩到群，留待后续。
- **物化产物不清理**：删除团队/方案缩员不会删 `.devseeker/agents/team*-expert*`。
- **Leader DM 回复不落窗口**：Leader 只有一条输出流（主对话），窗口只保留用户发出的消息。

### 测试

- `member-agent.test.ts` +1（不同 teamIndex 不冲突）
- `send-message-group.test.ts` +1（群不存在 → ok:false）
- 全量回归见输出

## [2.3.8] - 2026-11-09

按 1 → 2 → 3 补齐**窗口与群聊**（设计 §4.1 / FR-3.4 / R5）。

### 1 · 人 ↔ 成员对话窗口（设计 §4.1 `user--<agentId>`）

- 协议：入站 `open_agent_chat`、`send_thread_message`；出站 `open_thread`。
- 组织架构树：已激活成员的右侧新增「对话」按钮（pending 不显示）→ 宿主确保
  `dm--user--<agentId>` 线程存在后回推 `open_thread`，前端自动切换并拉历史。
- `ThreadView` 新增输入框（Enter 发送 / Shift+Enter 换行）：
  - `dm--user--leader` → Leader 邮箱（唯一消费点仍是 SP-1）；
  - `dm--user--<子代理>` → `continuableRegistry.resume()`（与 `send_message` 同通道）；
  - `agent-agent` 窗口仍保持只读（那是智能体互聊记录）。
- 新增 `src/core/collab/thread-route.ts`：`parseThreadKey` / `peerOf`，
  按**最后一个 `--`** 切分（参与者 id 自带 `-`），非法输入一律 null 不猜。

### 2 · 群聊发言

- `send_message` 的 `to` 支持 `group--<gid>`：不走 `findRunningAgent`（群不可 resume），
  直接写群线程并返回 `group_message_sent`。
- 发送守卫：群聊目标**仅 Leader 可用**（子代理不得自行群发，FR-3.4）。
- 群窗口输入框可用：宿主写群线程 + 投 Leader 邮箱（由 Leader 在群内转达），
  并扇出 `recipientIds` 给全部成员。

### 3 · 主区域窗口

- `ThreadView` 增「在主区域打开」；App 新增 `mainThreadKey`，
  主编辑区在主对话下方渲染完整窗口（带「← 返回对话」）。

### 测试

- 新增 `tests/core/thread-route.test.ts`（8）：dm/group 解析、带 `-` 的 id、非法输入、peerOf
- 新增 `tests/core/send-message-group.test.ts`（3）：群目标不查 runner 且写线程、
  群发受守卫约束、普通 agentId 仍走 resume

## [2.3.7] - 2026-11-09

团队成员不再是“统一 Research 子代理”：**每个成员物化为专属专家 agent**。

### 问题

用户反馈：“子智能体怎么是子代理，不是独立的专家模式的智能体？”

事实核对（设计口径）：

- `agent-team-architecture-design.md` 明确写：`Thread 的 agent 不占 maxConcurrent（它们不是独立 TaskLoop）`、
  `Session 1:1 Runtime（本期单 loop）`、团队模式下**写操作由 Leader 独占**。
  所以“让每个成员跑独立 TaskLoop”不是本期设计目标（与 Q-8=A 并行决议冲突）。
- 但**实现确实偷懒了**：所有成员都用同一个内置 `subagent_type: "Research"` 派发，
  成员差异只写在 prompt 文本里 —— 从 UI 和模型行为看都只是“一堆通用子代理”。

### Fixed

- 新增 `src/core/collab/member-agent.ts`：把方案成员渲染成子代理定义
  （只读工具白名单 + 专属 systemPrompt：职责、结论优先、交回主智能体）。
- 批准时 `panel.materializeTeamMemberAgents()` 为每个成员写
  `.devseeker/agents/team1-expert<N>/AGENT.md`（复用 `renderAgentMd`，与 `create_agent` 同格式），
  并 `agentLoader.invalidate()`；派发提示词改为**逐个指定 `subagent_type`**，
  而不是一律 `Research`。
- 拿不到工作区 / 写盘失败 → 回退内置 `Research`，不阻断建团队。

### 明确未做（需要单独确认）

- **独立 TaskLoop 的成员**：与设计决议冲突，需先改设计（Q-8=A）。
- **人 ↔ 单个子智能体的聊天窗口**（`user--<agentId>`）与 **主区域窗口**：
  目前窗口只在侧栏内联展示，且 `ThreadView` 是只读。
- **群聊发言**：`group_create` 能建群、群线程能展示，但 `send_message` 的 `to`
  只接受 agentId/leader，**发不到群** —— 需扩展投递路由。

### 测试

- 新增 `tests/core/member-agent.test.ts`（9）：名字幂等/不撞内置类型/描述含职责/
  systemPrompt 含只读边界/工具集无写工具/AGENT.md frontmatter 可解析

## [2.3.6] - 2026-11-08

修「按提示回『可以』却不创建子智能体」：**提示与实现脱节**。

### 现象

侧栏在 `planning` 阶段写着“在对话里回「可以」或提调整”，但用户回「可以」后：
只跑了一次普通 `startTask`，模型礼貌回一句，**成员永远是空**。

### 根因

`team_submit_feedback` 只挂在**卡片按钮**上（OrgPlanCard.tsx:89）。
用户输入路径只接了 `tryStartPlanningByText`（requirement→planning），
**完全没有 planning 阶段的反馈路由** → 打字审批无处可去。

### Fixed

- 新增 `panel.tryHandlePlanFeedbackByText()`，并在 `send_user_input` 里先于 `startTask` 调用：
  - `approve`（可以/行/同意…）→ 走 `handleTeamFeedback` → 批准 → 派发子智能体；
  - `adjust`（不要前端/改成 2 个…）→ 走同一入口 → `revise`，由 Leader 重出方案；
  - `ambiguous`（嗯…/是不是有点多）→ **不接管**，继续普通对话，让模型追问。
- `handleTeamFeedback` 的批准分支改为**优先用已入库的 `team.plan`**：
  旧实现总是重新解析“最后一条 assistant 文本”，用户若先问了一句别的再回「可以」，
  最后一条不是方案 → 报“没找到方案”而无法批准。
- 侧栏提示改为可执行的文案（同时指明卡片按钮）。

### 测试

- `evaluateFeedback('可以') → create`、`('不要前端') → revise`、`('嗯…') ≠ create` 现场校验通过
- 全量回归见输出

## [2.3.5] - 2026-11-08

对 2.3.1~2.3.4 做一轮对抗式代码评审，修掉评审提出的 **2 个 BLOCKER + 6 个 SHOULD FIX**。

### BLOCKER

**B1 · 重载后侧栏仍然是空的（且比 2.3.0 更糟）**
2.3.1 把协作数据从 `'default'` 桶搬到了真实会话，但读侧没同步：
重载后宿主 `currentSession` 为 undefined（`tryRestoreLatestSession` 刻意不恢复），
UI 只能发 `'default'` → `TeamStore.list('default')` 恒为空。
修法：`collabSessionId()` 无当前会话时**只读**兜底到「最近一个会话」，
且 `team_start_planning / team_submit_feedback / delete_team` 改为以**团队自己的 session_id** 为准，
避免 `ensureCollabSession` 再造新会话把老团队写丢。

**B2 · 方案卡片没有任何恢复路径**
三个断点叠在一起，导致重开后永远看不到批准按钮：
1. `handleLoadSession` 里先采集推卡、再 `post(history)`，而 `history` 是**整体替换**消息流 → 卡片被冲掉；
2. `isSamePlan` 命中后直接 return，所以第二次不会再推；
3. `ready` 分支完全没有恢复逻辑。
修法：新增 `restorePlanCard(sessionId)`，**从 DB 的 `team.plan` 直接重推**，
挂在 `handleLoadSession` 的 history 之后 与 `ready`（有当前会话时）。

### SHOULD FIX

- **S1 · planning 期每条普通问答都弹“方案解析失败”**：`capturePlanFromAssistant` 新增 `announce` 选项，
  只有「开始组建」那一轮（`planningAwaitingPlan` 标记）才提示，其余静默。
- **S2 · 只改 duty/parallelism 的方案永远进不了库**：`planSignature` 指纹扩展到
  `parallelism + name + role + duty`（仍排除 rationale）。否则“把 Agent-2 职责改成写测试”
  会因指纹相同被跳过，批准后子智能体拿到旧职责。
- **S3 · 批准时出现两张一模一样的卡片**：批准路径不再推新卡，改为 `state:'approved'` 状态迁移；
  `ORG_PLAN` reducer 按 teamId 去重（新版本把旧卡置 `superseded`，批准把卡置 `approved`）。
- **S4 · 进度快照不受时间守卫约束**：`migrateProgressSnapshots` 现在只迁移
  「团队确实已挂到本会话」的条目；早退分支不再无条件迁移（旧行为会把被守卫拦下的团队的进度搬走，两边都读不出）。
- **S5 · `ensureCollabSession().then(...)` 没有 catch**：三个写入口全部补 `.catch` 回 `team_feedback_result`，
  `handleTeamCreate` 内部也包 try/catch —— 存储降级/占位库时 `TeamStore.create` 会抛，旧代码是静默无反馈。
- **S6 · `parseOrgPlan` 用 `Math.random()` 兜底成员名**：改为按位置 `Agent-${i+1}`。
  随机名会让指纹每次都变，正是“一次普通问答把 v1 推到 v5”的元凶。

### CONSIDER 同步修掉

- **C1 · `teamStore` 被永久绑到占位 `InMemoryDb`**：`initDb()` 换真实库后重置 `teamStoreInstance`（并清 `lastInboxTotal`），
  避免 `get_teams` 早于 WASM 初始化时把协作读写钉死在内存库上（表现为“团队永远不出现”）。

### 测试

- `team.test.ts` +3（只改 duty / 只改 parallelism / 全同）
- `prompts.test.ts` +1（缺 name 按位置命名且两次解析一致）
- `session-adopt.test.ts` +2（守卫拦下时进度快照不得搬走；无可认领行时不动快照）

## [2.3.4] - 2026-11-06

修「加载 Web 视图时出错：Could not register service worker: InvalidStateError」
与 `tree-sitter.wasm` 缺失引发的 unhandledRejection。

### Fixed · Service Worker 注册竞争

`src/webview/html.ts` 里注入的“注销残留 SW”脚本，原本在文档**一开始**就执行：

```js
if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistrations().then(…) // 立即 unregister
```

而 VS Code 的 webview 正是靠它自己的 SW 去服务 `vscode-webview://` 下的
`main.js` / `main.css`。启动瞬间注销会与**本次加载的注册**竞争，
在部分 VS Code 版本上直接报：

```
Could not register service worker: InvalidStateError:
Failed to register a ServiceWorker: The document is in an invalid state.
```

现改为 `load` 事件 + 5s 后清理（**只清理，不重载**）：本次加载不受影响；
若上次真残留了坏 SW，下次打开就是干净的。

### Fixed · tree-sitter.wasm 未随包

日志里的 `ENOENT .../out/tree-sitter.wasm` + `unhandledRejection`：
`Parser.init()` 默认按 `__dirname + '/tree-sitter.wasm'` 解析，bundle 后是 `out/`，
而 esbuild **不会拷贝 wasm**。现在构建时自动拷
`node_modules/web-tree-sitter/tree-sitter.wasm → out/tree-sitter.wasm`，
AST 切分不再降级为行式切分。

### 测试

- 全量回归见输出；`out/tree-sitter.wasm` 构建产物已验证存在（190 KB）

## [2.3.3] - 2026-11-06

修「重启后团队名字消失」：**存储降级成内存库时必须报警**。

### 现象与证据

现场日志（`DraftPort/.devseeker/logs/runtime.log`，重载后）：

```
ERROR sqlite.db: Cannot find module 'sql.js'
  Require stack: ~/.vscode/extensions/devseeker.devseeker-2.3.2/out/extension.js
  msg: "sql.js WASM module not available, using in-memory stub"
INFO  sqlite.migrator: legacy migration done {sessions:0, ...}
ERROR extension: ENOENT .../out/tree-sitter.wasm
```

磁盘上的库文件完好（`devseeker.sqlite` 17 MB），团队/会话都还在；
真正的问题是 **我上一轮装的是 `vsce package --no-dependencies` 打的单文件包**，
里面没有任何 `node_modules`（实测：平台包 31 个 `node_modules/sql.js` 条目，单文件包 0 个），
所以 `sql.js` 加载失败 → 回退内存库 → 侧栏空空如也。

### Fixed

- `sqlite-db.ts`：新增 `getStorageFallbackReason()` / `__resetStorageFallbackReason()`，
  降级时记录原因。
- `extension.ts`：激活后若处于降级状态，除 `log.error` 外**弹 `showErrorMessage`**，
  明确告知“历史会话与团队不会显示、新数据也不会保存，请安装完整平台安装包”。
  在此之前它只写一行 log，用户只会以为“数据丢了”。

### 发版纪律（写进 CHANGELOG 以免再犯）

- 本地验证/发布一律用 `npm run package`（含依赖 + 离线模型 + 平台原生库）；
- `npx vsce package --no-dependencies` 只能用于“看包大小/文件清单”，**不可安装**。

### 测试

- 全量回归：见输出（降级路径依赖真实模块缺失，单测不覆盖，靠日志+弹窗双重可见性保障）

## [2.3.2] - 2026-11-06

修「团队创建依然没有完成」的真正卡点：**方案出炉后不推卡片，用户没有可点的批准按钮**。

### 现象与证据

现场库（`DraftPort/.devseeker/data/devseeker.sqlite`）：

```
teams:  team-mw4y4nz6-bjno  session=s-mw502og5-…  phase=planning  plan_json=null  member_ids=[]
日志:   21:18:20 adopted orphan collab data into session {teams:1, threads:1}   ← 2.3.1 的认领已生效
        21:25:01 checkpoint label="可以开始组建了…"                          ← 方案已输出
```

也就是说：团队建了、会话归属对了、Leader 也输出了合格的方案 JSON
（用现场文本跑 `parseOrgPlan` → 4 个成员全部解析成功），
**但 `plan_json` 仍为 null，也没有 `team_plan_ready` 卡片**。

### 根因

方案解析与卡片推送都写在 `handleTeamFeedback` 的 `create` 分支里——
只有用户**先打字批准**才会执行。而用户看到的是纯文本 JSON，界面上既无卡片也无按钮，
自然无从批准；卡在这里就以为“团队没创建成功”。顺序是反的：
先出卡片 → 用户点击批准 → 才建人。

### Fixed

- 新增 `panel.capturePlanFromAssistant()`：任务收尾（`runWithProvider` 的 finally，
  在 session 落库之后）与 `handleLoadSession` 各采集一次，解析成功就
  **入库 + 推 `team_plan_ready` 卡片 + 记 `plan_change` 事件**。
- 幂等靠 `team.ts` 新增的 `planSignature()` / `isSamePlan()`：指纹只含
  「成员名 + 角色」，分工没变就不重推卡片、不重复升版（否则一次普通问答会把 v1 推到 v5）。
- 解析失败不再静默：推一条 `hold` 提示告诉用户“重新出方案或说要改哪里”。
- `handleTeamFeedback` 改为复用已入库方案：分工相同则不再 `revisePlan`，
  避免“批准”让版本凭空 +1。

### 现场验证

- 真实会话最后一条含方案的 assistant 文本（1558 字）→ `parseOrgPlan` 解析出
  4 个成员（门禁与迁移治理 / 工具装配链 / 环境与真机夹具 / 证据包与台账认定）、`parallelism=3`。
- 加载该会话即会补采集 → 卡片出现 → 可点击批准。

### 测试

- `team.test.ts` +5（指纹相同/角色变化/新增成员/顺序变化/undefined）
- 全量回归见输出

## [2.3.1] - 2026-11-06

修一个**团队建了却在发第一条消息后消失**的真实故障（用户现场日志 + 数据库已验证）。

### 根因：团队被写到 `session_id='default'`，之后再也读不到

时间线（`DraftPort/.devseeker/logs/runtime.log` + `devseeker.sqlite`）：

```
20:23:54  点「新建团队」 → teams.session_id = 'default'（此时还没有会话）
            ↳ 侧栏此刻还能看到（UI 也是用 'default' 查）
20:24:35  发第一条消息 → startTask 新建会话 s-mw4y5jji-…
之后      侧栏改按 s-mw4y5jji-… 查 → 团队消失，且永不出现
```

UI 在无会话时给协作请求兜底 `sessionId='default'`（`App.tsx` 的 `sidebarSessionId`），
而 `startTask` 随后会**新建**一个会话，两边从此不同键。数据库里确实有 `teams` 行，
所以不是“没创建”，而是**发第一条消息后丢失**。

### Fixed · 写侧（真正的根因）

- 新增 `panel.ensureCollabSession()`：协作**写**操作（`team_create` / `team_start_planning` /
  `team_submit_feedback`）在无会话时直接造一个真实会话、**先落库**再写数据。
  `'default'` 桶从此不再被写入（只用于读历史残留）。
  这同时解决了两个衍生故障：`新建对话 → 建团队 → 打开旧会话` 时团队永久不可见；
  两个窗口共用一库时孤儿被另一端的下一个会话抢走。
- 读侧 `resolveCollabSessionId(hostSessionId, preferred)`（纯函数）统一优先级：
  宿主有会话就以宿主为准，否则采信 UI 的真实 id，最后才退 `'default'`。

### Fixed · 历史数据修复（`src/core/collab/session-adopt.ts`）

`adoptOrphanCollabData(db, {sessionId, sessionCreatedAt})` 把 `'default'` 下
时间不晚于会话起点的 `teams / threads / work_events` 改挂到该会话，并同步改写
`meta['progress.<teamId>']` 里内嵌的 `sessionId`（否则认领后进度区是空的）。

三条约束（均为首轮评审后修正）：
1. **不按 teams 门控**：三张表各自迁移，否则“团队迁走、线程失败”会让线程永久锁死；
2. **迁移后复核 `remaining`**：本仓库 sql.js 的 `run()` 会吞掉异常并返回 `changes:0`，
   事务内也感知不到失败，只能靠“迁移前后计数差”判断真实迁移量并留待重试；
3. **只挂在会话生命周期点**（`ensureCollabSession` / `startTask` 预创建 / `handleLoadSession`），
   **不在读路径 `pushTeams` 里写库**（否则一次侧栏刷新就可能搬走别的窗口的数据）。

### 评审发现并修掉的阻塞级问题

- **认领发生在会话落库之前**：`startTask` 先造内存会话再认领，若本轮在
  `buildUserContent`（附件过大）或 Provider 选择阶段提前 `return`，会话从未落库，
  数据被挂到一个**幽灵 id** 上且不会再被任何路径救回。现改为**先 `saveSession` 再认领**。
- **读路径写库**：`pushTeams()` 里的认领已移除（见上）。
- **删团队会漏线程**：按派生 key 额外精确删除「用户↔Leader」线程，
  覆盖仍在 `'default'` 桶、`listThreads(sessionId)` 扫不到的遗留线程。

### 为用户现有数据做的验证

拿现场库副本跑了一遍认领：孤儿团队 `team-mw4y4nz6-bjno`（phase=requirement）
与它的线程 `dm--leader-team-mw4y4nz6-bjno--user` 均成功改挂，`default` 清空。

### 测试

- 新增 `tests/core/session-adopt.test.ts`（11）：`resolveCollabSessionId` 优先级三条 /
  三表改挂 / **无线程门控** / 时间守卫 / 幂等 / default 与空 id 直返 / 混批按行粒度 /
  **进度快照 sessionId 迁移** / **缝测试（建团队→建会话→`TeamStore.list` 可见）**
- 全量回归见下方“验证”输出

## [2.3.0] - 2026-11-06

发布汇总版本：自 2.0.2 起的协作链路修复与 FR 补齐随本版本一并发布。

包含的批次（详细变更见下方各小节）：

| 版本 | 主题 |
|---|---|
| 2.1.0 | 长程记忆与重启恢复（在飞标记、任务连续性、线程沉淀） |
| 2.1.1–2.1.2 | 团队创建“点了没反应”三层根因修复 + 设计条款全链路对齐 |
| 2.1.3–2.1.6 | 三处设计缺口接线（ToolContext.agentId / SP-1 / Mailbox）+ 评审回归修复 |
| 2.1.7–2.1.8 | FR-7 进度汇报接线 + 进度快照落库 + 阶段约束注入 |
| 2.1.9 | FR-8.3 主智能体待处理徽标 |
| 2.2.0 | 删除团队 UI + 级联清理 |
| 2.2.1 | FR-8.2 分页与序号空洞补拉（并修正首屏取最老一页的缺陷） |

### 明确不做

并行 / `SessionRuntime` 方向：Q-8=A 已否决，需先改设计决议。

## [2.2.1] - 2026-11-06

补齐 FR-8.2 的分页与空洞补拉，并修正一个**首屏看错端**的真实缺陷。

### Fixed · 首屏拿到的是最老一页，不是最新一页

原实现 `store.getMessages(threadKey, { limit: 200 })` 是 `seq > 0 ORDER BY seq ASC`，
对超过 200 条的线程，打开窗口看到的是**最早**的 200 条，最新的消息看不到。
现改为 `ThreadStore.getPage()`：首屏走 `beforeSeq = total + 1`，取最新一页。

### Added · 纯函数模块 `src/core/collab/thread-gap.ts`

- `findSeqGaps(seqs, {expectedStart, expectedEnd})`：返回闭区间缺失段；
  支持前导/尾部缺口（只看相邻差值会漏掉“最前面从没加载”和“最后几条没到”）。
- `resolveMessageWindow({totalSeq, page, afterSeq, beforeSeq, limit})`：决定本次查哪一段；
  首屏取最新一页，`limit` 夹到 `[1, page]`。
- `mergeBySeq(existing, incoming)`：按 `seq` 去重合并升序（幂等重拉不重复）。
- `THREAD_MESSAGE_PAGE = 200`。

### Added · 增量拉取协议

- `get_thread_messages` 支持 `afterSeq` / `beforeSeq` / `limit`。
- 新响应 `ThreadMessagesPayload { threadKey, mode:'replace'|'append', messages, totalCount, hasMoreBefore }`；
  `ThreadMessagePayload` 增加 `seq`。
- `ThreadStore.getPage()`：只给 `afterSeq` 时**升序**取“接下来 N 条”，给 `beforeSeq` 时降序取最新页再反转。
  （初版两条路径都按 DESC 取，测试立即暴露 11..13 被取成 18..20。）

### Added · 前端（FR-8.1 R2 / FR-8.2 R3/R4）

- `App` 维护 `threadMessagesRef` 内存镜像：
  - `replace` 替换、`append` 合并；
  - **收到后自动算空洞并补拉**（只补中间/尾部缺口，前导缺口交给用户手动加载）；
  - `pendingGapRef` 去重，避免重复请求同一段。
- `ThreadView` 顶部新增「加载更早的消息」按钮（`hasMoreBefore` 为真时显示）。
- `ThreadList` 条目在 `hasMore` 时显示 `…`，tooltip 说明“共 N 条，打开后按需加载”。
- `ThreadSummaryPayload.hasMore`：`messageCount > 200` 即标记，**不在快照里推全量**。

### 测试

- 新增 `tests/core/thread-gap.test.ts`（21：空洞边界、窗口解析、合并去重）
- `thread-store.test.ts` +5（首屏最新页、更早分页、增量段、空线程、升序返回）
- 全量回归：**278 个测试文件、4004 个用例通过**（2 skipped）

## [2.2.0] - 2026-11-06

新增**删除团队**的 UI 交互与完整级联清理（FR-13 多团队）。

### 背景

多团队已经能建、能切换，但没有删除入口：建错了只能“忽视它”，侧栏永远挂着。
而删团队不能只删一行 `teams`：线程、邮箱、@ 义务、进度快照都是它的下游。

### Added · UI

- `OrgTree` 团队行新增 **×** 按钮：
  - **仅在鼠标悬停时显现**（删除不可逆，不给常驻误点）；
  - 键盘可达（`role=button` + Enter/Space）；
  - `aria-label="删除团队 <名>"`，红色（`--vscode-errorForeground`）。
- 链路：`OrgTree` → `SessionDrawer.onDeleteTeam` → `App` 补上 `sessionId` →
  `postToHost({ type:'delete_team', sessionId, teamId })`。

### Added · 宿主删除语义

- 协议新增入站 `delete_team`。
- `panel.handleDeleteTeam()`：
  1. **执行中拒绝**：“任务正在执行，请先停止后再删除团队”
     （与 EX-3「降级先暂停」同构，避免删正在被写的对象）；
  2. 级联删除该团队参与的**所有线程**（`user--leader` + 参与者含 Leader/成员的
     agent-agent/群聊），以及每条线程的 `mailboxes` / `mention_obligations` /
     `thread_messages` / `threads`；
  3. 清沉淀水位（`collab.mem.seq.<threadKey>`）与进度快照（`progress.<teamId>`）
     及内存 `lastProgress`；
  4. 删除 `teams` 行，记一条 `phase_change → deleted` 工作事件，刷新侧栏。
- 新增 `ThreadStore.deleteThread(threadKey)`：单事务、先子表后主表，
  与按会话批删的 `deleteSession` 区分，**只删一个团队不影响同会话其它团队**。

### 测试

- `thread-store.test.ts` +2（只删目标线程、兄弟线程四张表不受影响；删不存在不抛错）
- 全量回归：**277 个测试文件、3978 个用例通过**（2 skipped）

## [2.1.9] - 2026-11-06

补最后一个可感知性缺口：**主智能体邮箱待处理消息没有 UI 提示**。

### 问题

子智能体发给 Leader 的请示进 `mailboxes`，但只在**主 loop 的轮边界**被消费。
Leader 空闲时这些消息会一直躺着，而侧栏只显示一条线程消息——
用户看不出「Leader 还没看到」，以为已经处理了。

### Added

- **`Mailbox.pendingByThread(agentId)`**：按线程统计 `queued` 条数（`delivered` 不算——
  它已被安全点取走，算进去会让徽标永远消不掉）。
- **协议 `collab_inbox`**（`CollabInboxPayload`）：`{sessionId, leaderPending, byThread}`。
- **panel `pushCollabInbox()`**：挂在 `pushTeams()` 与 `drainAgentMailbox()` 消费后；
  **计数未变则不推**（`lastInboxTotal` 去重，避免每轮刷屏）。
- **侧栏徽标**：`SessionDrawer` 在组织架构 Tab 顶部显示「主智能体待处理 N」（>99 显示 99+）。
  按 FR-8.3 R5：**不 Toast、不发声、不闪烁**。

### 测试

- `mailbox.test.ts` +4（空态、按线程分组降序、`delivered` 不计入、跨 agent 隔离）
- 全量回归：**277 个测试文件、3976 个用例通过**（2 skipped）

## [2.1.8] - 2026-11-06

收尾 v2.1.7 遗留的两项：进度快照持久化、两个死 prompt 导出的处理。

### Added · 进度快照持久化（设计 §6.11）

- `progress.ts` 新增：`PROGRESS_META_PREFIX` / `progressMetaKey` /
  `serializeProgressReport` / `parseProgressReport` /
  `saveProgressSnapshot` / `readProgressSnapshot` /
  `clearProgressSnapshot` / `clearAllProgressSnapshots`。
  **复用 `meta` 表（键 `progress.<teamId>`），零 schema 变更**。
- panel：`publishProgress()` 推送前落库；`pushTeams()` 尾部调
  `restoreProgressSnapshots()`（只在 `lastProgress` 缺失时读一次，幂等）——
  重启 / 新窗口后进度区不再退回空白。
- 清理：删会话时连带删该会话各团队的进度快照；清历史时 `clearAllProgressSnapshots()`。
  同时补上 **`TeamStore.deleteAll()`** —— 之前清历史不删 `teams`，侧栏重拉旧团队会“复活”。

### Changed · `REQUIREMENT_SYSTEM` 接上，`FEEDBACK_SYSTEM` 删除

- **接上**：新增 `renderTeamPhaseSection({mode, phase, maxSubAgents})`，在
  `buildSystemPrompt()` 末尾按团队当前阶段注入：
  - `requirement` → 只澄清需求、禁止提方案/建人，并告知数量上限（FR-2.6 R4 / FR-2.7 R1）；
  - `planning` → 等用户批准/调整，禁止创建子智能体；
  - `executing` → 写由 Leader 独占、子代理请示由 Leader 裁决、提示 `report_progress`。
  非团队模式 / 无团队 → 空串（零注入，关闭态零变化）。
  在此之前，`REQUIREMENT_SYSTEM` 是死导出：阶段有了，模型却从没被告知阶段约束。
- **删除** `FEEDBACK_SYSTEM`：它描述的 LLM 兜底判定路径从未实现
  （`feedback.ts` 是纯规则），属永远发不出去的字符串。文件头已记录理由。

### 测试

- `progress.test.ts` +13（序列化/反序列化、夹取与截断、非法输入、meta 键、
  真 SQLite 往返、会话不匹配、单删/全删）
- `prompts.test.ts` +6（`renderTeamPhaseSection` 三阶段 + 零注入 + 互不相同）
- `team-store.test.ts` +2（`deleteAll`）
- 全量回归：**277 个测试文件、3972 个用例通过**（2 skipped）

## [2.1.7] - 2026-11-06

放弃并行方向，改为把现有串行链路按设计目标补全。本轮补上 **FR-7 团队进度汇报**
（设计 §6.11）——它此前只有一处硬编码的 0%，`progress.ts` 的
`shouldPublish()` / `trimSummary()` / 4 条估算规则全部零调用。

### Added · `report_progress` 工具（FR-7 / 设计 §6.11）

- 新增 `src/core/tools/report_progress.ts`，`safetyLevel: 'read_only'`，参数 `percent`(0–100) + `summary`。
- **估算规则内联到工具描述**（模型可见）——设计要求的“规则注入主智能体 prompt”落地：
  ① 按权重不按数量；② 允许下调；③ 不 ±2% 抖动；④ 无进展保持原值。
  同时在描述里明确“只在子任务完成/阶段切换/阻塞裁决/开始结束调用”，
  禁止每次工具调用与每轮调用。
- 回调 `onReport` 返回 `{ok:false, reason}` 时把原因回给模型（不静默丢弃）。

### Added · 进度推送接线

- `panel.publishProgress(sessionId, teamId, {percent, summary, reason})`：
  夹取值 → `trimSummary` → `shouldPublish(prev, next)` 节流 → `progress_snapshot`。
- `panel.reportTeamProgress()`：只在**有执行中团队**时接受上报，并置位 `progressReportedForTask`。
- `panel.finalizeTeamProgress()`：任务收尾时若 Leader 本轮未上报，补一条
  “本轮任务结束（Leader 未上报进度）”，**不覆盖** Leader 自己的文案。
- 方案批准时的硬编码 0% 改为走 `publishProgress(..., reason:'started')`。

### Changed · `ProgressReason` 扩展

- 补 `'started'` / `'finished'`（设计 §6.11 的“任务开始/结束需更新”）。
- 关键节点集合抽成 `KEY_NODE_REASONS = {started, finished, phase_change, plan_change, agent_blocked}`，
  这些原因无视节流直接推送。

### 测试

- 新增 `tests/core/report-progress.test.ts`（8：校验 / 字符串数字兼容 / ok:false / 抛错）
- `tests/core/progress.test.ts` +5（started/finished 关键节点、回退也推、节流边界）
- 全量回归：**277 个测试文件、3954 个用例通过**（2 skipped）

### 本轮明确的取舍

- **不做并行**：Q-8=A（`agent-team-requirements.md:1290-1296`）已否决；
  本轮的“优化”全部落在串行链路的完成度上。
- **进度不自动推导**：设计明确“进度是主智能体的总结，不是聚合”，
  所以宿主不根据子代理完成数自己算百分比；未上报时只用兜底文案。

## [2.1.6] - 2026-11-06

继续梳理协作链路，修 1 个真实缺陷、补 1 个逻辑漏洞、清 3 处死代码。

### Fixed · 会话级状态未重置

`AntiOscillation`（去重表 / 对聊计数 / 挂起 / inform 与 replan 配额）与
`OutboundRateCounter`（60s 出站计数）都是**纯内存**状态，但从未在会话切换时清空。
后果：新建会话后可能因“同一条消息 5 分钟内已发过”被莫名拦住；
上一个会话的对聊挂起会带到新会话。

新增 `resetCollabRuntimeState()`，在 `handleNewSession` / `handleLoadSession` /
`handleClearHistory` 三处调用（同时重置 30s 义务扫描时间戳）。

### Fixed · 专家模式派发无上限

`guardCollabSpawn` 之前只在**有团队**时计数；专家模式下通常没有团队 →
`currentCount` 恒为 0，`maxSubAgents` 形同虚设，Leader 可无限派发。

改为分口径计数：
- 团队模式 → 只数 `state === 'active'` 的成员；
- 专家模式（无团队）→ 用 `continuableRegistry.listActive()` 在册数。

### Changed · 模式解析抽成纯函数

`effectiveCollabMode()` 的逻辑提为 `config.ts` 的 `resolveEffectiveCollabMode()`：
优先级 **内部覆盖 > UI 同步 > 默认**；其中“默认”在启用时回落 `expert`（与 UI 一致），
而非 `qa` —— 这正是 v2.1.4 修过的 B3 类故障的根因。抽成纯函数后可单测。

### Removed · 死代码

- `SendMessageDeps.registerContinuableAgent` / `unregisterContinuableAgent`：
  全仓零调用（真正入口是 `AgentTool.onSpawned`）。
- `CollabBridge` 的 `rollbackDelivered`：返回 0 的空实现，零调用。

### 测试

- `collab-config.test.ts` +4（`resolveEffectiveCollabMode` 四种优先级）
- 全量回归：**276 个测试文件、3941 个用例通过**（2 skipped）

### 仍然存在的取舍

- `drainAgentMailbox` 每轮会新建 `Mailbox` / `ThreadStore` / `CollabBridge`：
  三者都是无状态薄包装，分配开销相对一次 LLM 调用可忽略，故不做缓存（避免引入失效风险）。
- `Mailbox.digest()` 当前无生产调用点，仅作为将来 tool-boundary 降级的 API 保留（有单测覆盖）。

## [2.1.5] - 2026-11-06

按审查建议收尾三项遗留：消除 drain 双实现、mailbox 事件驱动 GC、义务扫描 30s 节流。

### Changed · 消除双实现

- **`CollabBridge` 成为唯一 drain 入口**：`panel.drainAgentMailbox` 不再自己拼注入块，改为
  构造 `CollabBridge` 并调 `buildSteering(agentId, turn, { allowPriorities })`。
  - `buildSteering` 新增第三参（优先级白名单 / 批次上限 / 合并窗口可覆盖）；
  - 返回值新增 `skippedChatter` / `dropped` / `hasInform`；
  - 内部走 `ContextBudgeter.pack`，**panel 不再引用 `ChatInjectionItem`**；
  - sticky（replan/handoff）判定收拢到 bridge 内部。
  这样“两套 drain 抢同一张表”的隐患消除，且 drain 逻辑重新变得可单测。

### Added · mailbox GC（设计 §6.9 的“无定时器”折中）

- `Mailbox.gc({ now, settledTtlMs?, staleQueuedTtlMs?, maxSettledPerAgent? })`：
  - 清 `consumed` / `digested` 且超过 7 天的行；
  - 清长期（默认 24h）未消费的 **P3**；
  - 每 agent 已结算行超 500 条时删最旧的（`ORDER BY ... DESC, entry_id DESC` 保证确定性）。
  - **不动 `queued` 的 P0/P1/P2** —— 清了等于静默丢消息。
- 调用点：面板 `ready`（启动）与任务收尾各一次（不加定时器，契约 C6）。

### Added · 义务扫描节流

- `maybeSweepObligations(sessionId, now)`：挂在 **SP-1 安全点**上，按 30s 时间戳节流。
  这实现了设计 §6.9 `setInterval(30s)` 的语义，但不注册定时器（C6）。
  至此义务扫描有四个时机：启动 / 每 30s 轮边界 / 任务收尾 / 侧栏拉数据。

### 测试

- `mailbox.test.ts` +4（`gc` 三类清理 + 空态；含“P1 queued 永不因超期被删”断言）
- `collab-bridge.test.ts` +3（`allowPriorities` 扩展到 P2、`hasInform` 真假、sticky 全文保留）
- 全量回归：**276 个测试文件、3937 个用例通过**（2 skipped）

### 设计偏离说明（正式记录）

- 设计 §6.9 写的 `setInterval(30s)` 与契约 C6「不注册新定时器」直接冲突。
  本期选择遵守 C6，用「安全点 + 30s 时间戳节流」达成等价语义。
  若后续需要严格定时，应先修改 C6 再改实现。

## [2.1.4] - 2026-11-06

v2.1.2 / v2.1.3 的代码审查修复：3 个阻塞级 BUG + 6 个 SHOULD FIX。
全部集中在 `panel.ts` 的协作守卫层（唯一没有单测覆盖的一层）。

### Fixed · 阻塞级

| # | 问题 | 后果 | 修复 |
|---|---|---|---|
| B1 | 发送守卫的 `teamMemberIds` 只含方案成员，而团队快照里的 Leader 是 `leader-team-xxx`、工具层却用 `'leader'` | 团队模式下**每一条子→主消息都被拒**（作用域检查），请示链路完全断 | 引入 `LEADER_ALIASES`（`leader`/`main`/`主智能体`/`team.leaderId`）并入作用域 |
| B2 | `canConsumeInform` 每轮都被调用（含空批次）→ 第 4 轮起配额耗尽；随后 `digest(['P2','P3'])` 把消息改成 `digested` | 工具已报“已投递”，消息却**永远不被读** | 改为 `peekInformQuota`（只读）+ `recordInformConsume`（真取到 P2 才扣）；**删除 digest 降级**，配额用尽时 P2 留队列等下个窗口 |
| B3 | webview 本地默认 `expert`，但挂载时从未下发 `collab_mode_switch`，宿主 `runtimeCollabMode` 为 null → `cfg.mode` 恒 `'qa'` | 用户看到“专家”，宿主按“只读问答”**拦掉所有 Agent 派发** | `App.tsx` 挂载即同步一次协作模式 |

### Fixed · 重要

- **S1 同一条消息投两次**：`onMessageSent` 的 `blocked` 分支仍在 `steerUser`，与新的邮箱+SP-1 叠加。已删除该调用，只保留审计事件。
- **S2 去重表先写后判**：`isDuplicate()` 在作用域/频率/义务三闸之前执行，被拒后 5 分钟内无法重试。已把去重移到所有闸之后。
- **S3 XML 截断破损**：`renderChatInjection` 按字符 `slice` 会切出半截 `<msg>`。改为**逐条累加**：超预算整条丢弃并注 `<!-- 另 N 条… -->`；仅当第一条就超时才截它的正文。
- **S4 数量守卫算错口径**：统计的是“方案成员数”（`claimPendingMember` 只改 id、不改长度），方案成员数 == `maxSubAgents` 时**每一个都拒**，额外派发也永不受限。改为只数 `state === 'active'`。
- **S5 分工消息永不消费**：`ensureLeaderThread` 的 `recipientIds` 用的是 `leader-team-xxx`，而消费侧只 drain `'leader'` → 团队创建引导语与分工表**必然永久停在 queued**。改为写 `'leader'`。
- **S6 对聊刹车几乎不触发**：`isAck` 误用「无 @」判定，绝大多数往返不计数；`exceeded` 也没有真正挂起。改为 `isAck = impact === 'no-op'`，并新增 `pausePair/isPairPaused`（5 分钟真实阻断），只上报一次。

### Changed

- **`blocked` / `replan` 消息改落 `P1`**：先判 impact 再定优先级，避免被 P2 消费配额延迟。
- `guardCollabSpawn` 的 `maxDepth` 改用常量 `MAX_DELEGATION_DEPTH`（原为字面量 `1`）。
- `ensureLeaderThread` 增加 `collab.enabled` 短路（契约 C8）。
- 线程消息的 `receiver.role` 不再硬编码 `worker`：收件人是 Leader 时记 `main`。
- `renderChatInjection` 对**正文**做 XML 转义，防止正文里的 `</chat_injection>` 提前闭合边界。

### 测试

- `anti-oscillation.test.ts` +7（peek/record 不空扣、turn=1 不空窗、pausePair 全部分支）
- `context-budget.test.ts` +2 / 改 1（单条截正文仍闭合、多条整条丢弃、正文转义）
- 全量回归：**276 个测试文件、3930 个用例通过**（2 skipped）

### 仍存在（已知取舍）

- `CollabBridge` 仍未接线（`panel.drainAgentMailbox` 是另一套 drain 实现），两者将来同时接线会抢同一张表的消息。
- `mailboxes` 陈旧行无 GC（删除会话/清历史已级联清理）。
- 设计 §6.9 的 `setInterval(30s)` 未采用（契约 C6）。

## [2.1.3] - 2026-11-06

补齐 v2.1.2 遗留的三处设计缺口（§6.2/§6.3 Mailbox 与安全点、§6.6 防震荡、§6.7 上下文预算）
以及它们共同的前置：`ToolContext.agentId`。

### Added

- **`ToolContext.agentId`**（设计 §7.2 前提）：
  - `TaskLoopConfig.agentId` 透传到每次工具调用；主 loop = `'leader'`，
    子代理 = `agent-<8位hex>`（由 `Agent` 工具生成并经 `RunSubagentOptions.agentId` 透传）；
  - `SendMessageTool` 用它作为真实发送者：`onMessageSent` / `guardSend` 均新增 `from`；
  - 线程消息的 `sender` 不再一律记为 `leader`，子→子/子→主归属正确。
- **`src/core/collab/anti-oscillation.ts`**（设计 §6.6，6 项机制）：
  合并窗口（800ms，供 Mailbox 复用）、同源去重（5min）、P2 消费配额（每 10 轮 3 次）、
  replan 配额（10min 3 次）、对聊刹车（同一对 agent 连续往返 4 次 → 挂起上报，ack 不计数）、
  单 agent 未完成义务上限（5 条）。全部纯内存 + 调用方传入 `now`（不注册定时器，契约 C6）。
- **`src/core/collab/context-budget.ts`**（设计 §6.7）：
  `compressChatItems()` 按固定 4 步压缩（P3 → 计数、P2 → 首句+末句、P1 → 全文、
  replan/handoff → 永久全文）；`renderChatInjection()` 输出设计规定的 `<chat_injection>` XML；
  `ContextBudgeter.pack()` 只产出 chat 注入、work 原样返回（工作侧压缩仍归 `ContextManager`，避免双重压缩）。

### Changed

- **SP-1 安全点落地（设计 §6.3）**：`TaskLoopConfig.onSafePoint` 在每轮边界（steering 之后、
  提醒之前）调用；返回文本写入 `history` 并 emit `steering_applied`；抛错不打断主循环。
  - **只给主 loop 装安全点**：`drainAgentMailbox('leader', turn)` 消费 leader 邮箱；
    子代理的消息是 `await resume()` 同步投递的，再让它消费邮箱会把已处理的消息重注入；
  - **`send_message` 发给 leader 不再直接 `steerUser`**，改为“写邮箱 → 下一轮边界消费”，
    避免同一条消息被投两次（之前 `mailboxes` 只写不读，现在 leader 侧真正在读）。
- **`CollabBridge` 输出改为 XML**：`buildSteering()` 现在产出 `<chat_injection>`（设计 §6.7），
  纯文本形态降级为兜底。
- **发送路径接入防震荡**：去重（5min）、义务上限在 `guardCollabSend()` 里前置拦截；
  对聊刹车与 replan 配额在 `onMessageSent` 里计数，超限转 `blocker` / 降级为记录。

### 测试

- 新增 `tests/core/anti-oscillation.test.ts`（16）、`context-budget.test.ts`（15）、
  `loop-safe-point.test.ts`（4）；`collab-bridge.test.ts` 按 XML 格式修正 3 个断言。
- 全量回归：**276 个测试文件、3921 个用例通过**（2 skipped）。

### 仍未覆盖

- `mailboxes` 表的长期清理：现依赖删除会话/清历史时的级联删除（v2.1.0 已加），
  但**未消费的陈旧条目**仍会在库里累积（无 GC）。
- 设计 §6.9 写的 `setInterval(30s)` 未采用（契约 C6）：义务扫描仍靠启动/轮末/侧栏三个时机。

## [2.1.2] - 2026-11-05

按设计文档（`docs/plans/agent-team-requirements.md` / `agent-team-architecture-design.md`）
逐条对齐协作链路，修复 5 处“设计与实现脱节”的根因。

### 根因与修复

| # | 设计条款 | 修复前 | 修复后 |
|---|---|---|---|
| 1 | §8.2 `collab_mode_switch`；§7.5.2 `mode` | 协议无此消息，`readCollabConfig().mode` 恒为 `'qa'`，所有 `can()` 跑到只读 | 新增 `collab_mode_switch` 消息；panel 持有 `runtimeCollabMode`，统一走 `effectiveCollabMode()` |
| 2 | §7.2 子代理过滤 ctx 应为 `role: 'worker'` | `delegateContext` 写死 `role:'main', depth:0`，团队期间子代理被当 Leader（可递归派生 / 建群） | 改为 `role:'worker', depth:1`：`send_message` 仍可用，派生/建群被拦 |
| 3 | FR-11.1 R4 + §7.2 `MODE_ALLOW.expert` 含 `agent`/`create_agent` | `expert.canSpawn = false`，专家模式无法派生 | `canSpawn = true`；同时在 `can()` 加“worker 永不可派生”第二道闸 |
| 4 | FR-12.2 / §7.5.3 数量守卫 | `guardCreateSubAgent` **全仓零调用**，`maxSubAgents` 不生效 | `AgentTool` 新增 `guardSpawn`，panel 注入（只数 worker，不含 Leader） |
| 5 | §7.3 发送守卫 6 条 | `guardSend` **全仓零调用**，频率/长度/作用域/子直连用户全部失效 | `SendMessageTool` 新增 `guardSend`，panel 注入（`OutboundRateCounter` 60s 窗口） |
| 6 | §6.10 确认后事务性动作 | 建团队只写 `teams` 一行，无 `user--leader` 线程、无分工消息 | 新增 `ensureLeaderThread()`：建线程 + 写系统消息；方案批准时再写分工表 |

### 关键细节

- `effectiveCollabMode()` 优先级：内部覆盖（团队创建）> UI 选择 > 配置默认；
  所有 `can()` / 守卫 / `delegateContext` 统一走它，不再各处拼 `?? cfg.mode`。
- 发送守卫先守后发：被拦的消息**不调用 `resume`、不落库**（避免“守了但照发”）。
- 数量守卫在参数校验之后、两条执行路径之前，超限直接把理由回给模型。
- 团队创建时的引导消息与方案批准后的分工消息都落在 `user--leader` 线程，作为可审计的分工记录（设计 §6.10）。

### 测试

- 新增 `tests/core/send-message-guard.test.ts`（4）
- `tests/core/agent-tool.test.ts` +2（guardSpawn 拒/放行）
- `tests/core/mode-permissions.test.ts` 按设计修正 2 个旧断言（专家可派生 + 深度守卫仍生效）
- 全量回归：**273 个测试文件、3886 个用例通过**（2 skipped）

### 未覆盖（已在评审报告 §4 记录）

- `mailbox` / `collab-bridge` 仍未接线（设计 §6.3 SP-1 未实现）：当前子→主消息走 `steerUser` 裸调；
  `mailboxes` 表只写不读。
- `anti-oscillation`（§6.6）、`context-budget`（§6.7）模块缺失，EX-12「4 个来回挂起」无法满足。
- `ToolContext` 仍无 `agentId`：`send_message` 的 sender 一律记为 `leader`，子→子消息归属不准确。

## [2.1.1] - 2026-11-05

修复「创建团队后点『创建』，实际什么都没创建」。

### 根因（三层，逐层可验证）

1. **指令指错了工具**：方案批准后的任务让 Leader “用 `create_agent` 工具创建 N 个子智能体”，
   但 `create_agent`（`src/core/tools/create_agent.ts`）**只写 `.devseeker/agents/<slug>/AGENT.md`
   自定义子代理模板，不会启动任何实例**。它也没有 `subagent_type` 参数
   （`additionalProperties: false`），而提示词却让模型传 —— 连参数校验都过不了。
2. **agentId 无处回写**：`claimPendingMember` 唯一调用点在 `registerContinuableAgent` 回调里，
   而该回调在全仓库**零调用点** → 团队成员永远停在占位 id `member-<teamId>-N` / `pending`，
   组织架构树显示「计划中」＝用户看到的「没创建」。
3. **子代理结果不带身份**：`<subagent_result>` 没有 `agent_id`，模型即使派发成功也无从追问。

### Fixed

- **改为真派发**：方案批准后的任务改为「用 `Agent` 工具在同一轮并行派发」，
  `subagent_type` 用 `Research`（内置只读子代理），`description` 固定写成 `<成员名> — <角色>`，
  并明确告知“不要用 `create_agent`”。
- **`AgentTool` 新增 `onSpawned` 回调**（同步 + 后台外的两条路径都接）：
  派发前生成稳定 `agentId`（`agent-<8位hex>`），把 `{agentId, agentType, description, resume}`
  交给上层。回调抛错不影响派发。
- **结果带 `agent_id`**：`formatSubagentResult` 在 `<subagent_result>` 上输出 `agent_id="..."`，
  模型可据此 `send_message` 追问。
- **团队创建真正落地**：panel 的 `onSpawned` 做两件事——
  ① `claimPendingMember` 把成员从 `pending` 回写成真实 agentId（组织架构树立刻 active）；
  ② `continuableRegistry.register` 登记 `resume`，`send_message` 发给团队成员不再报「未找到子代理」。
- **匹配规则抽成纯函数**：`team.ts` 新增 `pickPendingMemberIndex(members, description)`
  （role 优先 → name → 兜底第一个 pending），替换 panel 里的内联逻辑，可单测。

### 测试

- `tests/core/team.test.ts` +8（`pickPendingMemberIndex` 全部分支）
- `tests/core/agent-tool.test.ts` +3（onSpawned 携带 id/resume、回调抛错不阻断、未提供回调正常）；
  原成功路径用例改为断言 `agent_id` 属性存在。
- 全量回归：**272 个测试文件、3880 个用例通过**（2 skipped）。

## [2.1.0] - 2026-11-05

长程记忆 + 重启恢复。**不含并行**（并行已被设计决议否决，见下）。

### 为什么不做并行

| 决议 | 出处 |
|---|---|
| Q-8 = A：本期仍为单 TaskLoop 内调度，视觉可并列，**实际串行推进**；B（真并行）依赖另一份方案 | `docs/plans/agent-team-requirements.md:1290-1296` |
| OOS-1：多面板/多窗口属另一份方案 | 同上 `:1167` |
| design:129：不假设任何并行能力已具备；若要落地应挂 `SessionRuntime`，而不是另起一套 | `docs/plans/agent-team-architecture-design.md:129` |

且 `parallel-sessions-plan.md` §9-§13 声称落地的 `session-runtime.ts` / `SessionTabs.tsx` /
`runtime-center-view.ts` / `devSeeker.parallel.*` 在本仓库**零代码**（`git log --all` 全历史为空）。

### Added · 重启恢复

- **在飞任务标记**（`src/core/session/inflight.ts`）：`startTask` 发车时写 `meta.inflight.task`，
  崩溃重启后弹提示「上次任务被中断」并可一键回到该会话。**只提示，不自动续跑**
  （与 `tryRestoreLatestSession()` 的「不自动打开会话」决策一致），24h 过期或会话已删则静默清除。
- **中断轮消息保底**：发车时先把本轮用户输入写进 `sessions.messages`。
  先前 `persistCurrentSession` 只在任务 `finally` 执行，宿主被 kill 时整轮消失。
- **`@` 义务扫描补两个触发点**：`ready`（启动）与任务收尾。先前只在侧栏 `get_teams` 时扫描，
  从没人打开侧栏则过期义务永远不上报。仍**不注册定时器**（契约 C6）。
- **协作数据级联清理**：`ThreadStore.deleteSession()` / `deleteAll()`，删会话与清历史时一并清
  `threads / thread_messages / mailboxes / mention_obligations / work_events` 及团队记录。
  先前只删 `sessions`，其余五张表成为孤儿行，且 `mailboxes` 全仓无任何删除路径。

### Added · 长程记忆

- **任务连续性记忆**（`src/core/memory/task-continuity.ts`）：任务收尾写一条
  `history_task_workflow` 系统类别记录（目标 / 改动文件 / 未完成项）。
  注入侧不改 prompt：`renderTaskContextSection()` 已把该类别纳入候选，
  由既有链路 `panel → builder.taskContext` 生效。新增开关 `devSeeker.memory.taskContinuity`（默认 true）。
- **协作线程沉淀**（`src/core/collab/thread-memory.ts`）：线程静默后写一条
  `task_summary_experience` 记忆（开场 / 收尾 / 参与人 / 条数），`search_memory` 可检索。
  幂等靠 `threads.seq` 与 `meta.collab.mem.seq.<threadKey>` 水位比较，不跟踪脏标记、不加定时器。
- **本会话新记忆当轮可见**：`syncTurn` 写入后打布尔标记，下一轮构建 prompt 时用实时列表
  覆盖一次记忆树骨架（仅标题级），不破坏 L0 冻结快照设计。

### Changed

- `IMemoryProvider` / `MemoryManager` / `BuiltinMemoryProvider` 新增 `createSystem()`
  （可选方法，未实现的 provider 返回 `undefined` 并由调用方降级），
  让系统沉淀类别不再被「工具层只允许写可写类别」挡住。
- `sqlite-db.ts` 新增 `deleteMetaString()` helper。
- `overview.ts` 的 `TASK_CONTEXT_CATEGORIES` 加入 `history_task_workflow`（仍受 top-2 上限约束）。

### 数据库

**不新增表、不改 `CURRENT_SCHEMA_VERSION`（仍为 4）。** 在飞标记与沉淀水位全部复用 `meta` 表。

### 测试

- 新增 `tests/core/inflight-task.test.ts`（22）、`task-continuity.test.ts`（27）、
  `thread-memory.test.ts`（20），`thread-store.test.ts` 扩 `deleteSession` / `deleteAll`（+4）。
- 全量回归：**272 个测试文件、3869 个用例通过**（2 skipped）。

### Docs

- 新增 `docs/plans/V2.1-MEMORY-RECOVERY.md`（本版方案）。
- 新增 `docs/plans/V2.1-PLAN-REVIEW-V2.md`（逐行核验的评审报告）。
- `docs/plans/V2.1-PARALLEL-MEMORY-RECOVERY.md` 标记为**已作废**（并行部分驳回）。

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
