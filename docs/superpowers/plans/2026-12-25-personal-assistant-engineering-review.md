# PA 工程原则复核与 AgentComposer 调研

2026-12-25 · 评审对象为 [#29973](https://github.com/CherryHQ/cherry-studio/pull/29973) 的 `7ef5c51915`、本地文件交接改造及本轮 M3。普通会话对照 [main `4cfa771d10`](https://github.com/CherryHQ/cherry-studio/tree/4cfa771d104d768acaf977865f088fe25b344268)。产品约定见[核心工程原则](2026-12-16-personal-assistant-technical-design.md#pa-engineering-principles)。

M3 和计划卡已实施。第 2 节记录复现步骤与修复，其余建议仍供评审。主要覆盖用户输入、委派、恢复、材料交接、定时执行、回执与界面展示的调用链。未逐行检查全部历史差异，未更改 Composer。

## 1. 先分清三种工程职责

| 贯穿路径 | 约束能力 | 提供能力 | 保障执行 | 交给 Agent |
| --- | --- | --- | --- | --- |
| M1 用户交办 | 验明输入来源、角色和操作权限 | 共享模型设置、文件、历史查询、公开答复 | 固定会话、排队与抢占时机、声明去重 | 理解需求、直接回答或派工 |
| M2 递归委派 | 核对工作归属、父交付、文件授权、当前修订 | 发现目标、单项及批量派工、向上汇报 | 已受理项幂等、回执定位、异常恢复 | 分工、项目是否介入、求助与部分成果 |
| M3 定时工作 | 只读初始化、有效目标、静默和外发边界 | 受限材料读取、现有工具与会话历史 | 时点防重、执行结算、重试投递 | 是否首次检查、如何比较、是否通知 |
| M4A 对话与详情 | 普通与受管会话的访问范围、审批回原调用 | 复用消息、工作预览、输入控件 | 真实状态、跨窗口一致性、草稿隔离 | 解释进度与结果，决定下一步 |

**判断标准。** 如果把执行方法从文件读取换成 Git 或脚本后，相同权限、相同输出和相同用户约束下的交付被拒绝，优先检查工程是否限定了业务方法。如果换了接收者、扩大了权限、过期重放或重复投递后还被放行，优先检查执行边界。

## 2. 三项回归与修复

在仓库现有服务测试中，临时增加断言并使用生产迁移的 SQLite 测试库。下列复现步骤描述修复前的行为。测试模拟了回合提交和模型输出，不能据此推断真实模型选择这些分支的频率。

### 2.1 工作关联被当成交付

1. 派出 A，工作处于 `accepted`，没有回执。工作详情的 `delivered` 为 false。
2. 用户询问进度。总管发送一条绑定 A 的 `answer`，内容是“A 仍在排队”。
3. 工作仍处于 `accepted`，也没有回执，详情的 `delivered` 却变成 true。

[工作详情](../../../src/main/data/services/assistantWorkProcess.ts)与[工作卡](../../../src/main/data/services/AssistantPublicationService.ts)现在共用交付判据。关联答复仍可发送。工作需要有可核验的回执，以及对该回执的正式回复、已提交的结果覆盖关系或该工作已登记成果的实际发布。追问时发送对应成果也算交付。总管在原请求中附上自己的文件，不能据此认定 Worker 成果已发出。正文不参与判断。

### 2.2 明确求助仍触发自动复核

无子项的项目总管发出 `reply(final: false, needs_attention: true)` 并让出执行权。求助仍在上级队列时，[恢复检查](../../../src/main/ai/agentSession/coordinatorAssignmentRecovery.ts)已给项目追加一条复核输入。让模拟执行者在复核时返回 `partial`，原求助随后被[终报清理逻辑](../../../src/main/ai/agentSession/coordinatorReply.ts#L321)消费。

恢复检查现在核实当前委派的求助回执。回执排队或处理中时暂缓自动复核，消费或失败后沿用原复核规则。无须唤醒上级的普通进度不会阻塞复核。等待期间不新增计时器，也不推断用户是否已回答。

### 2.3 可提前识别的错误导致半批生效

旧版在声明两项清单后仍允许提交 `item = 1, 3`，第一项落库后才拒绝第三项。移除预设清单后，两个[派工工具](../../../src/main/ai/mcp/servers/coordinatorTools.ts)在预览和执行时都会先拒绝废弃的 `group` 字段、无效参数和重复编号。有效编号可以不连续。目标过期、撤权等运行中失败仍逐项返回，保留已成功的项。

## 3. 保留和重新评估的边界

| 机制 | 结论与依据 |
| --- | --- |
| 事件与调度 | 保留[提交后通知](../../../src/main/ai/agentSession/coordinatorEvents.ts)和[就绪选择](../../../src/main/ai/agentSession/coordinatorScheduler.ts)。当前用户输入优先，后台按就绪时点和等待额度排序。该算法本身不保证持续用户流量下后台绝不饥饿。 |
| 权限与材料 | 保留[原调用审批](../../../src/main/ai/toolApproval/piCoordinatorApproval.ts)和[逐跳复验](../../../src/main/ai/messages/coordinatorAttachments.ts)。单文件授权不代表整个目录开放。文件名和句柄都不独立授予权限。 |
| 自动补救 | 区分[直接输入漏答的受限纠正](../../../src/main/ai/runtime/piDurable/durableCoordinatorTools.ts#L290)和项目责任恢复。已经派出工作、已有可见回应、正在等待有效求助应有不同处理。 |
| 联合交付 | 按[最新决策](2026-12-16-personal-assistant-technical-design.md#pa-result-coverage)移除整组交付门槛。总管决定如何汇报。按原请求、实际回执、已选文件和明确纳入的结果去重。重启后核对已受理项号，未发起的独立调用依赖仍可用的需求上下文。 |
| 查询与重用 | [仅按工作 ID 答复](../../../src/main/ai/agentSession/coordinatorPublication.ts#L30)也会进入[完整发现逻辑](../../../src/main/ai/agentSession/coordinatorDispatch.ts#L666)。可按需读取单项，但必须复用原授权判定。未做性能测量。 |
| 错误反馈 | 单项和批量遇到不可用材料时，[预览](../../../src/main/ai/mcp/servers/coordinatorTools.ts#L279)与[执行失败映射](../../../src/main/ai/mcp/servers/coordinatorTools.ts#L85)提示不同。建议统一给出可纠正的选择提示，保留来源细节的访问限制。此项为静态发现。 |

## 4. M3 的实施结果

[原开发计划](2026-12-17-personal-assistant-m3.md)把 AC15 的只读初始化和业务比较证明一起设计。[后续方案](https://github.com/CherryHQ/cherry-studio/commit/5ad1a5da51)已把比较交给执行者，但[当时的实现](https://github.com/CherryHQ/cherry-studio/commit/de477d1eb1)只让普通任务绕开证明。新建计划选中 `observeOnCreate` 后仍会进入旧流程。这是行为目标写清楚、技术机制保留过多造成的偏差。

本轮移除记录观察、查询上一次观察的工具和逐文件已读清单。执行者可以从会话历史、Git、脚本或其他获准来源形成判断。工程只确认本轮请求是否真实、是否有权发出、是否已投递。保留首次只读执行、授权材料读取、复核与去重。首次只读仍要求绑定有效材料，普通计划无需绑定。历史数据库字段保持原样，运行时不再依赖它们。

[桌面用例](../../../tests/e2e/smoke/personalAssistantSchedules.test.ts)通过明确的模拟执行者从真实 Pi 会话历史选择先前的有效结果。文件从 A 变成 A、B，中间读取失败，再变成 A、B、C，未变化时不通知，仅 B、C 各通知一次。另有[服务层反例](../../../src/main/ai/agents/__tests__/paScheduleDelivery.test.ts)验证没有历史观察或指定读取工具时，来自当前授权回合的有效通知依然可以交付。模拟执行者的比较算法只存在于测试。

## 5. AgentComposer 是否能直接复用

### 为什么出现两条路径

- [首版入口 f388743314](https://github.com/CherryHQ/cherry-studio/commit/f388743314)已经使用 `ComposerSurface`、输入槽、附件标记和工具 Provider。首版 PA 的 `onSubmit` 接收受管文件标识和正文。同期普通 Composer 已有可传入的会话、模型和发送回调，但内部已自行构造文件、写 Agent 配置、处理命令和排队。
- [25b3dde9bf](https://github.com/CherryHQ/cherry-studio/commit/25b3dde9bf)复用会话布局与滚动。[cbbf34ef6c](https://github.com/CherryHQ/cherry-studio/commit/cbbf34ef6c)继续共用消息框架、输入工具、语音和历史。随后[设计记录 eb2c3c82cd](https://github.com/CherryHQ/cherry-studio/commit/eb2c3c82cd)明确保留 PA 的模型偏好、工作续改和提交接口。
- 这些提交能证明当时选择了在哪一层复用。没有找到当时做过整组件替换实验并证明不可行的证据。今天看来，保留独立提交路径有依据，重复维护整套控件的收益很低。

### 哪些环节能直接接上

[Work 的 AgentComposerSlot](../../../src/renderer/pages/agents/AgentComposerSlot.tsx#L174)把实际会话、模型和发送回调传给 [AgentComposer](../../../src/renderer/components/composer/variants/AgentComposer.tsx#L247)。[划词窗口](../../../src/renderer/windows/selection/agent/components/SelectionAgentConversation.tsx#L192)已通过同一入口复用，忙时选择直接插话。它仍然使用普通会话的运行时和提交契约。PA 的关键差异发生在发送回调之前。

| 路径 | 普通会话 | PA 当前行为及复用判断 |
| --- | --- | --- |
| 控件和草稿 | [根组件](../../../src/renderer/components/composer/variants/AgentComposer.tsx#L320)可传入会话和模型，支持草稿和工作区变更 | 共用编辑器、快速面板、工具栏和模型选择。保留 PA 的项目与工作修订范围及单独草稿恢复规则。 |
| 附件和 `@` | [构建发送内容](../../../src/renderer/components/composer/variants/AgentComposer.tsx#L1790)时已把工作目录文件转成路径，其他文件可能已写成副本 | [PA 发送](../../../src/renderer/pages/personalAssistant/PersonalAssistantComposer.tsx#L419)要求有来源的上传 ID 或有效工作区选件。文件搜索可以共用，材料准备必须在生成文件部分之前分流。 |
| 模型推理强度 | [普通入口](../../../src/renderer/components/composer/variants/AgentComposer.tsx#L1585)直接更新 Agent 配置 | [通用 Agent 更新](../../../src/main/data/services/AgentService.ts#L962)排除总管。复用模型控件和模型能力解析，偏好归到现有 PA 共享配置，提交时固定本次选择。工作会话的模型设置保持独立。 |
| `/` 命令 | [普通入口](../../../src/renderer/components/composer/variants/AgentComposer.tsx#L2144)在发消息前单独运行命令 | 快捷短语面板已经存在。[命令与上下文刷新](../../../src/main/ipc/handlers/ai.ts#L835)要求普通会话。命令需要按受管会话可执行范围列出，不能只把菜单项目显示出来。 |
| 忙时行为 | [原生和前端队列](../../../src/renderer/components/composer/variants/AgentComposer.tsx#L1939)结合 `steerWhileBusy` 决定发送时机 | PA 的发送与下一轮均走[同一个提交入口](../../../src/renderer/pages/personalAssistant/CoordinatorConversation.tsx#L164)，带上工作引用与修订。保留一个队列所有者，避免重复入队。 |

**实际输入契约。** 用合成数据直接调用 [PA 提交 Schema](../../../src/shared/ipc/schemas/ai.ts#L240)。正文、`followUp`、上传 ID、项目选件 ID 通过结构校验。直接加 `reasoningEffort`、`serviceTier`、`fastMode`、普通会话路由或原始文件部件会被拒绝。斜杠文本能作为普通文字通过，并不代表命令已经执行。此验证只测结构，主进程仍会核验实际权限。[CoordinatorService](../../../src/main/ai/agentSession/CoordinatorService.ts#L142)已能接收并转交推理参数，说明至少这部分无需新增表。

### 建议的改造顺序（尚未实施）

1. 先用推理强度验证共用策略。复用 [AgentModelControl](../../../src/renderer/components/composer/variants/agent/AgentConversationControls.tsx#L243) 与已有推理设置控件，让普通会话写 Agent，PA 读写总管共享选择。验证模型切换、排队、重启和双总管一致性。
2. 以用户按发送时的原始草稿为边界。共用输入外观、操作、快捷键、模型控制和实际可用的资源。两种入口分别准备材料、解析提交目标并入队。沿用现有 Provider、槽位和控件组合方式，避免先建立通用插件系统。
3. 在同一套命令发现和执行校验下逐项开放可用命令。优先验证无副作用的查询，再评估 `/compact`、`/clear` 对固定会话和未结责任的影响。缺少执行路径的命令保持隐藏。

验收以实际行为为准。普通会话、划词窗口、全局 PA 和项目 PA 分别覆盖输入法、焦点、忙时追问、排队、撤权、附件和回执。不把删除 `PersonalAssistantComposer.tsx` 或减少某个文件的行数当作完成条件。
