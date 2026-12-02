# Agent Note：通过分支上下文统一运行时归属并退场旧版 Pi

Status: proposed

[English](2026-11-12-session-runtime-binding.md) | 中文

## Problem

此前 Agent 执行入口始终通过可变的 `agent.type` 字段选择 driver，即使会话分支已经存在权威的原生上下文与后端（`context -> backend.locator.kind`）。因此，更换会话所属 Agent 或修改 Agent 类型可能导致用错误引擎打开已有原生历史。同时，在 `pi-durable` 已成为新对话默认引擎、且 `sessionHistory`（`referenceHistory`）已支持在新 Durable 上下文中注入产品历史前缀后，继续维护两套 Pi 引擎（`pi` 与 `pi-durable`）带来了重复的运行时适配器、命令目录和历史迁移逻辑。

本次检查基线为 `ff0761fdb3d8db0fc76be58b61bb2214eb0bacad`。内置通用 Agent（`cherry-assistant`、`cherry-support`）与创建向导已默认使用 `pi-durable`，`AgentEditDialog` 已不再展示运行时信息，且主线新增了 `local` CLI Agent 与 `claude-code`、`pi-durable` 并存。但 `AgentChatContextProvider`、`AgentSessionRuntimeService`、`AgentSessionForkOperations`、`skillCommands` 和 `doctorIncident` 仍直接按 `agent.type` 选 driver，且 `packages/agent-runtime-pi` 与 `src/main/ai/runtime/pi` 仍在保留。

本记录与 [Issue #25795](https://github.com/CherryHQ/cherry-studio/issues/25795) 对齐，并补充[运行时契约](./2026-10-17-agent-runtime-contract.md)与[历史操作边界](./2026-11-08-agent-history-operation-boundaries.md)。

## Proposal

### 1. 通过分支上下文解析运行时归属，不新增第三份类型列

不在 `agent_session` 表新增 `runtime_type` 列。现有的 `agent_session_context -> agent_runtime_backend.locator.kind` 已经记录了已有原生分支的执行归属。统一通过单一规则解析会话有效运行时：

- 若所选分支存在已挂载的存活上下文（`pi-durable`、`claude-code` 或 `local`），按该后端的 `kind` 路由。
- 若分支无挂载上下文（或仅残留已退场的 `pi` 后端），回退到所属 Agent 的 `type`。

在发送（`AgentChatContextProvider`）、运行时连接/命令/目标/斜杠命令（`AgentSessionRuntimeService`）、fork 与编辑重发（`AgentSessionForkOperations`）、技能命令展开（`skillCommands`）以及诊断日志读取（`doctorIncident`）中统一采用该规则。同时在 `AgentSessionService` 的读模型中派生可选字段 `AgentSessionEntity.runtimeType`（不新增数据库列），使渲染层的运行时判断（Claude Code 二进制门控、模型过滤、默认斜杠命令）优先遵循分支运行时而非 `agent.type`。乐观并发校验仍独立比对 Agent 记录自身的 `type`，不与执行路由混用。

用户将 Session 改绑到不同运行时的 Agent 后，下一轮必须用目标 Agent 的运行时执行。保留 Session ID 和消息树，目标运行时新建原生上下文，并通过 `referenceHistory` 读取当前分支上适用的历史消息。既有原生线程 ID 和 checkpoint 仍归各自的原后端。改绑时保持 Agent 与执行绑定一致，避免并发发送在切换后进入旧连接。

本提案覆盖 Claude Code 与 Pi Durable 之间的改绑。涉及 Local CLI Agent 时，仍沿用有消息的 Session 禁止改绑的限制。

每次切换运行时时，会话中已有的轮次转为参考历史，仍可查看，也可供后续轮次参考。切换后由目标运行时产生的合格轮次支持原生分叉和编辑重发。切回曾使用的运行时也会创建新的原生上下文，沿用同一条历史规则。

改绑时在数据库中解除旧执行绑定对存储的占用。符合条件的存储由定期孤儿清理任务回收。仍被其他绑定或活跃连接引用的 Claude Code 记录会保留。只要还有上下文需要原生存储、运行时仍持有存储或有任务待恢复，Pi Durable 数据库就会保留。

### 2. 将旧版 `pi`（及退场 `dsh`）迁移至 `pi-durable`

升级 `RetiredAgentRuntimeSeeder`（版本 `2`），在常规读取前通过单次同步 `BEGIN IMMEDIATE` 事务完成迁移：

- 将 `type = 'dsh'` 与 `type = 'pi'` 的 Agent（包含软删除行）统一升级为 `pi-durable`，保留 ID、模型、指令、配置、工具设置与 `updatedAt`。绝不修改 `local` 或 `claude-code` Agent。
- 对属于 `{ version: 1, kind: 'pi' }` 后端的根上下文解除分支锚点（`anchor_message_id = null`），保留上下文与后端记录且不改写 `backend.locator.kind`，确保历史消息的 `input_context_id` 外键与原生线程 ID 完整保留。
- 清理已过时的 `agent-runtime-migration:*` 标记以及仅限旧版 Pi 使用的 `conversation-import:session:*` 中的 `$.initialization` 字段。

迁移后的旧 `pi` 会话再次发送消息时，`prepareDurableBranch` 会分配全新的 `pi-durable` 后端与上下文，并写入 `checkpointMapping: { referenceHistory: true }`。若从旧备份恢复的数据仍带有已挂载的退场 `pi` 分支上下文，`prepareDurableBranch` 会自动解除其锚点并新建 Durable 上下文而非报错。新上下文首轮发送时，由 `readSessionHistory` 一次性注入产品侧历史前缀。旧 `pi` checkpoint 不会被伪造为 Durable checkpoint，因此旧消息上保持禁止原生 fork/edit，新产生的 Durable 轮次正常支持完整原生历史操作。

在 `AgentRuntimeLocator` 与 `AgentSessionContextService` 的 locator 校验中保留 `{ version: 1, kind: 'pi' }`，保证历史后端记录仍可安全读取。

### 3. 移除 `packages/agent-runtime-pi`、`src/main/ai/runtime/pi` 与死 UI

- 将 `pi-durable` 复用的共享 Pi 辅助模块（`PiChildTasks`、`PiMessageMetadata`、`PiTurnUsage`、`gatewayModelBinding`、`legacyToolPolicy`、`piBehaviorHost`、`piConnectionSignature`、`piCommandCatalog`、`piMcpExtension`、`piPrompt`、`piSdk`、`piShell`、`piShellTimeout`、`piApprovalFacts`、`piSubagentModelMatch`、`piToolCallForm`、`replayHistory`、`childTaskStatus`）迁入 `src/main/ai/runtime/piDurable/`，保留对 `legacy-dsh:` 禁用 MCP 工具的失败关闭校验。
- 将 `piBuiltinCommands` 与 `piCommandCatalog` 迁入 `@cherrystudio/agent-runtime-pi-durable`（导出 `./commands`）。
- 删除 `packages/agent-runtime-pi`、旧版非 Durable 的 `pi` driver/connection/fork/import/migration 模块、移除 `AGENT_TYPES` 中的 `'pi'`，并删除已无生产引用方的 `AgentRuntimeOption.tsx`。
- 保留 `claude-code`（供 `cherry-doctor` 及现有 Claude Code / Claude 订阅链路使用）与 `local` CLI 运行时。

## Alternatives considered

- 在 `agent_session` 新增 `runtime_type` 列：否决，因为与 `agent_runtime_backend.locator.kind` 语义重复，会引入 Agent/Session/Backend 三份同步负担，并增加不必要的表结构迁移。
- 直接修改 `agent_runtime_backend.locator.kind` 从 `pi` 改为 `pi-durable`：否决，Pi JSONL 存储及 checkpoint 格式与 Durable SQLite 存储不兼容。
- 自建跨运行时 handoff 协议（`agent_session_message.handoff`）：延后且不在本次范围内；现有 `sessionHistory`（`referenceHistory`）已满足在新 Durable 上下文中延续产品历史的需求。
- 长期保留 `packages/agent-runtime-pi`：否决，用户明确要求只维护单一 Pi 引擎（`pi-durable`）。

## Acceptance criteria

- AC1 — 发送、预热连接、斜杠命令、目标状态、技能命令、诊断读取以及 fork/edit 在存在存活分支上下文时均以 `context -> backend.locator.kind` 解析执行 driver，无存活上下文时回退到 `agent.type`。（verification: implementer，聚焦的 Main 单元/集成测试）
- AC2 — 在有数据的 SQLite 库上运行 `RetiredAgentRuntimeSeeder` v2 会将 `pi` 与 `dsh` Agent（含软删除行）升级为 `pi-durable`，保持 `claude-code` 与 `local` 不变，解除 `pi` 分支锚点且不删除历史上下文/后端行或不改写 `locator.kind`，并幂等清理过时的迁移/导入初始化状态。（verification: implementer，真实 SQLite seeder 与迁移测试）
- AC3 — 迁移后的 `pi` 会话保持可读，旧 `pi` checkpoint 不会冒充 Durable checkpoint，并在新 `pi-durable` 上下文中通过 `referenceHistory` 注入历史前缀继续对话（包含备份恢复后遇到仍挂载的退场 `pi` 上下文的场景）。（verification: implementer，真实 SQLite `durableContext` 与 `sessionHistory` 测试）
- AC4 — `packages/agent-runtime-pi`、`src/main/ai/runtime/pi`、`AGENT_TYPES` 中的 `'pi'` 以及未使用的 `AgentRuntimeOption.tsx` 均已移除；`pi-durable`、`claude-code`、`local` 驱动、提示词预览、会话导入以及校验/lint/typecheck 工具链全部通过。（verification: implementer，针对性 Vitest、`typecheck`、局部 lint 与文档检查）
- AC5 — Session 在 Claude Code 与 Pi Durable 之间改绑后，保留原会话及消息。下一轮由目标运行时执行，并读入所选分支的历史。即使旧运行时的连接已打开，切换后它也不会接收新轮次。（verification: implementer，SQLite 集成测试及 Electron）
- AC6 — 切换运行时后，旧轮次仍可查看，原生分叉和编辑重发会被拒绝。新产生的合格轮次支持这两项操作，切回曾使用的运行时也遵循同一规则。（verification: implementer，SQLite 集成测试）
- AC7 — 改绑后旧原生文件仍在磁盘上。定期孤儿清理任务可回收已经无人引用的 Claude Code 记录和 Pi Durable 数据库，并保留消息历史、活跃连接以及其他 Session 或 fork 仍需使用的存储。（verification: implementer，SQLite 与临时文件系统集成测试）

## Risks

- 迁移后的 `pi` 会话通过产品层 `referenceHistory` 延续对话而非恢复原生 Pi JSONL，因此迁移前的旧 `pi` 轮次不支持原生 fork/edit（新产生的 Durable 轮次支持完整原生操作）。
- 从旧备份恢复的数据库在 seeder 运行前仍可能包含 `agent.type = 'pi'` 或已挂载的 `pi` 上下文；`AgentService` 与 `prepareDurableBranch` 中的防御性处理可避免因此崩溃。
- 删除 workspace package 需要同步更新根 `package.json`、`vitest.config.ts`、`eslint.config.mjs`、`.oxlintrc.json` 与 `scripts/validation/plan.mjs`。
