# Agent Note: 登录后静默采用 Cherry Cloud 目录默认模型

Status: implemented

[English](2026-12-22-cloud-default-model-on-sign-in.md) | 中文

## 问题

新安装会为对话、快捷助手和翻译默认模型预置内置的 `cherryai::qwen` 模型，该模型需要登录才能使用。用户登录 Cherry Cloud 后仍停留在该模型或未设置的默认值上，尽管账号此时已可使用 Cloud 目录标记为默认的模型。[套餐生效 note](../../archived/feature/2026-12-07-cloud-default-model-on-subscription.md) 只在付费套餐生效时切换这些默认值，并记录仅登录不会改变默认值。套餐生效时还会用一条用户并未要求的 toast 宣布这次切换。产品希望已登录用户无需手动选择、也无需提示即可从目录默认模型开始使用。

## 决策

模型同步在账号可将目录中 `is_default` 模型用于对话和翻译时，已将其报告为 `defaultModelId`；本决策不改变这一推导。按业务约定，`is_default` 模型是任何已登录用户都可免费使用的免费模型，因此登录时为每个已登录账号（无论是否付费）采用它都是安全的。主窗口（`useCherryCloudSubscriptionReminder`）在本次运行中观察到浏览器登录后，等待新账号作用域内第一份模型信息为最新的回执。若该回执报告了 `defaultModelId`，窗口通过 `cherry_cloud.default_model.adopt` 应用现有的采用规则：仍指向 Cherry 提供的模型的默认值切换为目录默认模型，未设置的对话和翻译默认值被填入，未设置的快捷助手模型保持未设置，其他服务商的模型保持不变。切换是静默的：不显示 toast、通知或对话框。

- 助手和内置智能体：它们各自带有模型，只更改默认值会让新用户在「对话」中仍使用预置模型，在「工作」页没有模型。因此同一请求还会把所有使用 `cherryai::qwen` 的助手，以及所有未设置模型或使用 `cherryai::qwen` 的内置智能体，切换到所采用的模型。只有账号可将该模型用于智能体且额度未用完时才切换智能体，因为智能体无法用额度已用完的模型发送消息。套餐生效采用 Auto 时，使用目录默认模型的助手和内置智能体也会切换。使用其他任何模型的、未设置模型的助手，以及用户创建的智能体都保持不变。引导页也会在内置智能体可使用目录默认模型且额度未用完时为其分配该模型，否则分配第一个可用的 agent 模型。引导页设置的模型会替换本次采用分配的模型：它选出的 agent 模型替换内置智能体上已采用的模型，用户在引导页选择的服务商模型替换预置助手和内置智能体上已采用的模型。
- 触发：窗口必须在 `signed-in` 之前观察到 `authorizing` 阶段，只有浏览器登录会产生该阶段。窗口打开时已登录的会话、启动时恢复的会话以及 token 刷新都不算登录。
- 重试：模型信息为未知或过期的回执让登录保持等待。第一份最新的模型信息即定结果；默认模型为 null 时跳过本次登录，直到下次登录前都不会采用。退出登录会取消等待中的登录。窗口在检测到登录时记录对话、翻译和快捷助手默认模型；若在最新信息到达前其中任何一个发生了变化，说明用户已自行选择，本次登录不采用。
- 套餐生效：不再采用目录默认模型，也不显示切换提示；套餐生效提示保持不变。套餐生效时采用 Auto 由 Auto 策略 Spec（#28329）单独规定，并在 #29780 中实现。这取代了[套餐生效 note](../../archived/feature/2026-12-07-cloud-default-model-on-subscription.md) 中的套餐生效采用，其 `defaultModelId` 推导和采用规则仍然有效。登录后第一份最新回执同时显示新的付费套餐时，静默采用一次。
- 不变：套餐生效提示、通知中心和预置数据。两个区域使用同一规则。`settings.subscription.default_model_switched` 文案已从所有语言中移除。
- 服务端字段：Cloud API #392（服务端提交 54baa14）在 #333 移除后恢复了 `/v1/models` 上的 `is_default` 及其后台选择。本功能依赖服务端按免费默认模型约定继续保留 `is_default`。

## 考虑过的替代方案

- 保持登录不变，即套餐生效 note 的决定：已登录用户停留在内置模型或未设置的默认值上。
- 像 #26016 和 #26017 那样每次安装只采用一次并持久化标记：增加持久状态，且无法区分预置的 `cherryai::qwen` 与用户之后的选择。现有规则只切换 Cherry 提供的模型，而目录默认模型本就是为替换它们而设。
- 在 main 中登录回调完成时采用：渲染进程已能观察到决定登录结果的回执，IPC 路由和规则也已存在。
- 在登录采用之外保留套餐生效时对目录默认模型的采用：免费默认模型从登录起即可使用，套餐生效只会重复这次切换，还会带上产品不需要的提示。
- 等待会话内第一个非 null 默认模型：会在与登录无关的时刻切换默认值。
- 复用套餐生效提示：产品要求登录时静默切换。

- 让用户自己处理助手和智能体：新用户最先打开的会话不会使用本决策采用的默认模型。
- 像默认值那样切换使用任何 Cherry 提供的模型的助手和智能体：用户可能为不同助手选择了不同的 Cloud 模型，每次登录都会丢弃这些选择。

## 影响

用户主动设为 `cherryai::qwen` 的助手会在登录时切换，设为目录默认模型的助手会在套餐生效时切换到 Auto，因为两者都无法与未改动的默认值区分。已登录用户无需提示即从目录默认模型开始使用，服务端通过设置 `is_default` 选择该模型。Cloud API #392 在 #333 移除后恢复了 `is_default`；服务端团队已确认其已部署到生产环境。主动选择了内置模型或 Cherry Cloud 模型的用户，每次登录都会被切换，与此前套餐生效时的行为一致。用户在浏览器中登录时主窗口未打开或正在重新加载，会错过 `authorizing` 阶段，本次登录不采用。新订阅用户会停留在免费默认模型上，直到自行选择套餐模型。首次模型同步失败的登录可能在之后的刷新中采用，但前提是用户在此期间没有修改任何默认模型。本 note 取代了[套餐生效 note](../../archived/feature/2026-12-07-cloud-default-model-on-subscription.md) 中的套餐生效采用及“仅登录不会改变默认值”的表述；其 `defaultModelId` 推导和采用规则仍然有效。

## 验证

- AC1 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：未付费和付费账号经过 `authorizing` 再到 `signed-in` 后，第一份最新模型信息只请求采用默认模型一次，且不显示 toast。
- AC2 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：窗口打开时已登录的会话，或窗口先看到未登录后恢复的会话，不请求采用。
- AC3 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：第一份最新模型信息没有默认模型，或在最新信息到达前退出登录时，跳过本次登录，即使之后的回执报告了默认模型。
- AC4 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：没有登录时的套餐生效不请求采用目录默认模型，不显示切换提示，仍显示套餐生效提示。
- AC5 — `src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts`：Cherry 提供的默认值被切换，未设置的对话和翻译默认值被填入，其他服务商的模型和未设置的快捷助手模型保持不变。
- AC6 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：登录后第一份最新回执同时使套餐生效时，只请求一次采用，且只显示套餐生效提示。
- AC7 — `src/renderer/windows/main/hooks/__tests__/useCherryCloudSubscriptionReminder.test.tsx`：登录等待最新模型信息期间用户修改了默认模型时，本次登录不请求采用。
- AC8 — `src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts` 和 `src/renderer/windows/main/onboarding/__tests__/OnboardingPage.test.tsx`：新安装预置的助手和智能体在登录时切换，并在套餐生效时切换到 Auto；用户选择的模型和用户创建的智能体保持不变；模型不提供给智能体使用或额度已用完时智能体保持不变；引导页优先使用可用的目录默认模型；引导页设置的模型替换已采用的模型。
