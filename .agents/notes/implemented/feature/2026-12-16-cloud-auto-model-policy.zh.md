# Agent Note: 按服务端策略在客户端为 Cherry Cloud Auto 选模型

Status: implemented

[English](2026-12-16-cloud-auto-model-policy.md) | 中文

## Problem

Cherry Cloud 以前在服务端路由一个名为 `auto` 的目录模型，并在 `/v1/models` 里用 `is_default` 标出推荐模型。Cloud API #333 把这两样都删掉了。之后 Cloud API #392（提交 54baa14）恢复了目录的 `is_default` 和后台的默认模型选择，服务端团队已确认它部署到了生产环境。#333 改为提供 `GET /v1/auto-model/policy` 取代服务端的 `auto`：客户端拿到一个虚拟的 Auto 入口和每种任务档位下按顺序排好的真实模型，每轮自己选真实模型、在首个 token 之前重试，并记录实际作答的模型。协议见 Cloud API 仓库的 `docs/protocol/auto-model-policy.md`。

桌面端目前没有客户端路由。[订阅生效时采用 Cherry Cloud 目录默认模型](../../archived/feature/2026-12-07-cloud-default-model-on-subscription.md)在付费套餐生效时把默认模型切到目录的 `is_default`，但那是任何已登录用户都能用的免费模型，新套餐并不会让用户用上所付费的模型。默认模型是 `cherryai-subscription::auto` 的用户，在下次目录刷新后会发现它已下架，只能另选模型，也没有地方再提供 Auto。

## Decision

- **拉取策略（主进程）。** `CherryCloudService` 复用现有的签名请求方法拉取策略：已登录用设备签名，未登录用客户端 HMAC。它在内存里保留最近一次成功结果，按 Cloud 地址和会话范围区分；每隔 `refresh_interval_seconds` 刷新一次，登录状态、套餐或 AMD 激活变化时立即重拉。同一身份的并发请求共用一次拉取。网络错误时，同一身份继续沿用上次结果，并遵循 `Retry-After`。401 进入现有的会话恢复流程，409 `REQUEST_REPLAYED` 换新的请求 ID 重拉。策略作为账号回执里的又一项数据提供给渲染层，并用 `autoPolicyFollowsPlans` 说明它是否来自回执里的套餐读取返回之后才开始的那次读取。因此完整刷新在套餐返回时才发起策略读取，而不是与套餐并行。
- **支持的策略。** 只使用 `schema_version: 1` 且 `router_mode: "policy"` 的策略。`enabled: false`、未知的版本或模式，以及旧服务端返回的 404，都会隐藏 Auto，并清除该身份下各会话记住的 Auto 选择。未知的能力和错误类型一律保守忽略。
- **虚拟入口。** 策略开启时，模型同步保留一条 `cherryai-subscription::auto` 模型记录。消息通过外键引用模型，所以虚拟入口需要这条记录。记录的说明来自 `auto_model`，名称用客户端的本地化文案「默认」，不用服务端的 `auto_model.display_name`（服务端仍叫 auto）。能力取所有候选模型的并集，上下文窗口和输出上限取最大值。选择器在显示时把它排在 Cherry Cloud 模型的第一位，不改动已存记录的顺序。每轮实际作答的是不同的真实模型，所以这个入口不显示能力标签。其他套餐模型显示当前付费套餐名称时，它也在行尾显示该名称；策略标为免费时则显示「免费」。图标用 Cherry Studio 官方应用图标，不做任何改动。只有在用户还没选过模型的地方，`auto_model.is_default` 才会让它默认选中。
- **每轮选模型（主进程）。** 解析出的模型是 Auto 记录时，AiService 在发送前先生成本轮计划：
  - *档位。* Agent 轮次和要执行工具的轮次用 `agent`，翻译用 `translate`，快捷助手用 `quick`（没有时回落到 `chat`），其余都用 `chat`。档位缺失时回落到 `default_profile`。
  - *硬性筛选。* 候选模型必须支持本轮需要的全部能力：图片、文件、函数调用，用户要求思考时还要支持推理。它的 `max_output_tokens` 必须不小于本轮请求的输出 token，估算的输入加请求的输出不能超过它的上下文窗口，端点类型也必须是客户端支持的。兜底模型也按同样条件筛选。
  - *排序。* 先排同时满足自身规则（上下文范围、必需能力、`when_reasoning`）的候选，再排其余可调用的候选，最后是 `fallback_model_ids` 里当前目录能解析、账号也能调用的模型。
  - *会话粘性。* 某个会话在某个模型上成功作答后，只要策略允许（`upgrade_only` 或 `conversation`），之后继续优先用这个模型，保住提示词缓存的前缀。开启 `reset_on_policy_revision_change` 时，`(scope, plan_id, revision)` 一变就丢掉这个偏好。这份记录是可丢弃的 Cache 状态，按会话区分。
- **回退。** 按计划顺序逐个尝试，总次数以 `fallback.max_attempts` 为上限。每次尝试的流外面套一道首字闸门，在第一个生成内容到达前先不往下传：生成内容指文本、可显示的思考片段、工具调用数据，或完整的非流式结果；响应头、心跳、空增量、角色声明和只含用量的帧都不算。在此之前，请求失败或流被拒绝都可以换下一次尝试。一旦有生成内容传了出去，这次尝试就锁定：之后的任何错误，包括读流时被拒绝，都在这次尝试上结束本轮并保留已输出的内容，绝不换模型。闸门不依赖 `createRetryableWrap` 的跨模型回退，因为流本身被拒绝时它可能在内容已经传给调用方之后重试；但复用它的错误分类和按次记录用量。只有错误类型在 `retry_on_errors` 里时才回退。先按 Cherry 错误码分类；只有响应不带错误码时，才按上游 5xx 或超时处理。400、401、403、409、426 和用户取消都直接停止，不回退。遇到限流时按 `Retry-After` 等待，不换模型。每次尝试都使用新的请求 ID 和幂等键。
- **显示。** 选中 Auto 时，输入框显示本地化名称「默认」。助手消息在快照里记录实际生成它的模型，并把本轮开始时的 Auto 名称保留为分配它的模型。消息记录上的模型仍是 Auto，所以重新生成或编辑这一轮时仍选中 Auto。消息头显示实际生成的模型，详情弹窗在服务商名称同一行注明「由 {Auto 名称}模型分配」（即「由 默认模型分配」）。Agent 轮次记录最后一个作答步骤的模型。Token、首字时间、生成速度和费用估算来自按次记录的用量，其中记的是实际生成的模型。首个 token 之前换模型时，占位处提示「正在改用 {model}」。所有尝试都失败时，消息保留 Auto 名称并显示最终错误，草稿保留。
- **订阅生效时的默认模型。** 付费套餐生效时，主窗口把账号以及对话、翻译和快捷助手的默认模型记到渲染进程的持久缓存里，这样重新加载或重启后仍会继续等待。然后它等待第一次在显示该套餐的套餐读取返回之后才开始的策略读取（`autoPolicyFollowsPlans`）。策略的范围无关紧要：生产环境可能下发套餐策略，也可能下发全局策略。这次读取只做一次决定。它标了 `auto_model.is_default` 且提供 Auto 时，主窗口按现有规则把由 Cherry 提供的默认模型静默切到 Auto 记录，不弹提示；「{plan} 已生效」提示保持不变。否则（包括策略关闭）什么都不采用，也不再等待：套餐生效时绝不采用目录的 `is_default`。等待期间这三个默认模型只要有一个变了，也什么都不采用，因为那是用户自己的选择。登录之后观察到的退出登录，或者换了另一个账号登录，会丢弃这次待定的决定。第一个回执是未登录状态时不丢弃，因为启动时恢复的会话之前可能先出现一次未登录。登录时仍采用目录的 `is_default`：按业务约定，它是任何已登录用户都能用的免费模型，由 #29766 处理。
- **Agent。** 只有通过 AiService 和内置网关发送的运行时才提供 Auto，外部 CLI 智能体继续使用真实模型。
- **不在范围内。** `router_mode: "hybrid_classifier"`，以及首个 token 之后改用其他模型续写。

## Alternatives considered

- **保留服务端别名 `auto`。** 服务端已经在 #333 中删除了它；而且别名既显示不了实际作答的模型，也做不了客户端的能力检查。
- **只在用户选中 Auto 时解析一次。** 这样会失去按轮次的能力、上下文和健康度路由，也失去首个 token 前的回退。
- **直接用 `createRetryableWrap` 的跨模型回退。** 它按次记录用量，但流先输出文本再被拒绝时，仍可能换另一个模型重试，造成内容混杂和重复计费。Auto 的尝试循环加上首字闸门，同时复用它的错误分类和用量记录。
- **把会话粘性存进数据库。** 丢了也只是一次提示词缓存未命中，用 Cache 就够了。

## Consequences

- **上线顺序。** 如果服务端在桌面端带上这项改动的版本发布之前把 #333 上到生产，已经切到 `auto` 的已发布客户端会请求失败。#392 已经把目录的 `is_default` 恢复到生产，所以已发布客户端仍会采用默认模型。服务端应在这样的版本发布之前保留 `auto` 别名，或者桌面端先发版。
- **Token 估算。** 估算是近似值。接近上下文上限时，可能选中一个随后被服务端拒绝的模型；只有该错误类型在配置里时，回退才能兜住。
- **重复计费。** 超时的尝试可能已经在上游产生费用。回退只发生在首个 token 之前，并受 `max_attempts` 限制。
- **dev 验证。** 需要 staging Config Service 为 `cloud-dev.cherry-ai.com` 配上桌面端登录注册。目前未登录时 dev 的策略是关闭的，因为 dev 没有对游客开放的模型。

## Verification

- AC1 — `src/main/services/cherryCloud/CherryCloudService.ts`、`src/main/services/cherryCloud/autoModelPolicy.ts`、`src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts` 与 `src/main/services/cherryCloud/__tests__/autoModelPolicy.test.ts` 验证了已登录/未登录签名拉取、按身份复用、登录/套餐变更即刻重拉及 401/409/网络错误/`Retry-After` 处理。
- AC2 — `src/main/services/cherryCloud/autoModelPolicy.ts`、`src/main/services/cherryCloud/__tests__/autoModelPolicy.test.ts` 与 `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts` 验证了 `enabled: false`、不支持版本或模式以及 404 时隐藏 Auto 并清除会话粘性，同时保留已选真实模型与草稿。
- AC3 — `src/renderer/hooks/__tests__/useCherryCloudModelAvailability.test.ts`、`src/renderer/hooks/__tests__/useCherryCloudReceipt.test.ts` 与 `packages/ui/src/components/icons/registry.ts` 覆盖了本地化名称“默认”、Cherry Cloud 首位排序、官方图标、套餐/免费后缀及未选模型时的默认预选。
- AC4 — `src/main/services/cherryCloud/autoModelPolicy.ts`、`src/main/services/cherryCloud/__tests__/autoModelPolicy.test.ts`、`src/main/ai/AiService.ts` 与 `src/main/ai/__tests__/AiService.test.ts` 覆盖了 `chat`/`agent`/`translate`/`quick` 档位选择、能力/推理/输出上限/上下文/端点硬性筛选、放宽候选及兜底排序。
- AC5 — `src/main/ai/routing/attempts.ts`、`src/main/ai/routing/turnContent.ts`、`src/main/ai/routing/registry.ts`、`src/main/ai/AiService.ts` 与 `src/main/ai/__tests__/AiService.test.ts` 验证了首字闸门锁定、受 `max_attempts` 与 `retry_on_errors` 约束的回退以及 4xx/取消不回退。
- AC6 — `src/main/services/cherryCloud/autoModelPolicy.ts` 与 `src/main/services/cherryCloud/__tests__/autoModelPolicy.test.ts` 验证了 `upgrade_only`、`conversation`、`none` 三种粘性与 `reset_on_policy_revision_change`。
- AC7 — `src/main/ai/AiService.ts`、`src/main/ai/__tests__/AiService.test.ts`、`src/main/ai/agentSession/persistence/AgentSessionMessageBackend.ts` 与 `src/main/ai/agentSession/persistence/__tests__/AgentSessionMessageBackend.test.ts` 验证了实际作答模型快照、Auto 分配归属及回退后的按次用量/费用统计。
- AC8 — `src/renderer/windows/main/hooks/useCherryCloudSubscriptionReminder.ts` 与 `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx` 验证了 `autoPolicyFollowsPlans` 付费套餐一次性切换、重载持久等待、用户改动/登出取消以及套餐生效绝不采用目录 `is_default`。
- AC9 — `src/main/services/cherryCloud/README.md`、`docs/dev/references/ai/model-retry.md`、`docs/dev/references/api-gateway/README.md` 与 `src/main/ai/__tests__/AiService.test.ts` 记录并验证了 Auto 路由端到端流程与策略关闭时的入口隐藏。
