# Cherry Studio Personal Assistant 开发路线图

[完整技术方案](2026-12-16-personal-assistant-technical-design.md) · [中文 Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md) · [English Spec](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md)

**先对齐四个阶段的依赖、接口和退出条件，再按可演示的用户路径开发。** 路线图是执行入口，正式 Spec 定义产品行为。每个阶段有自己的任务、失败用例、文件、命令和交接条件。任务与勾选项表示待做工作，不代表已实现或已验收。

## 一眼看完

| 阶段 | 交付给用户的能力 | 任务与步骤 | 能进入下一步的证据 |
| --- | --- | --- | --- |
| [M1 · 全局个人助理](2026-12-17-personal-assistant-m1.md) | 一处交办、追问、收取成果并继续修改 | 8 项，53 步 | 双窗同一入口。带附件周报可打开，重启后续改不重复派工 |
| [M2 · 项目协调](2026-12-17-personal-assistant-m2.md) | 直接续接，必要时由项目总管持续协调 | 7 项，43 步 | 直派无需唤醒项目。第一次介入能补齐前情。乱序、部分失败与强退后仍按实际覆盖的成果防重 |
| [M3 · 持续工作](2026-12-17-personal-assistant-m3.md) | 定时执行、变化监控、主动通知和暂停恢复 | 7 项，38 步 | 创建即只读检查，周五发现新增风险，失败后恢复无漏报、无双发 |
| [M4A · 工作区与项目](2026-12-16-personal-assistant-technical-design.md#pa-workspace-lifecycle) | Work 管理工作区，全局 PA 交办，项目配置按需创建 | 原计划 4 项，20 步 | 不要求手动启用。双窗、重启、续接和深链保持原工作归属 |
| [M4B · 工作区多目录](2026-12-17-personal-assistant-m4.md#workspace-directories) | 普通与项目工作区可添加资料目录 | 2 项，10 步 | 独立工作区提案验收。附加目录不扩权，不改变单一执行目录 |

M1–M3 合计 22 项，是首版范围。M4 是后续增强。含增强共 28 项、164 步。步骤数只用于核对计划完整性，不代表工期、PR 数或已完成功能。M4B 不阻塞 M4A，也不能把它当作 PA 首版引入的隐含依赖。

```mermaid
flowchart LR
  A["M1 入口与投递"] --> B["M2.1–2 项目身份与绑定"]
  B --> C["M2.3–5 跨轮责任与恢复"]
  B --> D["M2.6 项目设置"]
  B -. "可先做登记和测试夹具" .-> E["M3.1–2 计划与实例"]
  C --> F["M2.7 真实验收"]
  D --> F
  F --> G["M3.3–7 执行、通知与恢复"]
  E --> G
  G --> H["首版验收"]
  H --> I["M4A 复用 Work 项目设置"]
  J["独立 Workspace 提案"] --> K["M4B 附加目录"]
  H -. "复用附件授权" .-> K
```

## 开工前先核对基准

原技术评审固定在 `25140ae4165a`。本次计划核对 [main · 0ee5fb39490c](https://github.com/CherryHQ/cherry-studio/commit/0ee5fb39490cc656a638ffd8f96f22c59055009d)，该提交的 [工具版本](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/package.json#L645-L647)为 Node `>=26.15.0 <27`、pnpm `12.6.0`。本地提案工作树只用于文档。进入实际实现分支时先对齐目标代码、迁移和工具链，按已落地能力缩小差异。以下四处变化会直接影响实现范围。

| 变化 | 复用什么 | PA 仍需补什么 |
| --- | --- | --- |
| [DeliveryPayload](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/shared/ai/agentSessionDelivery.ts#L94-L102) 已支持消息部分，[消息服务](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/data/services/AgentSessionMessageService.ts#L3763-L3807) 可接收文件 | 继续用原有文件关系和内容校验 | [普通 session_send](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/ai/mcp/servers/cherryAutonomyTools.ts#L894-L909) 仍传文本。在 PA 工具入口按授权组装选中的文件，禁止模型自填路径与内部报告标识 |
| [投递入口](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/ai/agentSession/AgentSessionDeliveryService.ts#L47-L72) 已有受理钩子 | 已有会话用 `beforePersist/onPersist` 同事务关联。新建路径保留现有首投及默认 completion | 新建需补事务内防重与内部用途。工具指令和回执均不能自行扩权 |
| [普通会话过滤](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/data/services/AgentSessionService.ts#L91-L97) 会列出复用计划的绑定会话，[共享工作区](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/data/services/AgentSessionService.ts#L484-L513) 能供多个根会话引用 | 保留普通计划的原可见性，用实际工作位置创建会话 | 单独判断 PA 创建用途。共享引用无法替代项目目录生命周期与删除保护 |
| [运行审计](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/data/services/AgentTaskRunService.ts#L244-L269)和[执行分叉](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/ai/agents/taskRunSession.ts#L35-L70)均已存在 | 复用 `agent_task_run`、现有 Job 和调度表，优先把“到期实例”落实为审计约束 | 普通审计尽力写入，重叠可能合并。PA 必须可靠登记、固定目标并按真实完成结算。[原有报告中继](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/src/main/ai/agents/runAgentTask.ts#L355-L379)不得绕过条件交付 |

## 外部依赖边界

2026-12-18 在 [main · f551b099bc](https://github.com/CherryHQ/cherry-studio/commit/f551b099bc530cc3062c0fd7ad9bad924f43bac9) 核对了下列接口。发布以主线实际可用的能力为准。每次接入新的上游行为，都需要验证原有委派、可见性和交付路径。

| 领域 | 本期处理 | 上游合入后再验证 |
| --- | --- | --- |
| 定时任务 | 复用 [运行审计](https://github.com/CherryHQ/cherry-studio/pull/27956)、[报告投递](https://github.com/CherryHQ/cherry-studio/pull/27961) 和 [任务会话关系](https://github.com/CherryHQ/cherry-studio/pull/28234)。一个普通会话可绑定多个任务，解绑后保留的交付历史不占用执行目标。普通任务的结果、计数和报告不得混入 PA 内部运行 | 新的普通任务查询与执行路径也要覆盖隐私、原目标及唯一交付。PA 计划可共享汇报目标，独占执行目标仍按实际授权核验 |
| 记忆 | [共享记忆方案](https://github.com/CherryHQ/cherry-studio/pull/23035) 已合入。保留现有设置与显式交接，首版不自行建共享记忆库 | [存储](https://github.com/CherryHQ/cherry-studio/pull/23083)、[访问控制](https://github.com/CherryHQ/cherry-studio/pull/23087) 与 [运行时注入](https://github.com/CherryHQ/cherry-studio/pull/23093) 可用后验证用户偏好、项目隔离和撤权 |
| 会话 | 同会话沿用 Pi 原生 Steer 和显式下一轮。跨会话以现有 Delivery 递交独立请求。使用 [主线忙闲判断](https://github.com/CherryHQ/cherry-studio/pull/26596) 和固定的会话标识 | [跨会话 Steer 提案](https://github.com/CherryHQ/cherry-studio/pull/24545) 和 [统一会话模型](https://github.com/CherryHQ/cherry-studio/pull/27166) 不阻塞首版。以后适配需验证重复接纳、绑定迁移和权限边界 |
| 工作区 | 复用 [工作区创建](https://github.com/CherryHQ/cherry-studio/pull/28553) 和已有 Git 工作树服务。每次执行只解析一个工作目录 | [多目录](https://github.com/CherryHQ/cherry-studio/pull/21520) 与 M4B 共用一套目录来源。先确定目录授权语义，再接入显式材料选择与撤销；M4A 不依赖它 |

## 跨阶段接口

| 事实 | 首次负责 | 后续使用与不可破坏的约束 |
| --- | --- | --- |
| 身份 | M1 全局唯一绑定和会话创建用途 | M2 项目按 `workspaceId` 唯一。M4 打开才按需确保主会话，列表不创建。普通工作仍经原入口 |
| 路由 | M1 的 `TrustedTurn`、`WorkInput` 与工作引用 | M2 增加责任与交付项。M3 到期先验明宿主来源，只有实际回合才能获得工具调用权。输入框不得构造授权对象 |
| 执行 | M1 的事件、调度和既有队列 | M2、M3 复用同一目标锁。P0 只在可选择的边界绝对优先。P1/P2 按首次就绪加等待参数排序。不同目标可并行 |
| 交付 | M1 的 `completion`、`send_to_user`、`WorkCardData` | M2 以 `none` 发起跨轮责任，进度不占终局位置。M3 沿用原交付凭据，任务运行与通知分别结算。M4 只读取授权投影 |
| 计划 | M3 的 `PlanCardData`、`GET /pa/schedules` | 用户条件保留原话，由执行智能体判断。比较参照从历史结果取，初始化只读。M4 按授权的工作区查询 |
| 资料 | M1 的文件引用和来源片段 | 工作区材料执行时读取，上传件使用已存内容。每跳核验。项目归属和多目录均不增加访问权限 |

## 从第一条路径开始

1. 在 M1 任务 1 和 2 先证明两个窗口只创建一条主会话，普通 Cherry Assistant 仍可新开聊天，内部会话不能通过精确 ID 泄漏。
2. 按 M1 任务 3–6 让用户上传模板、生成周报、要求改成英文，保留一次派工和一次续改各自的回执。任务 7、8 从真实界面复验。独立的简历翻译不能读到周报附件。
3. M2 只在需要承诺和移交时引入跨轮记录。M3 先让监控在周一完成只读检查，再验证周五新增、失败恢复、重复通知。M4 复用既有接口，禁止重新实现执行链路。

## 验收追踪

每个编号只在下表出现一次。右栏是核验要点，完整通过条件和责任方以正式 Spec 为准。跨阶段要求需累计证据。AC8 涉及的原独立页面分支已退役。现有测试预置项目配置，不覆盖首次自动创建。

| 编号 | 阶段与任务 | 关键验收证据 |
| --- | --- | --- |
| AC1 | M1.1、M1.7、M1.8 | 双窗口与重启仍是唯一全局绑定，普通助手和启动页不变 |
| AC2 | M1.3、M3.2–3 | 同会话 P0 绝对优先，后台按首次就绪加等待参数排序，重复唤醒只领取一次 |
| AC3 | M2.3–4、M3.3 | 伪造来源、自派、回派、跨项目横向操作和普通后台扩权均被拒绝 |
| AC4 | M2.3–4、M2.7 | 乱序、部分失败或结论冲突时，[总管按用户要求汇总](2026-12-16-personal-assistant-technical-design.md#pa-result-coverage)。同一请求按实际覆盖的成果防重 |
| AC5 | M1.4、M1.7、M2.2、M2.7 | 同名工作按原引用和范围续接，未决歧义只问必要问题 |
| AC6 | M1.4、M1.6、M1.8、M2.5、M3.2 | 受理、终局和公开发布断点恢复后无重复，意图参数冲突被拒绝 |
| AC7 | M1.1–2、M2.1–2、M2.5、M3.6 | 绑定损坏或归档时阻塞，不创建替代会话 |
| AC8 | M2.1–2、M4A.1、M4A.4 | 验证全局直派、按需创建配置、项目总管唯一绑定、跨项目续接和重启 |
| AC9 | M2.3、M2.5、M2.7 | 关窗后仍推进。重启后按批量参数和工作记录核对受理情况，保留在途子项的回报路径 |
| AC10 | M1.3–4、M1.7、M2.4、M3.1、M3.4–5 | 建计划与合法内部派工无多余确认，Git checkout 沿用审批策略，真实工具审批在原入口响应一次且无需总管活跃，授权不足、拒绝、取消、撤权或过期时不执行，重复响应不能导致重复执行 |
| AC11 | M1.1–2、M1.4、M1.7–8 | 短答、指定与默认执行者、内部隐藏和普通入口保留 |
| AC12 | M1.4、M2.3、M2.5 | 切分支、正式转交、晚到回执与定向取消不串写 |
| AC13 | M2.7 | 只改运费即翻转选择，40 元冲突可追到原件，外部下单为零 |
| AC14 | M2.5、M3.6–7 | 跨周末暂停、错过周期、过期单次、原时点恢复与缺失运行记录时的明确提示 |
| AC15 | M3.1–7 | 三种归属、同一收件人、只读初始化、变化监控与移除计划保留源会话 |
| AC16 | M1.3、M1.8、M3.7 | 资源可用时后台未完成即可答进度，不展示内部工具历史 |
| AC17 | M2.3、M3.3 | 三份剩余额度竞争四项，只受理三项，重放不重复扣减 |
| AC18 | M2.2、M2.4、M2.7 | 已知目标直达，首次项目介入取回获准前情，综合只有一个负责人 |
| AC19 | M1.3、M1.6、M1.8、M3.5 | 改口按真实执行结果处理，未知外发不得自动重发 |
| AC20 | M1.3、M1.8、M2.2、M2.7 | 两次压缩及重启后找回工作与原分支，拒绝失效引用 |
| AC21 | M1.3、M2.2、M2.7 | 同配置公共前缀稳定，工具重排负对照可被检测 |
| AC22 | M1.3、M3.3 | Steer、Follow-up 和未知接纳各自只消费一次，单总管不双开 |
| AC23 | M1.5、M1.8、M2.6、M3.4 | 同名材料、上传原件、工作区当前内容、跨域正文和撤权均核验 |
| AC24 | M1.3、M2.2、M2.7 | 局部语言要求不改长期偏好，撤权阻止凭旧授权重读和交接，摘要沿用原生规则，隔离不足时阻塞 |
| AC25 | M1.6、M2.4–5、M2.7、M3.5 | 多个上级请求、进度和唯一终局分别关联，内部内容不进入公开出口 |
| AC26 | M2.1、M2.6–7 | 指定工作树优先，原生写入遵循现有权限，委派失效后不得写入，拒绝删除不提前取消工作 |

## 分层交付与回退

- **实现之前。** 核对当前提案 PR 和实际父分支，按 [Agent Note 规则](../../../.agents/notes/README.md)建立实施层。先装锁定依赖，核实环境、最终基准和相关目录要求。新表和枚举在落地阶段才生成迁移。不要为四阶段提前一次性改库。
- **每层完成。** 以核实的父提交 `BASE` 运行 `pnpm change:scope --base "$BASE"`、`pnpm check --base "$BASE" --plan`、`pnpm docs:affected --base "$BASE"`。检查受影响的真实入口、消费方、失败注入、文档配对及变更文件格式。合入前分别列出真实通过、模拟通过与未覆盖项。
- **不能发布的情况。** 错误收件人、跨范围泄漏、重复外发、未授权写入、已受理责任丢失、静默跳过受管任务或无法核实却报告成功。仅对相关能力停止新受理，既有可读成果与在途结算要保留。不要回滚已发出的外部动作或删除用户材料。
- **允许后定的细节。** P1/P2 的实际时间参数依实测校准，表名与索引依目标主线复核。行为、责任、权限、验收条件、替代方案或风险发生实质变化时，先更新对应 Spec。每一层都先证明之前的路径仍然可用。
