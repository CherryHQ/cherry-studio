# Agent Note: 模型级 reasoning 能力覆盖

Status: proposed

[English](2026-10-27-per-model-reasoning-capability.md) | 中文

## 问题

[Issue #22726](https://github.com/CherryHQ/cherry-studio/issues/22726) 汇集了几种不同的 reasoning 故障：拒绝 `max`、拒绝 `minimal` 或 `high`、只接受稀疏档位集合，以及本轮记录选择 `low` 却随后报 `none` 被拒绝。这些故障跨越多个模型和执行路径。请求 URL 甚至可能指向官方 API，而实际响应仍与文档中的档位不一致。模型名称、预设绑定和 URL 身份都不足以确定完整的实际服务契约。

[GPT-6.1 Sol 文档](https://developers.openai.com/api/docs/models/gpt-6.1-sol) 声明支持 `low`、`medium`、`high`、`xhigh` 和 `max`；[迁移指南](https://developers.openai.com/api/docs/guides/latest-model) 另行要求工具调用使用 Responses。限制推理档位不能修复不支持的端点/工具组合。这两种契约必须分开处理。

`user_model.reasoning` 保存推断的元数据，并非用户显式意图。模型 CRUD 未开放 reasoning 覆盖。模型读取和请求准备分别解析能力；助手自定义参数和 Gateway 调用覆盖还可能在之后替换生成的 reasoning 参数。只增加编辑器而不修复这些边界，仍会导致 UI 与请求不一致。

本文修订 [PR #22732](https://github.com/CherryHQ/cherry-studio/pull/22732) 引入的同一提案归属文档，保留其 AC1–AC8 并扩展覆盖范围。用户已选择**已知格式与结构化参数**，排除任意 JSON/模板。本文是设计提案；实现验证与当前 Spec 提交的人工 Approval 分别追踪。

## 提案

### 范围与归属

配置归属于实际提供商/模型行，可以进一步限定到既有端点类型。两个提供商下相同的模型 ID 仍是独立作用域。端点指该行所选的出站协议，不是 URL 匹配规则；修改 base URL 会保留显式设置，操作者需要重新判断其适用性。

保留 catalog 事实，包括文档声明的 `max` 支持。用户显式配置仅在自己的作用域覆盖注册表默认值。不全局限制 Luna、不仅为某个预设恢复能力、不根据主机名推断能力、不探测提供商，也不在 HTTP 400 后逐档降低设置重试。既有最近具体档位修复与本功能保持独立。

复用 `ProviderRegistryService`、`ModelService`、受限 reasoning 解释器和既有 SDK adapter。不新增生命周期服务或另一套序列化器。跨进程 schema 放在 `src/shared/data/types/reasoningOverrides.ts`，模型投影放在 `src/shared/data/types/model.ts`；类型化模型变更仍走现有模型 DataApi。可执行 wire descriptor 只存在于 provider-registry/main 边界，绝不进入 SQLite 或 renderer 状态。

### 持久化意图，只更新已编辑字段

追加迁移，新增 nullable JSON `user_model.reasoningOverrides`，SQL 名称遵循现有 schema 约定。既有行取 `null`；旧 `reasoning` 列继续保存推断元数据。绝不重写已发布迁移，也不将推断数据回填为用户意图。reconcile、元数据刷新和 catalog 更新均保留显式覆盖，即使该覆盖当前等于继承值。

存储对象包含 `model` 和 `endpoints` 作用域。以下是拟定的存储示例，不是原始 HTTP 请求体：

```json
{
  "model": {
    "levels": ["low", "medium", "high", "xhigh"],
    "offEnabled": false,
    "auto": { "mode": "disabled" }
  },
  "endpoints": {
    "openai-chat-completions": {
      "shape": { "type": "flat-effort" },
      "effortMap": { "max": "xhigh" }
    }
  }
}
```

| 字段 | 含义与校验 |
| --- | --- |
| `sendParameters` | 布尔值。`false` 阻止发送所有 reasoning 参数并隐藏推理控件；不保证服务端停止内部推理。保留其它存储字段供重新启用。 |
| `shape` | 仅用于端点作用域：下表中该端点允许的一种受限格式。Chat Completions、Anthropic Messages 和 Gemini Generate Content 分别使用自己的联合类型；模型作用域、Responses 和 Ollama 不接受 `shape`。省略时保留继承的厂商契约，包括注册表自定义 wire 操作。 |
| `levels` | 从 `minimal/low/medium/high/xhigh/max/ultra` 中选择不重复的具体档位，按既有标准顺序排列。整组替换继承集合。`[]` 表示明确不提供具体档位；不会禁用 Off/Auto，也不会回退到继承列表。 |
| `effortMap` | 在最近档位回退之前，将传入的具体档位单步映射到有效 `levels` 中的成员。映射表整组替换；`{}` 清除继承的用户映射。不允许链式映射、循环、模式键/值或任意厂商字符串。映射对象是用户意图，不是 JSON 路径。 |
| `offEnabled` | 是否允许选择并编码显式 Off。只有有效 profile 存在 Off 操作时才能启用。Off 绝不是数值强度或最近档位候选。 |
| `auto` | 原子联合类型：`{mode:"disabled"}` 隐藏 Auto；`{mode:"profile"}` 按有效 profile 操作提供 Auto；`{mode:"effort",effort:ConcreteEffort}` 提供 Auto 并指定具体目标。只有最后一种接受且必须提供 `effort`，该值必须属于有效 `levels`，并能由 profile 的 Auto 操作编码。省略时继承整项设置。 |
| `budget` | 仅用于预算型 profile：整数 `min`、`max`，可选 `default`，以及为有效具体档位提供的可选 `byLevel` 项。区间必须合法，每个显式值必须处于区间及 profile 的硬限制内。Gemini `-1` 等模式哨兵值由 profile 管理，不是可编辑预算值。 |

除 `shape` 外，其余字段可放在两种作用域。省略字段表示继承。与 profile 不兼容的显式字段校验失败，不得静默消失。`low/high/max` 等稀疏档位集合合法。用户可以为未识别模型提供可编码配置，从而显式启用推理；禁用模型的推理能力仍优先，覆盖配置保留为未启用状态。

在创建/更新 schema 中加入类型化覆盖。更新时，省略字段保留存储值，`null` 删除该字段的显式值，提供值则替换该字段。`model: null` 清除模型作用域；`endpoints[endpoint]: null` 清除该端点作用域；`endpoints: null` 清除全部端点作用域；顶层 `reasoningOverrides: null` 恢复完整继承。存储 JSON 不包含删除标记。数组、`shape`、`auto`、`effortMap` 和 `budget` 均作为原子字段值处理，不引入递归合并语言。

在一个同步 `withWriteTx` 中，对最新行应用 patch，校验得到的有效配置，然后提交。编辑器只提交修改过的字段，使独立的端点/模型编辑不会互相覆盖。同一字段的并发写入遵循既有的最后提交者生效行为。批量更新保留原有的全成或全败事务契约。通过仓库既有 DataApi 收敛方式刷新受影响的模型读取，不另建配置缓存。

### 类型边界与校验

以仓库既有 Zod 4 schema 为单一来源，用 `z.infer` 派生 DTO，不维护另一套对应手写接口。复用注册表的 `ReasoningEffort` 与 `ENDPOINT_TYPE` 值。具体档位通过排除 `none` 和 `auto` 派生；UI 的 Default 仍是选择模式，绝不进入档位。以下草图描述预期推导出的类型，不是需要额外维护的声明：

```typescript
import { ENDPOINT_TYPE, type ReasoningEffort } from '@cherrystudio/provider-registry'

type ConcreteEffort = Exclude<ReasoningEffort, 'none' | 'auto'>
type AutoOverride =
  | { mode: 'disabled'; effort?: never }
  | { mode: 'profile'; effort?: never }
  | { mode: 'effort'; effort: ConcreteEffort }
type BudgetOverride = {
  min: number
  max: number
  default?: number
  byLevel?: Partial<Record<ConcreteEffort, number>>
}
type ParameterOverrides = {
  sendParameters?: boolean
  levels?: ConcreteEffort[]
  effortMap?: Partial<Record<ConcreteEffort, ConcreteEffort>>
  offEnabled?: boolean
  auto?: AutoOverride
  budget?: BudgetOverride
}
type ModelReasoningOverride = ParameterOverrides & { shape?: never }
type ChatReasoningOverride =
  | ModelReasoningOverride
  | (Omit<ParameterOverrides, 'budget'> & {
      shape: { type: 'flat-effort' | 'nested-effort'; flag?: never }
      budget?: never
    })
  | (Pick<ParameterOverrides, 'sendParameters' | 'offEnabled'> & {
      shape: { type: 'chat-template'; flag: 'enable_thinking' | 'thinking' }
      auto?: Exclude<AutoOverride, { mode: 'effort' }>
      levels?: []
      effortMap?: Partial<Record<ConcreteEffort, never>>
      budget?: never
    })
type NativeModeOverrides = Omit<ParameterOverrides, 'auto'> & {
  auto?: Exclude<AutoOverride, { mode: 'effort' }>
}
type NativeBudgetOverride = NativeModeOverrides & {
  shape: { type: 'budget'; flag?: never }
}
type AnthropicReasoningOverride =
  | ModelReasoningOverride
  | NativeBudgetOverride
  | (Omit<NativeModeOverrides, 'budget'> & {
      shape: { type: 'adaptive'; flag?: never }
      budget?: never
    })
type GeminiReasoningOverride =
  | ModelReasoningOverride
  | NativeBudgetOverride
  | (Omit<NativeModeOverrides, 'budget'> & {
      shape: { type: 'level'; flag?: never }
      budget?: never
    })
type ReasoningOverrides = {
  model?: ModelReasoningOverride
  endpoints?: {
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?: ChatReasoningOverride
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?: AnthropicReasoningOverride
    [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]?: GeminiReasoningOverride
    [ENDPOINT_TYPE.OPENAI_RESPONSES]?: ModelReasoningOverride
    [ENDPOINT_TYPE.OLLAMA_CHAT]?: ModelReasoningOverride
  }
}
```

继承分支有意允许同时配置档位和预算：实际模型控件及端点 wire 决定是否支持其中一种或两种。不能仅为简化类型，就把全部原生 profile 强行放入互斥的强度/预算/开关枚举。相反，已知的显式端点格式可以在静态类型上排除不兼容字段。开关分支中的 `levels: []` 和 `effortMap: {}` 表示明确清除继承的列表/映射；禁止非空值及预算。模型作用域及 Responses/Ollama 没有 shape。Anthropic 只接受 adaptive/budget，Gemini 只接受 level/budget。adaptive 和 level 禁止预算；显式原生 shape 保留 profile 自有的 Auto，禁止强度型 Auto 覆盖。预算分支允许档位到 token 的映射。端点键使用既有常量，不使用 `Record<string, ...>`。

Auto 与 shape 变体采用严格的可辨识联合 schema，每个具有字段关联的端点作用域采用严格分支的联合；独立的 `shape` 联合与不受限参数对象取交集会丢失约束。对禁止出现的已知字段，按需使用 `z.never().optional()`，使推导类型也能拒绝预先声明变量中携带的具体值。每层对象的未知键都必须报错，不静默剥离。`undefined` 视为省略；正确性不依赖全仓启用 `exactOptionalPropertyTypes`。复用 Zod 的[严格对象、可辨识联合与部分枚举 record](https://zod.dev/api)，不新增通用校验框架。

| 边界 | 接受的表示 | 必须保证 |
| --- | --- | --- |
| 存储意图 / 创建 | `ReasoningOverrides`；仅最外层列/创建字段允许 null | 存储作用域内无重置标记；不包含 summary、wire 操作或派生可选项 |
| 更新 / 草稿预览 | 独立的 `ReasoningOverridesPatch` schema | 省略表示保留；字段/作用域 `null` 表示重置；原子联合值必须完整；shape 约束仍与端点关联 |
| 合并当前数据后 | 校验后的有效控件或字段问题 | 持久化或执行前检查模型/profile/adapter 兼容性及所有依赖数据的关系 |
| 编码器输入 | resolver 生成的既有 main 专属 `ResolvedReasoningInvocation` | 不接受原始覆盖 DTO 或预览 JSON 作为可执行输入；运行轮次中的解析结果只读 |

只在支持的字段/作用域层定义 patch，不使用 `DeepPartial`，也不直接复用 `CreateModelSchema.partial()`。在既有模型更新 schema 中接入专门的 reasoning patch schema。`shape: null` 或省略 shape 时，新的有效 shape 取决于当前存储/注册表数据，因此先解析 patch，再应用到最新行，最后解析并校验完整存储结果。patch 显式选择 Chat-template 时，只允许同时携带空值或重置形式的档位/映射，以及预算重置；同时携带非空档位或非 null 预算必须失败。一次 patch 中切换格式并清除不兼容字段是合法操作。同样，切换到原生 adaptive/level 时允许重置预算；预算 shape 允许重置 Auto，但拒绝显式强度型 Auto。端点专属 patch schema 在合并前就拒绝跨协议格式。`auto.effort`、`budget.min` 或映射项等原子值内部不允许 null。继承字段是否兼容只能在合并后判断；独立编辑保留既有逐字段并发契约。

schema 校验使用以具体档位枚举为键的部分 record、不重复的档位数组，以及有限、非负的安全整数 token 数。预算区间、默认/各档位值边界、映射链/循环在所属值上校验。继承后再检查映射/Auto 目标与预算键是否属于有效档位、Off/Auto 操作是否存在、profile 硬限制、生效端点/adapter 的传递能力，以及最终输出 token 约束。这些是运行时事实，TypeScript 断言或枚举本身无法证明。

从 SQLite 读取的 JSON、导入配置、DataApi 请求和 IPC 预览草稿均须通过对应 schema；数据库 JSON 类型标注不等于校验。无效显式设置返回字段问题并阻止受影响的保存/预览/发送，不通过断言、丢弃或回退默认值绕过。renderer 草稿可以不完整；预览结果用成功/问题可辨识联合表示，仅将成功结果收窄为有效投影。不把诊断、来源或可执行操作与用户意图一起持久化。本改动不重写旧助手选择格式或注册表 wire schema。

### 单一有效配置与单一调用计划

根据实际提供商行、模型行、出站端点和 adapter 解析。每个可配置字段按以下优先级生效：

1. 用户端点覆盖。
2. 用户模型覆盖。
3. 注册表提供商/模型端点契约。
4. 既有模型元数据与提供商端点/profile 默认值。

最后一层回退复用既有注册表/基础模型/自定义模型推断顺序，不抹去未入 catalog 模型的推断能力。显式数组/映射整组替换，不做并集。选择 shape 后整组替换继承的 wire 程序，防止旧 shape 操作泄漏到新请求体。没有显式 shape 时，保留既有厂商 wire 行为和 Responses summary 设置。summary 兼容性继续由现有端点设置管理，不在此重复配置。

resolver 输出能力、有效 format/dialect、模式可用性、配置来源，以及仅 main 可见的编译后 wire profile。renderer 只接收有效控件和安全的请求片段预览，不接收可执行操作。`selectableEfforts` 保持派生且只读。未知兼容格式类型或开关字段名绝不能静默回退到另一种编码。

```mermaid
flowchart LR
  R[Registry defaults] --> C[Effective configuration]
  U[Provider/model/endpoint override] --> C
  E[Actual endpoint and adapter] --> C
  C --> UI[Controls and preview]
  C --> I[Resolve invocation]
  S[Requested selection or Gateway budget] --> I
  I --> A[Adapter encoding]
  A --> H[Final HTTP body]
```

排队轮次实际启动时解析当前配置，并为该次执行冻结有效调用计划；保存设置不改变正在运行的流。新轮次和重新生成的请求重新解析。保留入队时的用户选择；配置变化不重写队列项。返回实际执行的选择及调整原因，使 UI 能展示入队后的调整。UI 和发送路径对同一有效投影调用同一归一化逻辑；过期预览不能绕过发送前校验。

具体选择的解析顺序为：显式单步映射 → 精确匹配支持档位 → 既有最近支持具体档位 → 没有具体档位时使用 Default。保留既有距离相同时的选择规则。Default、Off、Auto 绝不参与距离映射。不可用的 Off/Auto 收敛为 Default，并给出明确调整原因，而不是变为具体档位。Default 使用所选 profile 的默认操作或省略语义，绝不表示“选择最高档”。纯开关配置继续保持纯开关。

收敛对所有已存助手、智能体、消息和端点选择只读。保存的 `max` 可以在受限端点展示/发送为 `xhigh`，回到不受限端点时恢复为 `max`。用户显式选择仍使用现有持久化契约。

对于预算型 profile，已配置的 `byLevel` 项优先于既有档位到预算转换。原生 Auto 使用固定 profile 语义；静态 Auto 预算先取 `budget.default`，再取兼容的既有 profile 回退值。显式 limits 约束生成的预算。确定最终输出 token 上限后，再应用 profile 对输出 token 的关系限制，并在预览/结果中显示裁剪。存在生效覆盖时，合法区间为空应在 HTTP 前失败，而不是静默关闭推理。Gateway 数值预算保持数值输入，只校验/裁剪一次，不通过近似强度档位往返转换。首版编辑器配置各档位预算，不给每个输入框另加无关的自由预算字段。

### 继承 profile 与有限的兼容格式覆盖

不把每个 wire 变体都变成公开 shape。既有 `ReasoningFormatType`、模型 dialect 和提供商特定 wire 已负责选择原生编码。`reasoningProfiles.ts` 中 OpenAI Chat 与 Responses 共用 `genericEffort()`，由 adapter 选择不同的 HTTP 字段。Anthropic 的常开与 between-tools profile 调整的是默认/Off 行为，并非应当独立选择的请求格式。复用这些归属，取消包含十二项的通用 `ReasoningShapeId` 分类。

| 既有变体 | 归并方式与归属 | 首版用户控制 |
| --- | --- | --- |
| OpenAI Chat / Responses | 共用强度配置；所选端点/adapter 管理 `reasoning_effort`、`reasoning.effort` 的区别与 summary 传递 | 档位、映射、支持的模式；无原生 shape 选择器 |
| OpenRouter 嵌套 effort | 继承注册表现有 Chat wire；字段与 Responses 同名不代表两者传输可互换 | 可选下方 Chat 兼容格式覆盖 |
| Anthropic adaptive / 常开 / between-tools / budget | 默认继承；允许覆盖 adaptive/budget，adaptive 模式细节仍保留在内部 | 高级 adaptive/budget 选择及适用的档位/预算和模式 |
| Gemini level / budget | 默认继承；允许覆盖 level/budget，保留不同 wire 语义 | 高级 level/budget 选择及适用的档位/预算和模式 |
| Ollama 布尔值 / 档位 | 保留既有端点的 `think` 契约 | 支持的档位与模式；无 shape 选择器 |
| Chat-template 布尔开关 | 一个兼容格式入口，必须从受限集合中明确选择字段 | 仅 Chat 的高级覆盖；绝不猜测字段 |

默认使用**跟随接口**，即继承实际注册表/模型契约，包括自定义厂商 wire；它不是需要存储的 shape，也不表示强制采用标准编码。强度、预算、开关描述有效 profile 提供哪些控件，不是可以自由组合的新序列化器或通用模式切换器。Off、Auto、默认发送行为、include-thoughts、summary 和厂商档位转换仍由代码管理。既有结构化字段可以限制支持的模式，但不能虚构缺失的操作。

Chat Completions、Anthropic Messages 和 Gemini Generate Content 在 adapter 传递能力经过验证时提供高级**兼容请求格式**控件。每个端点只提供下表中属于自己的选项：Chat 三种、Anthropic 两种、Gemini 两种，另加“跟随接口”。这些端点专属原子联合类型在 provider-registry 中编译为既有受限 wire 操作，不是可执行 descriptor：

| 兼容格式选项 | 存储的 `shape` | 最终 HTTP reasoning 片段 |
| --- | --- | --- |
| Chat：顶层 effort | `{"type":"flat-effort"}` | `reasoning_effort` |
| Chat：嵌套 effort | `{"type":"nested-effort"}` | Chat Completions 中的 `reasoning.effort`，使用既有 OpenRouter 风格强度/模式映射 |
| Chat：template 开关 | `{"type":"chat-template","flag":"enable_thinking"}` 或 `{"type":"chat-template","flag":"thinking"}` | 仅发送 `chat_template_kwargs` 下所选的布尔字段；无具体档位 |
| Anthropic：adaptive | `{"type":"adaptive"}` | `thinking.type=adaptive` 与 `output_config.effort`；适用既有 adaptive 默认/Off 策略 |
| Anthropic：budget | `{"type":"budget"}` | `thinking.type=enabled` 与 `thinking.budget_tokens` |
| Gemini：level | `{"type":"level"}` | `generationConfig.thinkingConfig.thinkingLevel`；保留既有 include-thoughts 行为 |
| Gemini：budget | `{"type":"budget"}` | `generationConfig.thinkingConfig.thinkingBudget`；绝不同时发送 thinking level |

三个 Chat 选项中的 template 选项包含两个必须明确选择的字段变体。两种布尔字段不是别名。前两个复用既有强度 profile 语义：Off 为 `none`，Auto 为其配置的强度；模式是否可用仍受有效能力配置约束。开关复用 Off=`false`、Auto=`true`、Default 省略。切换格式时整组替换 reasoning wire；不兼容的显式档位、预算或模式需要在保存前修正，不静默转换。

原生格式覆盖显式优先于该模型/端点推断出的 dialect，使自定义模型和中转服务能够修正不匹配的推断。仅配置 `budget` 不会切换格式。显式选择 Anthropic adaptive 时，如果模型策略选择了既有 adaptive-always 或 adaptive-between-tools 变体，就复用该变体；否则使用标准 adaptive profile。这些变体不成为公开 shape ID。切换到 budget 时整组使用预算 profile，不复制 adaptive 的默认/Off 操作；切回时重新解析适用的 adaptive 策略。不兼容的显式模式设置应报错，不能虚构 Off 操作。

原生 Auto 仍由 profile 管理：Anthropic adaptive 使用 adaptive，Anthropic budget 使用配置的/默认 token 预算，Gemini level 使用原生 Auto，Gemini budget 使用代码管理的动态哨兵值。相同的 `budget` shape 名称由所属端点限定，不表示 HTTP 编码可以互换。Responses 和 Ollama 保留既有端点编码，不新增 shape 选择器，仍接受支持的参数覆盖。缺失的内部模式变体仍需修正注册表；手动选择格式不是任意厂商模式编辑器。

选择器只提供 adapter 能传递请求体的选项。修改兼容格式不改变 URL、凭据、协议或 adapter 家族，也不根据提供商名称或主机名推断适用性。不兼容的选择在保存/发送前失败；必须先修复上游 adapter 才能宣称新增支持。覆盖由 main 边界编译，UI 组件绝不重建 wire 程序。

不增加自由文本厂商枚举、JSONPath、任意键值编辑器、表达式、请求模板或新的执行语言。新增提供商变体通常扩展注册表管理的 profile；新增内部 profile 不自动增加公开选择器选项。

能使用原生 SDK provider options 时直接复用；其它情况复用现有具体 compatible-provider namespace/body 路径。[AI SDK 的 compatible-provider 接口](https://ai-sdk.dev/providers/openai-compatible-providers) 已支持提供商特定请求字段。SDK options 不等于最终 HTTP JSON；必须捕获七个端点专属格式选项、两种开关字段以及代表性继承 profile 的出站请求体。编辑器归并必须保留 HTTP 边界上不同的协议与模式行为。

### 运行时路径与参数冲突

AI SDK 聊天与 Gateway 出站使用同一有效 resolver 和调用计划。Gateway 入站字段先归一化一次，再按目标编码；传入的 Anthropic/OpenAI 字段不得在目标归一化后重新覆盖结果。原生 Gateway 快速路径无法保留生效覆盖时，必须调整或停止走该旁路。Pi 和 Claude Code 通过 Gateway 遵守有效 profile。SDK 直连路径只能应用能够忠实表达的覆盖；不支持的生效覆盖必须在 HTTP 前明确失败，并给出可操作的路由说明，不得静默省略或自动改路由。没有覆盖的路径保留既有行为。

生效覆盖指当前作用域至少有一个显式字段参与解析，即使该值等于继承值。存在生效覆盖时，resolver 拥有 reasoning 字段。既有助手 `customParameters` 或原始 `callOverrides` 与生成片段冲突时，必须在本地报配置错误，指出字段和来源；不能静默赢得或输掉合并。等价值可以接受，无关参数保留既有优先级。检查原生 provider options 和兼容请求体中的已知 reasoning 别名，包括会替换片段的父对象。没有生效覆盖时，保留现有自定义参数契约。这是明确的兼容性边界，不是全局删除自定义参数。

adapter 不得静默重新解释或丢弃已支持的配置档位。部署返回的 HTTP 拒绝仍是提供商错误，保留原始状态和接受值信息；不得修改配置或触发自动重试。端点/工具适用性继续由既有协议 resolver 独立校验。

### 编辑、预览与诊断

在现有模型编辑器中，使用 `@cherrystudio/ui` 添加本地化 reasoning 区域。默认“继承”，展示有效控件及来源，仅在需要时展开端点级设置。能力配置与会话选择的强度保持分离。提供逐字段继承、端点重置和整体重置，不保存注册表默认值快照。

常规编辑器提供具体档位多选、支持的 Off/Auto 开关、单步档位映射，以及仅在有效 profile 支持预算时展示的预算字段。格式覆盖收进所选端点的高级设置：Chat 提供三种，Anthropic 提供 adaptive/budget，Gemini 提供 level/budget，分别加“跟随接口”。仅 Chat-template 展示开关字段选择器。Responses/Ollama 编码和原生内部模式变体仍作为只读详情，绝不列成通用十二项菜单。对每个已启用端点校验组合配置；端点覆盖可以使模型级设置兼容。端点/adapter 配置改变时重新校验，将无效的保留设置明确展示，而不是删除。保存不支持的兼容格式时，必须指出不兼容的端点/adapter。

只读预览接收一个示例选择和输出上限，展示有效选择、调整原因、来源、端点，以及预期的 reasoning 专属请求体片段。预览在本地执行，不向提供商发请求。例如，保存的 `max` 配合 `xhigh` 上限，预览为 `xhigh` 和 `{"reasoning_effort":"xhigh"}`；稀疏 `low/high/max` 列表绝不预览 `medium`。

草稿预览通过 IpcApi 能力路由在 main 中计算，schema 放在 `src/shared/ipc/`；预览不伪装成 DataApi 资源。输入包含模型身份、尚未保存的类型化覆盖 patch、所选端点、示例选择和输出上限。基于当前数据解析，不持久化草稿，只返回安全投影。无效草稿返回字段级校验结果。持久化模型 CRUD 仍归 DataApi。

使用 `loggerService` 记录与请求关联的安全 reasoning 轨迹：请求选择、有效选择/预算、有效 format/dialect 及兼容格式覆盖、端点类型、adapter、生效配置来源，以及编码后的 reasoning 字段名和值。排除凭据、提示词、用户 URL 和无关请求内容。预览/轨迹描述应用编码，不证明服务端接受。证据必须能区分请求的 `low` 与编码后的 `none`；提供商原始错误另行保留。

### 交付与文档影响

在获批 AC 具备实际证据前，本文保持 proposed。按顺序实施：类型化持久化与 resolver；最终编码与运行时集成；编辑器与跨窗口行为。任何一层都不能开放请求路径会忽略的可编辑配置。不得因 UI 或 Spec 存在而标记 issue 已修复。现有不兼容部署在配置前仍可能失败，显式设置也不保证远端接受。

实施时同步更新当前参考文档 [reasoning control architecture](../../../../packages/provider-registry/docs/reasoning-control.md)，包括其现有的模型编辑器非目标、“wire 不进入 SQLite”边界、自定义参数优先级和运行时路由。提案改变编辑器非目标，同时保留持久化中禁止可执行 wire descriptor 的规则。本次仅设计，当前参考文档继续描述现状。

## 考虑过的替代方案

- 复用推断 `reasoning` 保存用户编辑：不采用，因为刷新/reconcile 无法区分推断事实与显式意图。独立 nullable 列保留该边界。
- 全局限制模型，或只为官方预设恢复档位：不采用，因为预设和主机身份都不能确定实际服务契约，并会使合法端点失去能力。
- 保存可独立编辑的 `selectableEfforts`、合并档位列表，或仅配置最高档：不采用，因为会再次形成冲突真相，也无法表达稀疏集合。
- 持久化完整 wire descriptor 或接受任意模板：不采用，改用受限的端点专属格式选项、继承默认值、既有 adapter 机制和类型化参数。
- 暴露全部十二种 wire 变体，或归并成可自由选择的强度/预算/开关切换：不采用，因为协议已确定大部分编码，而预算、模式和字段名差异不能抹去。只开放有实际意义的端点专属格式选择，模型特定模式变体保留在内部。隐藏高级控件不应成为 schema 禁止修正原生格式的理由。
- 用一个全可选 DTO 同时表示持久化、patch、预览和执行：不采用，因为会允许重置标记混入数据、孤立 Auto 目标，以及不兼容的 shape/参数组合。改用严格 schema 推导的变体、明确的 patch 边界，以及继承后的运行时校验。
- 收敛时重写保存的选择，或重置时保存默认值快照：不采用，因为端点局部变化会抹去选择并停止后续继承。
- 静默允许自定义参数覆盖 reasoning 配置、静默丢弃这些参数，或自动重试 400：不采用，因为都会隐藏有效请求，或在缺乏可评审结果的情况下改变用户意图。

## 验收标准

- AC1 — 支持 max 的 Luna 端点在无覆盖及显式配置 max 后均保留 max，行为不依赖 OpenAI 预设绑定；不全局削减 catalog 默认值。 (verification: registry unit + main resolver + captured HTTP; owner: registry and AI SDK integration)
- AC2 — 对限制到 xhigh 的端点，保存的 max 在 Chat 和 Responses 中均展示并发送为 xhigh，覆盖绑定及未绑定预设情况；稀疏 low/high/max 配置绝不发送被排除档位。 (verification: renderer + captured HTTP; owner: model controls and AI SDK integration)
- AC3 — 字段优先级、原子列表/映射替换、作用域 patch 和重置隔离提供商/模型/端点设置；收敛从不重写保存的选择，返回后恢复 max。并发的不同字段编辑均保留。 (verification: resolver unit + file-backed database + renderer; owner: ModelService and model controls)
- AC4 — 七个端点专属格式选项（含两种 Chat-template 字段）均通过支持的 AI SDK/Gateway 路径生成规定的最终 HTTP 请求体，不残留旧 shape 字段；继承的原生 profile 保留端点编码及模型特定的默认/Off/预算行为；不支持的端点/adapter/SDK 直连组合在 HTTP 前失败，不能忽略覆盖。 (verification: adapter HTTP capture + Pi/Claude route integration; owner: AI runtime integrations)
- AC5 — 覆盖经读取、catalog 刷新、reconcile 和重启后保留；重置恢复继承。追加迁移保留已有用户行，并将覆盖初始化为 null。 (verification: migrate-forward with setupTestDatabase + Electron restart; owner: model persistence)
- AC6 — Default/Off/Auto、纯开关 profile、空档位、禁止发送、minimal/ultra 和最近档位距离相同时的选择保持不同语义；模式从不变成具体档位或映射目标。 (verification: resolver/serializer unit + renderer + captured HTTP; owner: reasoning controls)
- AC7 — 未配置覆盖的模型保留注册表候选、自定义参数优先级、厂商 profile、Responses summary 行为及既有路径；推断元数据从不提升为用户意图。 (verification: focused model-read + HTTP regressions; owner: registry and runtime integration)
- AC8 — 编辑器的来源展示、端点目标、校验、重置和预览在保存及端点变化后与执行一致；不存在可写的 selectableEfforts 副本。高级设置提供 Chat 三种、Anthropic adaptive/budget、Gemini level/budget，均可继承。模型作用域及 Responses/Ollama 拒绝 shape 覆盖；不提供跨协议 shape 和 adaptive 内部模式。 (verification: DataApi + renderer + Electron; owner: model editor)
- AC9 — 显式档位映射为单步，目标属于允许的具体档位；无效映射失败，请求 low 绝不变成 none，预览/轨迹能区分请求意图和编码字段。 (verification: schema + resolver + HTTP capture; owner: reasoning resolver)
- AC10 — 预算 limits 和各档位值经持久化保留，只编码一次，遵守最终输出上限，保留 Gateway 数值输入，并在存在生效覆盖时对不可能满足的区间于 HTTP 前报错。 (verification: database + serializer + HTTP boundary cases; owner: reasoning and Gateway)
- AC11 — 存在生效覆盖时拒绝冲突的原始 reasoning 参数，等价值和无关自定义参数仍合法，Gateway/原生快速路径无法绕过有效计划。 (verification: custom-parameter + Gateway HTTP integration; owner: AI SDK params and Gateway)
- AC12 — 队列选择保持不变，执行使用轮次开始时的配置，正在运行的请求保持冻结，诊断保留安全配置来源及提供商错误，不自动重试或写配置。 (verification: queue/runtime integration + diagnostic redaction; owner: runtime and diagnostics)
- AC13 — 类型检查样例拒绝模型作用域/Responses/Ollama shape 覆盖、跨协议格式、原生 adaptive/level 携带预算、显式原生格式携带强度型 Auto、不完整/未知 shape 字段、开关携带具体档位/预算/映射、档位映射含模式值，以及 disabled/profile Auto 携带 effort；严格 schema 拒绝相同 JSON，并拒绝未知键、内部重置标记和无效数值。合法的局部重置及原子切换 shape/清除字段 patch 成功；合并后无效的继承目标失败且不丢数据，同时合法原生档位/预算组合仍可表达。 (verification: focused TypeScript fixtures + schema cases + file-backed patch/resolver tests; owner: shared model schemas and ModelService)

## 风险

- 配置描述用户意图，不代表发现了实际能力；正确的本地预览仍可能被远端拒绝。官方文档与某次观测响应也可能不一致。
- 某些 adapter 会丢弃或转换 reasoning options，智能体 SDK 直连路径也可能缺少相应控制能力。开放支持前必须有最终 HTTP 捕获和明确的路由校验证据。
- 既有自定义参数可能与新增覆盖冲突。必须标明准确来源和字段，使用户能删除重复配置；绝不静默改变无关请求。
- 修改兼容格式可能使模式、预算或端点设置失效。完整配置校验和显式重置防止切换后残留旧片段。原生覆盖可以修正格式推断，但缺失的内部模型模式策略仍依赖注册表/模型元数据修正；格式选择本身不能证明远端支持。
- catalog 变化和排队执行可能改变投影选择。保留存储意图、冻结每个运行中的调用，并报告调整，不写回选择。
- 本文对先前提案作出实质修订，按 proposed-note 工作流必须在生成的 Spec head 获得 Approval 后才能实施；此前的批准或文档检查通过不代表运行时验收。
