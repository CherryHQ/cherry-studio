# Agent Note: Cherry AI 登录后采用 Cloud 默认模型

Status: proposed

[English](2026-11-30-cherry-cloud-default-model.md) | 中文

## 问题

登录 Cherry AI 后，对话、助手和 Agent 创建向导仍然使用种子默认值 `cherryai::qwen`。Agent 运行时不支持这个模型，所以 Agent 向导打开时模型为空。产品希望所有模型选择器默认选中 Cherry Cloud 提供的 DeepSeek 免费模型。

网页登录后回到客户端是另一项决定，见[Cherry AI 登录后回到客户端](../../implemented/feature/2026-12-01-cherry-cloud-login-return-deeplink.md)。

## 方案

- **网关目录的默认标记。** `GET /v1/gateway/models` 列出网关可以使用的模型，沿用现有签名规则，并用 `is_default` 标记默认模型。默认项可能为空，客户端不写死任何模型 ID。
  - 国内 Cloud 已提供这个目录，海外还没有。登录时只有国内账号读取它；读取失败或没有默认项时不改动任何设置。
  - 只有当账号的模型同步显示该模型可用、免费、额度未耗尽，并且可用于对话或 Agent 时，才会采用它。
  - 海外 Cloud 上线该目录后，再由后续一层让海外账号也读取。
- **登录后采用。** 登录后的那次模型同步完成后，由 `adoptCloudDefaultModel` 执行替换。每次安装只执行一次，且只替换种子值（空值或 `cherryai::qwen`）：
  - 默认模型在 `general` 列表中时，替换以下几项：仍是种子值的 `chat.default_model_id`；仍为 `cherryai::qwen` 的快捷助手模型和翻译模型；以及仍为 `cherryai::qwen` 的唯一助手。
  - 默认模型在 `agent` 列表中时，替换模型为空或为 `cherryai::qwen` 的内置 Agent（assistant、support 角色）的模型。
  - 用户自己选过的值一律不改。
  - 存储的 `cherryai::qwen` 无法区分是种子值还是用户主动选择的，所以采用只做一次：成功后写入主进程持久缓存键 `cherry_cloud.default_model_adopted`，之后的登录都跳过。用户之后改回 `cherryai::qwen` 也会保留。
  - 普通同步不触发采用。
- **读取方。** 新建对话、`AssistantService.create` 和 `ResourceCreateWizard` 本来就读取 `chat.default_model_id`，渲染进程无需改动。

## 备选方案

- **客户端按名称挑选模型（比如第一个 ID 含 `deepseek` 的免费模型）。** 已否决：规则脆弱，而且每次更换默认模型都要发新版客户端。
- **所有地区都读取网关目录，接口不存在就当作没有默认项。** 暂不采用：海外接口还不存在，每次海外登录都会多一个失败的请求。海外上线后由海外那一层去掉地区判断。
- **每次登录都强制设为 Cloud 默认模型。** 已否决：会覆盖用户有意选择的模型。
- **把标记存成 Preference。** 已否决：它不是用户设置，新增还要改生成的偏好 schema；缓存标记丢失的代价只是可能再采用一次。
- **记录每个值是否为用户主动选择。** 已否决：种子值和用户选择存下来的值完全相同，为每个模型引用加来源标记的范围远超本功能。

## 验收标准

- AC1 — 国内账号登录时读取 `GET /v1/gateway/models`，只采用其中标记 `is_default`、且可用、免费、额度未耗尽并可用于对话或 Agent 的模型；读取失败不改动任何设置，海外账号不发起该请求（verification: unit）
- AC2 — 登录后，在 Cloud 默认模型的 `general`/`agent` 可用范围内，仍是种子值的默认模型、快捷助手模型、翻译模型、唯一的种子助手和种子内置 Agent 都切换到该模型（verification: unit）
- AC3 — 第一次采用之后，用户自己选的模型、多出来的助手和用户创建的 Agent 都保持不变；重新选回 `cherryai::qwen` 并再次登录，也保持不变（verification: unit）
- AC4 — 在 dev 构建中登录国内账号，且其网关目录标记了 DeepSeek 免费模型后，新建对话、设置 → 模型和 Agent 创建向导都默认选中该模型（verification: Electron）
- AC5 — 海外账号也读取网关目录，并以同样方式采用默认模型（verification: unit）

## 风险

- 依赖 `GET /v1/gateway/models`。国内已提供；海外那一层上线前，海外账号保持现有默认模型。
- 假设网关目录的返回结构与 `/v1/models` 一致（`data[].id`、`data[].is_default`），需要和国内 Cloud 联调确认。
- 如果服务端标记的模型后来被某个运行时拒绝，内置 Agent 会留下一个无法驱动的模型。`agent` 可用列表能限制这种情况。
- 用户在第一次采用之前就主动选了 `cherryai::qwen` 的话，和种子值无法区分，会被那一次采用替换。
- 如果 `cache.json` 丢失，下次登录可能对仍像种子值的设置再采用一次。
- 旧版客户端会忽略 `is_default`。
