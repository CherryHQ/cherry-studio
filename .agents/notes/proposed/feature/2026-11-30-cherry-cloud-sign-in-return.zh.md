# Agent Note: Cherry AI 登录后回到客户端并采用 Cloud 默认模型

Status: proposed

[English](2026-11-30-cherry-cloud-sign-in-return.md) | 中文

## 问题

Cherry AI 登录会打开系统浏览器。loopback 回调完成换票后，浏览器停在网页的 `/login/complete` 页面。主进程虽然会调用 `showMainWindow()`，但操作系统通常仍把浏览器留在前台，用户只能停在网页上，自己去找客户端。

登录后，对话、助手和 Agent 创建向导仍然使用种子默认值 `cherryai::qwen`。Agent 运行时不支持这个模型，所以 Agent 向导打开时模型为空。产品希望所有模型选择器默认选中 Cherry Cloud 提供的 DeepSeek 免费模型。

## 方案

- **回到客户端。** 网页 `/login/complete` 在 `desktop_result=success` 时打开 `cherrystudio://cherry-cloud/login-complete`，同时显示「打开 Cherry Studio」按钮。
  - `ProtocolService` 为 `cherry-cloud` 单独加一个分支：对这个 URL 只做一件事，就是显示主窗口；其他路径直接丢弃，也不会广播给渲染进程。
  - 该 URL 不携带任何凭据。授权换票仍然只走 loopback 回调。
- **目录默认标记。** Cloud 模型目录可以给某个模型标记 `is_default: true`。只有当该模型对当前账号可用、免费且额度未耗尽时，模型同步才把它作为 `defaultModelId` 上报。客户端不写死任何模型 ID。
- **登录后采用。** 登录后的那次模型同步完成后，由 `adoptCloudDefaultModel` 执行替换。每次安装只执行一次，且只替换种子值（空值或 `cherryai::qwen`）：
  - 默认模型在 `general` 列表中时，替换以下几项：仍是种子值的 `chat.default_model_id`；仍为 `cherryai::qwen` 的快捷助手模型和翻译模型；以及仍为 `cherryai::qwen` 的唯一助手。
  - 默认模型在 `agent` 列表中时，替换模型为空或为 `cherryai::qwen` 的内置 Agent（assistant、support 角色）的模型。
  - 用户自己选过的值一律不改。
  - 存储的 `cherryai::qwen` 无法区分是种子值还是用户主动选择的，所以采用只做一次：成功后写入主进程持久缓存键 `cherry_cloud.default_model_adopted`，之后的登录都跳过。用户之后改回 `cherryai::qwen` 也会保留。
  - 普通同步不触发采用。
- **读取方。** 新建对话、`AssistantService.create` 和 `ResourceCreateWizard` 本来就读取 `chat.default_model_id`，渲染进程无需改动。

## 备选方案

- **loopback 回调直接 303 跳转到 deeplink。** 网页端不用改，但浏览器会停在空白页，并弹出「打开 Cherry Studio?」确认框，用户看不到成功提示页。
- **用 deeplink 代替 loopback 回传 handoff code。** 已否决：自定义 scheme 可能被其他应用注册并截获 code，而且这与 CherryIN OAuth 在 #20280 中改用 loopback 的方向相反。
- **客户端按名称挑选模型（比如第一个 ID 含 `deepseek` 的免费模型）。** 已否决：规则脆弱，而且每次更换默认模型都要发新版客户端。
- **每次登录都强制设为 Cloud 默认模型。** 已否决：会覆盖用户有意选择的模型。
- **把标记存成 Preference。** 已否决：它不是用户设置，新增还要改生成的偏好 schema；缓存标记丢失的代价只是可能再采用一次。
- **记录每个值是否为用户主动选择。** 已否决：种子值和用户选择存下来的值完全相同，为每个模型引用加来源标记的范围远超本功能。

## 验收标准

- AC1 — 打开 `cherrystudio://cherry-cloud/login-complete` 会把主窗口带到前台，且该 URL 不会到达任何渲染进程；其他 `cherry-cloud` 路径不产生任何效果（verification: unit）
- AC2 — 只有当目录模型可用、免费、额度未耗尽且标记了 `is_default` 时，模型同步才把它作为 `defaultModelId` 上报（verification: unit）
- AC3 — 登录后，在 Cloud 默认模型的 `general`/`agent` 可用范围内，仍是种子值的默认模型、快捷助手模型、翻译模型、唯一的种子助手和种子内置 Agent 都切换到该模型（verification: unit）
- AC4 — 用户自己选的模型、多出来的助手和用户创建的 Agent 都保持不变；在一次采用之后重新选回 `cherryai::qwen` 并再次登录，也保持不变（verification: unit）
- AC5 — 在 dev 构建中，用一个标记了 DeepSeek 免费模型的目录登录后：网页成功页能把焦点交回客户端；新建对话、设置 → 模型和 Agent 创建向导都默认选中该模型（verification: Electron）

## 风险

- 依赖本仓库之外的两项 Cherry Cloud 改动：`/login/complete` 的 deeplink 和目录的 `is_default` 字段。在这两项上线前，客户端改动不会产生任何效果。
- 如果服务端标记的模型后来被某个运行时拒绝，内置 Agent 会留下一个无法驱动的模型。`agent` 可用列表能限制这种情况。
- 用户在首次登录前就主动选了 `cherryai::qwen` 的话，和种子值无法区分，会被那一次采用替换。
- 如果 `cache.json` 丢失，下次登录可能对仍像种子值的设置再采用一次。
- 旧版客户端会忽略 `is_default`。它不认识 `cherry-cloud` 这个 host，URL 会落到渲染进程广播分支，但其中不含凭据，并且 macOS 仍会激活应用。
