# Agent Note: 定时任务页面

Status: implemented

[English](2026-10-31-scheduled-tasks-page.md) | 中文

部分被[定时任务后台运行](../../implemented/feature/2026-12-05-scheduled-task-background-runs.md)取代：所有任务对话都与普通智能体对话一起列出，心跳排除规则随心跳一同终止，该页面改为不嵌入对话的管理页。

## Problem

规划基线中，定时任务可从设置页访问，但缺少一个从全局侧边栏进入、可选择任务并继续关联对话的独立页面。
目标流程应与“对话”和“智能体”一致：左侧列任务，右侧显示现有对话。
右侧必须保留对话和输入框，不改成任务详情或执行日志页面。

当前实现已有共享创建表单、任务命令、派生任务状态，以及执行与会话的关联。
本 Spec 约束页面集成、正确的分组分页，以及可靠的关联会话选择。
实现分支现已包含该页面。完整产品验收确认前，Spec 保持 proposed；本地 UI 和定向检查不代表所有验收项均已完成。

## Decision

### 范围与文案

- 全局侧边栏增加“定时任务”入口，独立页面沿用“对话”和“智能体”的布局。
- 页面左栏顶部显示“添加定时任务”；点击后在当前窗口居中打开“建立定时任务”弹窗。
- 按钮下方提供“活跃”“已暂停”和“已完成”三组。已错过任务归入已暂停，并在任务行内显示原因。选择任务后，在当前页显示其关联对话。
- 复用共享表单及 [PR #21849](https://github.com/CherryHQ/cherry-studio/pull/21849) 中的创建集成方式。
- 保留对话输入框、运行时事件、工具输出、审批和忙碌状态保护。

中文文案固定为 `定时任务`、`添加定时任务`、`建立定时任务`、`活跃`、`已暂停` 和 `已完成`；已错过任务行显示 `已错过执行时间`。
所有用户可见文案使用 i18next。新控件使用 `@cherrystudio/ui`，遵循 [DESIGN.md](../../../../DESIGN.md)。
本期不增加任务详情页、独立日志面板、批量操作、数据库表、依赖或调度器。
任务执行、重试、恢复和并发规则继续由现有运行时负责。

### 布局

```text
+-----------------+--------------------------+------------------------------------+
| Global sidebar  | Page sidebar             | Conversation                       |
|                 |                          |                                    |
| Chat            | + Add scheduled task     | Task title / associated session    |
| Agents          |                          | Current or historical run selector |
| Scheduled tasks | Active (total)           |                                    |
| ...             |   Task A [selected]      | Existing Agent message list        |
|                 |   Task B                 | Tool output, approvals, run state  |
|                 |   Group pagination       |                                    |
|                 |                          |                                    |
|                 | Paused (total)           |                                    |
|                 |   Task C                 |                                    |
|                 |   Group pagination       | Existing conversation composer     |
|                 |                          |                                    |
|                 | Completed (total)        |                                    |
|                 |   Group pagination       |                                    |
+-----------------+--------------------------+------------------------------------+
```

图中的三列包括现有全局侧边栏。页面内部只有任务左栏和对话区域。
宽度、拖动调整、折叠和小窗口行为复用 `ChatAppShell`、`PageSidebar` 与现有对话布局。
任务行显示名称、所属智能体和简短计划摘要，选中态沿用现有列表样式。
执行结果只作辅助信息；分组将现有派生计划状态映射到三个可见分类，不以最近一次运行是否成功分类。

沿用智能体侧栏的共享背景、间距和列表样式。任务正文与操作按钮共用悬停和选中背景。小字按内容使用可用宽度，保持单行，仅在空间不足时截断；悬停可查看完整值。
各组分别提供折叠控件，不改变选中的对话。本页任务顶栏替代智能体、模型和工作目录控件，消息发送者信息和输入框保持原样。
全局入口选中时使用填充日历和反色时钟细节，不直接对原有重叠线框整体填充。

### 入口与选择

1. 从全局入口进入建议路由 `/app/scheduled-tasks`，保持该入口高亮。
2. 独立加载活跃、已暂停和已完成任务，普通暂停与已错过任务共用一个已暂停查询结果。没有有效选中项时，右侧提示选择任务。
3. 用 `taskId` 表达所选任务；先读取任务，再解析其关联对话。
4. 用 `runId` 表达明确选择的历史执行；打开会话前，校验该执行与任务的关联。
5. 选择任务只替换右侧内容，保留任务路由、左栏及各组分页位置。

不调用会把任务选择送回 `/app/agents` 的 `openConversation` 或其他导航助手。
任意 URL 中的 `sessionId` 都不能证明会话属于该任务。
切换时清除上一任务的展示数据。迟到响应既不能覆盖新选择，也不能短暂显示旧消息。

### 创建

1. 点击“添加定时任务”时，按需加载共享 `TaskFormDialog`，在当前窗口居中打开。
2. 使用要求的“建立定时任务”标题，保留共享字段、校验、计划转换和会话复用行为。
3. 通过 `useCreateTask` 提交，防止重复提交，复用现有错误提示。
4. 失败时保留表单和输入值。成功后关闭表单、刷新各组，并选中返回的新任务。
5. 创建后不额外调用立即执行命令。任务继续按现有计划规则运行。

新任务尚未执行时，右侧显示 `等待首次执行`。
共享弹窗的中文创建标题为 `建立定时任务`；沿用共享表单及其 i18n 值，不复制表单。
独立入口按钮使用 `添加定时任务`。
焦点进入表单并保持在弹窗内。非提交期间可用 Esc 或取消关闭，关闭后焦点返回触发按钮。
提交期间保留共享表单的 `saving` 保护，不允许关闭。
没有可用智能体时，说明要求并提供现有智能体入口，不创建无归属任务。

### 暂停、恢复与分组变化

活跃任务提供暂停，普通暂停任务提供恢复，均通过 `useSetTaskEnabled` 完成，不另设写入 `enabled` 的路径。已完成和已错过任务不提供暂停或恢复控件，已错过任务归入已暂停后仍遵守此限制。
使用三点菜单，按顺序展示当前状态适用的继续或暂停、立即执行、编辑和红色删除。已完成任务保留历史选择、继续对话和删除，不提供立即执行或编辑；已错过任务还保留立即执行和编辑，沿用现有命令语义。只有主动选择立即执行才启动手动运行。复用 `useRunTask`、共享编辑表单及 `useUpdateTask`，删除通过确认弹窗调用 `useDeleteTask`。删除失败时保留弹窗供重试。删除成功后，仅在被删除任务为选中项时清除路由选择。
暂停影响后续调度，不终止已开始的执行，沿用 `JobManager.pauseJobScheduleById` 的语义。
操作处理中禁止重复命令。成功后刷新各组及总数；失败时保留原状态并显示错误。
任务跨组移动时保持选中及当前对话，不因分类变化而重建输入框。
任务移出后若当前页越界，退回该组最后一个有效页。

### 状态与分页契约

| 派生状态 | 去向 | 含义与约束 |
| --- | --- | --- |
| `active` | 活跃 | 采用现有派生状态，不等于此刻正在执行 |
| `paused` | 已暂停 | 普通暂停任务保留恢复操作 |
| `completed` | 已完成 | 一次性计划已触发，不代表执行结果成功 |
| `missed` | 已暂停 | 显示“已错过执行时间”，保留错过原因，不提供恢复操作 |

`AgentTaskService.ts` 中的 `deriveStatus` 优先判断 `missed`，再判断已触发的一次性 `completed`，最后判断 `paused / active`。
不能只按 `enabled` 分类，也不能把计划的 `completed` 状态当作执行结果成功。
继续按现有列表规则排除心跳任务和归档智能体。

各组独立分页，每页最多 50 条，按 `createdAt` 倒序排列。
各组总数涵盖该可见分类的全部任务，不只是当前页。加载、错误和分页位置各自独立。
为 `/agent-tasks` 保留可选 `status` 查询参数，允许传入单个现有状态或非空状态列表。单状态和省略参数时保持现有行为。
已暂停请求 `status: ['paused', 'missed']`；主进程按现有派生规则取并集，再统一排序、计算合计 `total` 并截取当页。
不得拼接各自分页的暂停与错过结果、只过滤当前 50 条、把全部任务传给渲染进程，或拼接逐智能体查询。

已完成和已错过任务的查询与管理能力在独立模块中可用后，再移除设置入口及其重复页面。四种派生状态均可通过三个可见分类发现；普通暂停与已错过任务共用已暂停的总数和分页位置。
保留任务记录和共享接口。已完成和已错过任务复用相同的关联对话及历史执行选择流程；缺少对话时显示现有不可用或空态反馈，不隐藏任务。旧任务链接和已打开的对话继续有效。
已选任务进入结束状态时更新列表，但不强制关闭已经打开的对话。

### 解析关联对话

现有普通定时任务创建 `conversation` 会话；心跳使用 `background` 会话。
每次执行通常创建新会话，启用 `reuseSession` 时则使用绑定会话。
任务提供 `reuseSessionId`，执行记录提供 `TaskRunLogEntity.sessionId`，执行过程写入 `job.metadata.sessionId`。

一对多归属只存于 `agent_session.taskId`，外键指向 `job_schedule.id`。`isTaskReuseTarget` 从所属会话中选择每个任务至多一个复用目标，由部分唯一索引保证；CHECK 拒绝没有所属任务的复用目标。清除复用标记保留任务归属，仍不进入普通话题列表。删除 Agent 任务时，通过 `AgentTaskService` 在同一事务中先清除复用标记，再删除计划。通用的 `JobScheduleService` 不依赖会话业务。恢复对话时清除这两个字段。不采用两个任务外键，因为它们重复存储归属标识且可能不一致；一对多归属也不需要单独的关联表。

尚未发布的迁移 `0035_agent_session_task_ownership` 将旧的唯一绑定转换为归属和复用标记，并从保留的 job metadata/output 回填其他会话的归属。重建表必须保留消息、子会话和时间戳。历史执行的日志和绑定都已不存在时，此迁移无法识别其归属。

按以下顺序解析右侧内容：

1. 明确选择的历史执行优先：先校验它属于当前任务，再读取对应会话。
2. 未明确选择历史执行且启用了会话复用时，优先使用有效的 `reuseSessionId`。
3. 其他情况查找最近一次具有有效 `sessionId` 的执行。
4. 没有可用对话时显示对应空态。查看页面绝不创建会话或启动任务。

绝不能仅凭 `agentId` 打开该智能体的最近会话；它可能属于无关工作。
使用现有会话读取接口和类型检查，不绕过已删除、无权访问或 `background` 会话的边界。
明确选择的执行没有记录关联对话或其会话已删除时，保留该选择，显示该次执行记录的时间、状态及已保存的结果或错误文本，不替换为其他对话，也不要求重试。

`useTaskConversation` 与现有会话解析器通过日志 DataApi 分页，每页最多 50 条记录。删除设置页专用的 `useTaskLogs` 包装，保留接口。
已确认的查找预算为自动最多两页，共 100 条；之后通过显式操作查找更早对话。
每次主动继续最多加载 50 条。历史执行选择器也按需加载分页。
只有读到记录末尾，才能确认没有关联对话；达到自动查找预算不能得出这个结论。

最新执行仍在排队且没有 `sessionId` 时，显示其真实状态。
如果下方展示较早的对话，标明该次执行时间，不能把它说成最新执行的输出。
新执行不能替换用户正在阅读或输入的对话；提供主动切换到新对话的操作。
执行选择器放在对话标题区，只用于选择关联对话，不扩展为任务详情或日志面板。

### 继续对话

消息流、工具输出、审批和忙碌状态保护复用 `AgentChat`。
发送消息属于普通对话交互，不修改任务提示词或计划，也不等于立即执行命令。
切换或卸载页面只解绑视图订阅，不停止主进程调度或正在执行的任务。
同一会话同时出现在智能体页、定时任务页和其他窗口时，保留现有流所有权与去重规则。

### 空态、错误与可访问性

| 情况 | 反馈 |
| --- | --- |
| 所有分组都为空 | 保留添加按钮，说明任务创建后可在执行时产生对话 |
| 某组为空 | 保留组标题及零总数，显示该组的空态 |
| 活跃或普通暂停任务从未执行 | 显示“等待首次执行”，不挂载旧对话的输入框 |
| 已错过任务没有关联对话 | 显示现有无可用对话反馈，并在任务行保留错过时间原因 |
| 正在查找更早记录 | 区分加载中、还有更多记录和历史已查尽 |
| 最新执行排队或失败且没有会话 | 展示真实执行状态，不伪造消息 |
| 任务或智能体不可用，或传输、权限、任务归属校验失败 | 说明错误，仍可选择其他任务 |
| 某组加载失败 | 在该组提供重试，其他分组和可用对话继续工作 |
| 会话解析失败 | 右侧提供重试，不回退至其他任务或智能体的最近会话 |

任务选择、暂停、恢复、分页和历史选择都必须支持键盘操作。
可访问名称与可见操作一致；加载和空态不只依赖颜色。验证浅色、深色和小窗口布局。

### 职责与实现边界

| 现有职责入口或建议位置 | 改动 |
| --- | --- |
| `src/renderer/utils/sidebar.ts`、`src/renderer/components/app/sidebarIcons.tsx` | 注册建议 app ID `scheduled_tasks`、标题、图标和路由前缀 |
| `src/renderer/utils/routeTitle.ts`、`src/renderer/components/layout/tabIcons.ts` | 注册路由的标签页标题和图标 |
| `src/shared/data/preference/preferenceTypes.ts`、`scripts/data-classify/data/target-key-definitions.json` | 通过现有生成流程扩展 app ID 和 `ui.sidebar_shortcut` 默认值 |
| `src/main/data/db/seeding/seeders/scheduledTasksShortcutSeeder.ts` | 通过现有带版本记录的 seeding 机制一次性补齐入口 |
| `src/renderer/routes/app/agents.tsx`、建议新增 `src/renderer/routes/app/scheduled-tasks.tsx` | 使用独立的选择与导航适配，组合相同的智能体对话页面 |
| `src/renderer/pages/agents/ScheduledTasksPage.tsx`、`src/renderer/pages/agents/AgentChat.tsx`、`src/renderer/pages/agents/components/ScheduledTaskSidebar.tsx` | 组合任务页内选择、共享对话渲染和任务侧栏 |
| `src/renderer/hooks/agent/useTasks.ts` | 增加按状态分页和日志分页，保留命令及失效刷新 |
| `src/shared/data/api/schemas/agents.ts`、`src/main/data/api/handlers/agents.ts`、`src/main/data/services/AgentTaskService.ts` | 定义、校验并传递可选状态筛选，在分页前执行 |

`AgentPage` 当前直接读取 `/app/agents` 的 route API，仅替换左栏还不够。
让两个路由复用其对话组合层，`AgentChat` 与运行时组件仍留在 agents 内。
不从兄弟页面 `pages/scheduledTasks` 导入 `pages/agents/AgentChat`，也不为此功能搬迁整个对话模块。
`useConversationNavigationOwner` 通过 `findConversationTab` 识别普通智能体标签页，以及具有已校验内存任务与会话绑定的任务标签页。
只有该有效绑定可证明任务标签页的会话归属，绝不接受任意 URL `sessionId`；验证必须覆盖两个视图及多个窗口。

新安装通过 `core.app` 快捷方式提供方，把默认入口放在对话和智能体附近。
升级时只向 `ui.sidebar_shortcut` 补入一次，保留固定项及其相对顺序。
使用现有 Preference 和 seeding 版本记录，不替换整份配置，也不在每次启动时补回用户已移除的入口。
`ui.sidebar.favorites` 是旧迁移来源，不是当前快捷方式偏好。仅修改旧默认值不能完成入口接入。
[侧边栏默认只固定核心入口](../../implemented/feature/2026-12-22-sidebar-default-core-entries.md) 随后移除了新安装的默认固定和升级填充器；该入口仍可从启动台打开。
`preferenceSchemas.ts` 是生成文件，修改其源定义并运行现有生成器。

### 共享表单与入口兼容

当前 main 分支的 `src/renderer/` 下已经有 `components/ScheduledTask/TaskFormDialog.tsx`、`scheduleForm.ts` 和 `TaskRunSummaryLine.tsx`。
独立页面使用现有共享表单。移除重复设置页，不抽取另一份表单，也不替换其计划校验。
创建模式接收 `open`、`agents`、`onOpenChange`，以及返回布尔值的异步 `onCreate`；将 `useCreateTask` 适配到该契约。
以 [PR #21849](https://github.com/CherryHQ/cherry-studio/pull/21849) 作为原地打开表单的参考，不依赖其整个 PR 栈。
保留现有智能体入口和共享任务接口。先将已完成和已错过任务的查询、执行历史选择及适用的任务操作迁入独立模块，再移除设置菜单入口及旧页面。
旧设置列表和详情地址跳转到 `/app/scheduled-tasks`，保留任务 ID，并替换浏览历史。任务工具卡片直接指向独立页面。

### 数据流与性能预算

读取继续走 DataApi：`/agent-tasks`、`/agent-tasks/:taskId` 和 `/agents/:agentId/tasks/:taskId/logs`。
创建、暂停、恢复、手动执行、编辑和删除继续走现有 IpcApi `ai.agent.task.*` 命令。
复用命令成功后的失效刷新及任务数据变化事件，更新各组、总数和所选任务。

- 各组每页最多返回 50 个任务，三组最多展示 150 个任务；只读取所选任务的会话与日志。
- 执行记录每页最多返回 50 条，自动查找最多两页，之后由用户主动继续。
- 按需加载创建表单；打开页面时不预载所有智能体的对话消息。
- 使用现有变化事件，不新增轮询计时器；列表刷新不重新挂载当前对话。
- 复用批量展示数据及运行摘要，不增加逐行日志请求或逐智能体 N+1 查询。

`queryTasks` 当前先读取候选任务，在主进程筛选、排序后切片，不是 SQL 层分页。
`getTaskLogs` 现向 `jobService.list` 传递 `limit` 和 `offset`，另行计数取得总数。这限制了加载的日志行数，但不代表计数或任务状态扫描的成本有界。
使用大量任务及长执行历史，与现有列表比较主进程耗时、请求数和渲染项数量。
若重复分组扫描造成明显卡顿，在所属服务内处理，不改为向渲染进程传全部任务，也不重做调度器。

### 实施顺序

1. 核对实施基线与共享表单契约，再阅读设计、数据和前端测试规范。
2. 补齐分页前状态筛选并暴露日志分页，验证总数、状态优先级和旧调用兼容。
3. 增加入口、路由、标题、图标及偏好升级，适配现有对话组合层。
4. 接入共享表单、三组任务、适用于各状态的操作、关联解析和空态，再移除重复设置入口。
5. 验证受影响契约、桌面行为、可访问性、并发与性能，更新受影响文档及生成的路由资料。

## Alternatives considered

| 备选方案 | 未采用的原因 |
| --- | --- |
| 只保留设置页中的任务 | 无法提供要求的独立侧栏页面及从任务继续对话的流程 |
| 右侧改为任务详情或日志 | 与要求的关联对话及输入框冲突 |
| 复制 #21849 整个栈或重复表单 | 共享表单已经可用，复制会引入无关改动或分叉的校验逻辑 |
| 仅对当前取回的 50 条任务分组 | 分组和总数不完整，后续页的任务会遗漏 |
| 仅按 `enabled` 分类 | 会把已完成的计划误标为暂停，丢失错过原因及其操作限制 |
| 保留独立的已错过分类 | 针对归档边界场景增加第四个分类；已暂停可保留其原因和操作 |

## Verification

- AC1 — `src/renderer/routes/app/scheduled-tasks.tsx`、`src/renderer/utils/sidebar.ts` 与 `src/renderer/components/app/sidebarIcons.tsx` 注册 `scheduled_tasks` 入口（默认固定后续由 `.agents/notes/implemented/feature/2026-12-22-sidebar-default-core-entries.md` 移除并保留启动台入口）；见 `docs/dev/references/job-and-scheduler/scheduled-tasks-page.md`。
- AC2 — `src/renderer/pages/agents/ScheduledTasksPage.tsx` 与 `src/renderer/components/ScheduledTask/TaskFormDialog.tsx` 居中打开创建弹窗并保留提交保护与失败输入保留；由 `src/renderer/pages/agents/__tests__/ScheduledTasksPage.test.tsx` 覆盖。
- AC3 — `src/renderer/pages/agents/ScheduledTasksPage.tsx` 创建成功后关闭表单并选中新任务而不触发立即执行，对未执行任务显示等待状态；由 `src/renderer/pages/agents/__tests__/ScheduledTasksPage.test.tsx` 覆盖。
- AC4 — `src/main/data/services/AgentTaskService.ts`、`src/main/data/api/handlers/agents.ts` 与 `src/renderer/pages/agents/components/ScheduledTaskSidebar.tsx` 实现活跃、已暂停（合并 `paused` 与 `missed`）及已完成独立分页与总数；由 `src/main/data/services/__tests__/AgentTaskService.test.ts`、`src/renderer/pages/agents/components/__tests__/ScheduledTaskSidebar.test.tsx` 与 `src/renderer/pages/agents/__tests__/ScheduledTasksPage.endStates.test.tsx` 覆盖。
- AC5 — `src/renderer/pages/agents/components/ScheduledTaskConversation.tsx` 在切换任务时清空旧视图并忽略迟到异步响应；由 `src/renderer/pages/agents/components/__tests__/ScheduledTaskConversation.test.tsx` 覆盖。
- AC6 — `src/main/data/services/AgentTaskService.ts` 与 `src/renderer/pages/agents/components/ScheduledTaskRuns.tsx` 按规则解析复用会话、运行记录与有界分页而不回退到无关会话（内嵌对话后续由 `.agents/notes/implemented/feature/2026-12-05-scheduled-task-background-runs.md` 演进为管理页布局）；由 `src/renderer/pages/agents/components/__tests__/ScheduledTaskRuns.test.tsx` 覆盖。
- AC7 — `src/renderer/pages/agents/components/ScheduledTaskConversation.tsx` 与 `src/renderer/pages/agents/components/ScheduledTaskRuns.tsx` 准确反馈排队、已删除与后台运行状态；由 `src/renderer/pages/agents/components/__tests__/ScheduledTaskConversation.test.tsx` 覆盖。
- AC8 — `src/renderer/pages/agents/ScheduledTasksPage.tsx` 与 `docs/dev/references/job-and-scheduler/scheduled-tasks-page.md` 保持计划不可变与多视图流所有权保护；由 `src/renderer/pages/agents/__tests__/ScheduledTasksPage.test.tsx` 覆盖。
- AC9 — `src/renderer/routes/app/scheduled-tasks.tsx` 与 `src/renderer/pages/agents/__tests__/ScheduledTasksPage.endStates.test.tsx` 覆盖已完成/已错过任务管理、历史选择与旧设置路由重定向。
- AC10 — `src/renderer/pages/agents/ScheduledTasksPage.tsx`、`src/renderer/pages/agents/components/ScheduledTaskSidebar.tsx` 与 `src/main/data/services/AgentTaskService.ts` 保持有界分页与 DataApi 失效刷新而不引入轮询；由 `src/renderer/pages/agents/__tests__/ScheduledTasksPage.test.tsx` 与 `src/main/data/services/__tests__/AgentTaskService.test.ts` 覆盖。
- AC11 — `src/renderer/pages/agents/components/ScheduledTaskSidebar.tsx` 与 `src/renderer/pages/agents/components/ScheduledTaskViews.tsx` 实现分组独立折叠及按派生状态裁剪的行菜单（已错过任务不提供继续）；由 `src/renderer/pages/agents/components/__tests__/ScheduledTaskSidebar.test.tsx` 与 `src/renderer/pages/agents/__tests__/ScheduledTasksPage.endStates.test.tsx` 覆盖。

## Consequences

- 路由耦合：`AgentPage` 和导航所有权假定使用智能体路由。不完整的适配可能造成选择跳转或重复消息流；保持抽取范围小，并验证两个视图和多个窗口。
- 扫描成本：三个筛选组可能重复现有任务扫描，日志总数也需要计数。测量实际成本，不能把限制日志加载行数描述成数据库工作为固定成本。
- 结束状态迁移：独立模块尚未提供已完成和已错过任务的查询、历史及适用操作时就移除设置页，会使既有能力不可见。三个分类、四种派生状态与旧链接必须一起验收；任务改变状态时，不关闭已打开的对话。
- 定时执行与用户输入可能复用同一会话。保留现有并发、忙碌状态和审批规则；新页面不能绕过这些规则，也不能让暂停看起来会取消正在执行的工作。
