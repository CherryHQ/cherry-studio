# Agent Note: 服务商搜索别名

Status: proposed

[English](2027-01-01-provider-search-aliases.md) | 中文

## 问题

大陆阿里云服务商预设已从「阿里云百炼」更名为「千问 AI 平台」（#19811、#23704）。显示名中不再包含用户熟悉的名称（`阿里云百炼`、`Bailian`、`Model Studio`、`通义千问`、`DashScope`、`灵积`），而服务商搜索只匹配当前语言的显示名和 provider id。用户输入旧名、英文品牌名、公司名或模型系列名时搜不到结果。

本 Spec 定义精选别名策略、别名表数据和各个服务商搜索入口的别名接入。空白/标点归一化与共享的服务商选择器 matcher 属于另一份 bug-fix PR；ModelSelector 与本地 Agent 模型分组保留既有模型评分器。本 Spec 只定义别名词条及别名在哪里被搜索。

## 现状与证据

- `provider.dashscope` 在 [zh-cn.json](../../../../src/renderer/i18n/locales/zh-cn.json) 中是 `千问 AI 平台`，在 [en-us.json](../../../../src/renderer/i18n/locales/en-us.json) 中是 `Qianwen AI platform - CN`，在 [zh-tw.json](../../../../src/renderer/i18n/locales/zh-tw.json) 中是 `千問 AI 平台`。PR #19811 最初加了「（原阿里云百炼）」，PR #23704 又移除了后缀。
- `src/renderer/utils/providerSearch.ts`（由前置归一化修复引入）对 canonical 预设拼 `${label} ${provider.id}`，对其他行拼 `${provider.id} ${provider.name}`；[providerDisplay.ts](../../../../src/renderer/pages/settings/ProviderSettings/utils/providerDisplay.ts) re-export 这些 helper。canonical 搜索没有包含 catalog 的 `provider.name`，整个仓库也没有任何别名来源。
- 服务商搜索入口包括 ProviderList 与 MinimalModelConnection（通过 `matchKeywordsInProvider`）、[ProviderLogoPicker.tsx](../../../../src/renderer/components/ProviderLogoPicker.tsx)、[ProviderEditorDrawer.tsx](../../../../src/renderer/pages/settings/ProviderSettings/ProviderList/ProviderEditorDrawer.tsx) 的 `PresetInstancePicker`、[RulesConfigTab.tsx](../../../../src/renderer/pages/settings/ToolSettings/RedactionSettings/RulesConfigTab.tsx) 的 Redaction Exemptions 服务商选择器、[useModelSelectorData.ts](../../../../src/renderer/components/ModelSelector/useModelSelectorData.ts) 以及 [groupLocalAgentModels.ts](../../../../src/renderer/components/localAgent/groupLocalAgentModels.ts)。
- 设置全局搜索只索引 `settingsMenu` 与静态 `*.search.ts` 条目（[aggregate.ts](../../../../src/renderer/pages/settings/settingsSearch/aggregate.ts)、[provider.search.ts](../../../../src/renderer/pages/settings/ProviderSettings/provider.search.ts)）。它从不加载 provider；[searchEngine.ts](../../../../src/renderer/pages/settings/settingsSearch/searchEngine.ts) 的跨语言 `tEn` 和 alias 分层只对已索引设置行打分。
- `SystemProviderId` 不包含 CLI-only id `claude-code`、`openai-codex`、`grok-cli`（[generate-system-provider-ids.ts](../../../../scripts/generate-system-provider-ids.ts)、[systemProviderId.ts](../../../../src/shared/utils/systemProviderId.ts)）。`Provider.presetProviderId` 是任意字符串，现有测试使用过 `__proto__`，所以普通对象查表需要 own-property 守卫。
- [qwen-token-plan.ts](../../../../packages/provider-registry/src/providers/qwen-token-plan.ts) 当前声明 `presetProviderId: 'qwencloud'`。未合并分支 `origin/fix/29672-qwen-token-plan-instance-preset`（提交 `29d12b3dd8`）会移除它并新增升级 seeder。它的 metadata 指向 `bailian.console.aliyun.com/.../token-plan` 和 `help.aliyun.com/zh/model-studio/token-plan-*`；PR #23261 记录厂商为 Alibaba Cloud Model Studio。
- `dashscope` 的 metadata 指向 `qianwenai.com`；`qwencloud` 的 metadata 指向 `qwencloud.com`（[dashscope.ts](../../../../packages/provider-registry/src/providers/dashscope.ts)、[qwencloud.ts](../../../../packages/provider-registry/src/providers/qwencloud.ts)）。阿里云于 2026-05-20 发布国内官网「千问云」 `qianwenai.com`；海外对应平台是 Qwen Cloud。
- [服务商快速参考](../../../../docs/website/content/pre-basic/providers/quick-reference.md)与各服务商文档使用了一些当前搜索搜不到的常见名称：`Moonshot AI (Kimi)`、`硅基流动` / SiliconCloud、`火山引擎` / 豆包、`ZhiPu` / GLM、`Baidu Cloud (文心一言)`、`腾讯云` TokenHub 等。
- 前置的归一化 bug fix 由单独的 implemented `bug-fix` note 记录。它引入供后续别名接入使用的共享服务商 matcher，但不定义别名。

## 限界上下文与领域模型

| 术语 | 含义 |
| --- | --- |
| 服务商身份 | 持久化的 `id` 与可选 `presetProviderId`、registry catalog 的 `name`，以及通过 `providerKeyMap` 解析的当前语言显示名。 |
| 精选别名 | 用户会输入、但不属于当前显示名的旧名、品牌名、产品名、公司名或模型系列名。别名是全局的：同一张表在所有 UI 语言下生效。 |
| 别名继承 | 自有精选条目对其 id 具有权威性。没有自有精选条目的派生或复制 id 还会合并 `presetProviderId` 的别名，因此 UUID 复制实例继承预设别名，而独立精选变体只使用自己的别名。 |
| 服务商搜索文本 | 仅存在于 renderer 的搜索串，由当前显示名、id、catalog 名和精选别名拼接而成，从不持久化。 |
| 服务商搜索入口 | 参与选择服务商的入口：服务商列表、最小连接框、图标选择器、预设实例选择器、Redaction Exemptions 服务商选择器、ModelSelector 的 provider 字段与动作、本地 Agent 模型分组。 |

别名是精选关键词，不是自动导入的其他语言 label。全局别名策略与仓库现有的设置搜索 aliases / `tEn` alias 层一致，也与 Android 设置 `keywords`、Apple `kMDItemKeywords`、Raycast `keywords` 一样，都是在用户确实会输入的地方显式维护关键词。

## 所有权与边界

| 所有者 | 职责 |
| --- | --- |
| 新增 `src/renderer/utils/providerAliases.ts` | 精选别名表与 `getProviderSearchAliases`：自有精选条目具有权威性，只有无自有条目的派生 id 才合并 `presetProviderId`；稳定去重与 own-property 守卫防止 `__proto__`/`constructor`/未知/空 id；键类型包含 `SystemProviderId` 及需要别名的 CLI-only id。 |
| `src/renderer/utils/providerSearch.ts`（来自前置归一化修复） | 拥有归一化服务商选择器 matcher（`normalizeProviderSearchText`、`matchesProviderKeywords`、`matchesProviderQuery`）与服务商搜索文本/匹配 helper（`getProviderSearchString`、`matchKeywordsInProvider`、`matchPresetInstanceSearch`）；别名层扩展 `getProviderSearchString` 以追加 catalog `provider.name` 与别名。 |
| `providerDisplay.ts` | 为 ProviderSettings 调用方 re-export 服务商搜索 helper，并拥有 `getFancyProviderName`、`isProviderPresetInstanceSource` 等显示/预设 helper。 |
| 服务商选择器 | ProviderList、MinimalModelConnection、PresetInstancePicker 与 Redaction Exemptions 服务商选择器使用共享的归一化服务商 matcher；ProviderLogoPicker 与 Redaction 选择器直接 import `providerSearch.ts`。`ProviderLogoPicker` 只有图标 key；`bailian`、`qwen` 等非 system key 不继承服务商别名。 |
| `src/renderer/utils/model/search.ts` | 未改动的模型评分器（`getSearchMatchScore`），供 ModelSelector 的 provider 字段/动作与 `groupLocalAgentModels` 使用；保留字面标点语义且无 NFKC（带标点关键词跳过 flexible matching），别名接入只新增 weight-2 别名字段。 |
| 不变的所有者 | 显示名、i18n locale、provider-registry schema/data、端点/图标、持久化数据与设置全局搜索。 |

## 不变量

1. 别名是全局、精选、隐藏的。别名解析可以选中服务商，但绝不改变显示名。
2. 别名查找将精选服务商 id 视为权威，仅无自有精选条目的 id 才合并 `presetProviderId`；保持首次出现顺序、去重，并对未知、空、`__proto__`、`constructor` 键返回空。
3. canonical 服务商搜索包含 catalog 的 `provider.name` 与别名；non-canonical 保留 id 与 name 并追加别名。
4. `dashscope` 拥有百炼/DashScope/千问云系旧名；`qwencloud` 不匹配 `阿里云百炼` 或 `百炼`；`qwen-token-plan` 显式保留其产品别名，不依赖 `presetProviderId`。独立精选变体只保留自己的别名条目：`zai` 不继承 `zhipu` 的 `BigModel`/`智谱AI`，`minimax-global` 不继承 `minimax` 的 `MiniMax CN`/`MiniMax 国内版`。
5. 服务商选择器入口的别名命中使用前置 bug fix 引入的共享 `providerSearch.ts` matcher，且不会削弱其原始、拼音或归一化规则。ModelSelector 与本地 Agent 的别名匹配使用未改动的 `getSearchMatchScore` 模型评分器，仅新增 weight-2 别名字段，保留字面标点语义与无 NFKC 边界。
6. 设置全局搜索继续按设计不包含 provider 实体。显示名、locale catalog、provider registry schema/data、端点、图标或持久化数据都不变。
7. ProviderLogoPicker 非 system 图标 key 继续不在别名覆盖内；这是有测试覆盖的明确例外。

## 生命周期、故障与恢复

别名数据是静态 renderer 数据与纯查找函数，没有持久化、迁移、网络调用或后台生命周期。

| 事件 | 结果 |
| --- | --- |
| 别名条目缺失或被回滚 | 服务商仍能按当前显示名、id 和 catalog 名搜索；连接性与凭据不受影响。 |
| `presetProviderId` 缺失或未知 | 只应用 id 别名；不会发生原型查找。 |
| 复制没有自有精选条目的预设实例 | 通过 `presetProviderId` 继承预设别名。 |
| 独立精选服务商变体 | 只使用自己的精选别名条目（例如 `zai` 与 `minimax-global`），不从 `presetProviderId` 继承区域别名。 |
| `qwen-token-plan` 失去 `presetProviderId` | 显式的通义/千问系与百炼系别名仍然生效；它变成 canonical，搜索串仍含显示名、id、name 与别名。 |
| ProviderLogoPicker 非 system 图标 key | 只匹配原始图标 key 与它的 label，不应用服务商别名。 |
| 前置归一化 bug fix 不存在 | 服务商选择器入口会失去共享 `providerSearch.ts` matcher 与归一化服务商搜索文本；别名层堆叠在前置修复之上，不重复其归一化逻辑。ModelSelector 与本地 Agent 的别名字段使用既有模型评分器，不依赖该修复。 |
| 回滚 | 回退别名提交即可恢复原搜索词，无需清理数据。 |

## 可证伪假设与重审条件

- 用户确实会在两种 UI 语言下输入旧名、英文名、公司名或模型系列名；应根据使用情况或误报报告裁减 `GPT`、`Google` 或母公司名等宽泛别名。
- 精选专有名词别名足够具体，不会在跨语言时产生噪音。如果某别名导致误报，增加可选 locale 限定或移除它，而不是自动索引 locale catalog。
- 将 catalog 的 `provider.name` 加入 canonical 搜索是安全且有帮助的；如果 registry 名称变化或与用户文本冲突需重审。
- 在 ModelSelector 中匹配全部服务商别名是可接受的，只要搜索态按各组最强 `getSearchMatchScore` 结果排序匹配的 provider/display group，并在同分时保留原顺序；如果搜 `qwen` 或 `通义` 仍带出不想要的别名服务商模型，再重审。
- 服务商实体继续不在设置全局搜索内；只有当产品明确要求实体搜索时才重审。
- `千问云` 属于大陆 `qianwenai.com` 平台（`dashscope`），不属于 `qwencloud`；只有官方命名变化才重审。
- `qwen-token-plan` 的百炼系别名反映其 metadata 对百炼/Model Studio 的链接；如果产品将其命名与百炼分离，需重审。

## 考虑过的替代方案

- **恢复 `阿里云百炼` 显示名或加旧品牌后缀。** 这会回退 #23704，并与当前 `qianwenai.com` 端点、metadata 与文档冲突。
- **把别名放进 provider-registry schema/data。** Registry 数据是生成物，CI 双向校验源同步，且是 main/远程 wire 契约；别名只是 renderer 搜索 UX。
- **自动索引所有语言的 label。** 这会把过期的翻译当成搜索噪音，也不是主流惯例。跨语言查找靠显式关键词/别名，例如 Android `keywords`、Apple `kMDItemKeywords`、VS Code 原始英文命令名。
- **按 UI locale 隔离别名（例如仅 zh UI 匹配灵积）。** UI 语言不等于用户语言能力；双语用户和仓库设置搜索 aliases / `tEn` 先例都支持全局精选别名。今后若某词确实有问题，可再加 locale 限定。
- **把服务商加入设置全局搜索索引。** 该搜索有意只索引设置行并要求静态 DOM anchor；服务商实体是数据而非设置行。
- **给 ProviderLogoPicker 非 system 图标 key 映射服务商别名。** 这是图标选择器的边缘问题；先记录并测试该限制，等有用户反馈再处理。
- **为每个母公司和模型系列都加别名。** 这会让表膨胀并增加噪音；只收录 provider metadata、文档或产品命名能证实的高置信度名称。
- **把别名策略与数据并入归一化 bug fix。** 归一化是直接的行为修复；别名命名策略和精选表需要独立评审且会持续增长，因此保持为独立 Spec。
- **把别名拆成可继承的预设别名与服务商专属区域别名。** 两类别名及冲突合并规则会为四个 registry 变体增加表结构复杂度；让精选 id 具有权威性可保持单表，同时 UUID 派生实例仍继承 `presetProviderId`。

## 提案

本提案在 Spec PR 当前 head 获得明确人类批准后，作为单个实现 PR 堆叠在前置归一化 bug-fix PR 与本 Spec PR 之上。

新增 `src/renderer/utils/providerAliases.ts`，别名键类型为 `SystemProviderId | 'claude-code' | 'openai-codex' | 'grok-cli'`；`getProviderSearchAliases` 使用 `Object.hasOwn` 守卫，精选 id 具有权威性（仅无自有条目的派生 id 才合并 `presetProviderId`），并稳定去重。

别名数据（全局、精选）：

- `dashscope`：`阿里云百炼`、`阿里雲百煉`、`阿里百炼`、`阿里百煉`、`百炼`、`百煉`、`大模型服务平台百炼`、`大模型服務平台百煉`、`阿里云`、`阿里雲`、`通义千问`、`通義千問`、`通义`、`通義`、`灵积`、`靈積`、`千问云`、`千問雲`、`千问AI平台`、`千問AI平台`、`Bailian`、`Alibaba Cloud`、`Aliyun`、`Model Studio`、`ModelStudio`、`DashScope`、`Qwen`、`Qianwen`、`Qwen AI Platform`、`Qianwen AI Platform`、`Tongyi`、`Tongyi Qianwen`、`Lingji`。
- `qwencloud`：`通义千问`、`通義千問`、`通义`、`通義`。
- `qwen-token-plan`：`通义千问`、`通義千問`、`通义`、`通義`、`千问`、`千問`、`阿里云百炼`、`阿里雲百煉`、`百炼`、`百煉`、`Bailian`。百炼系别名记录该订阅产品的 metadata 归属；通义/千问系显式保留，以防未合并分支移除 `presetProviderId` 后丢失。`千问云`、`千问AI平台` 等平台级别名只留在 `dashscope`。
- 其他有文档依据的别名：`silicon`（`SiliconFlow`、`SiliconCloud`、`硅基流动`）；`moonshot`（`Kimi`、`Moonshot AI`、`月之暗面`）；`moonshot-global`（`Kimi`、`Moonshot AI`、`月之暗面`、`月之暗面海外版`）；`zhipu`（`智谱`、`智谱AI`、`BigModel`、`GLM`、`ZhiPu`）；`zai`（`智谱`、`智谱国际版`、`Zhipu`、`GLM`）；`doubao`（`豆包`、`火山引擎`、`火山方舟`、`Volcengine`）；`baidu-cloud`（`百度云`、`百度智能云`、`千帆`、`千帆大模型平台`、`Qianfan`、`文心一言`、`ERNIE`）；`tokenhub`（`腾讯云`、`Tencent Cloud`）；`mimo`（`小米`、`小米大模型`、`Xiaomi MiMo`）；`modelscope`（`魔搭`、`魔搭社区`）；`longcat`（`龙猫`、`美团`、`Meituan`、`LongCat AI`）；`deepseek`（`深度求索`）；`minimax`（`MiniMax CN`、`MiniMax 国内版`）；`minimax-global`（`MiniMax 海外版`、`MiniMax Global`）；`anthropic`（`Claude`）；`openai`（`ChatGPT`、`GPT`）；`gemini`（`Google`、`谷歌`、`Google Gemini`）；`vertexai`（`Google Cloud`、`GCP`、`谷歌云`）；`azure-openai`（`Microsoft`、`微软`、`Microsoft Azure`）；`aws-bedrock`（`Amazon`、`亚马逊`）；`grok` 与 `grok-cli`（`xAI`）；`mistral`（`Mistral AI`）；`together`（`Together AI`）；`fireworks`（`Fireworks AI`）；`jina`（`Jina AI`）；`nvidia`（`英伟达`、`NVIDIA NIM`）；`xirang`（`天翼云`、`息壤`、`CTyun`）；`qiniu`（`七牛`、`七牛云`）；`lanyun`（`蓝耘`、`蓝耘科技`）；`stepfun`（`阶跃`、`阶跃星辰`）；`ppio`（`派欧云`、`PPIO 派欧云`）；`baichuan`（`百川`、`百川智能`、`Baichuan AI`）。

接入：

1. `getProviderSearchString` 在 canonical 分支追加 `provider.name` 与 `getProviderSearchAliases(provider)`，在 non-canonical 分支追加别名。
2. `ProviderLogoPicker` 在搜索串中加入 `getProviderSearchAliases(id)`；非 system 图标 key 保持明确限制。
3. `useModelSelectorData.ts` 在模型与动作打分的字段中各加一个服务商别名段 `{ value: aliases.join(' '), weight: 2, allowAbbreviation: false, allowPinyin: true }`，并按 provider 在模型循环外预计算拼接后的别名串。搜索态按各组最强 `getSearchMatchScore` 结果排序匹配的 provider/display group，并在合并 display group 内按分数排序各行，同分与无搜索时保留既有 provider/display group 顺序。`groupLocalAgentModels.ts` 使用 `{ id: model?.providerId, presetProviderId: model?.presetProviderId }` 增加相同别名字段；两个本地 Agent option 构建器（`useLocalAgentModelSelection.ts`，含 selected fallback，以及 `useManagedLocalAgentDetails.ts`）都从 source provider 透传 `presetProviderId`。
4. ProviderList、MinimalModelConnection、ProviderLogoPicker、PresetInstancePicker 与 Redaction Exemptions 服务商选择器通过前置 bug fix 建立的共享服务商搜索串与 matcher 继承别名；ProviderLogoPicker 与 Redaction 选择器直接 import `providerSearch.ts`。
5. 测试：别名查找/去重/预设继承/原型安全/未知 id；独立精选变体隔离（`zai` 与 `zhipu`、`minimax-global` 与 `minimax`）；`qwen-token-plan` 无 preset 时的显式查找；dashscope 别名矩阵（简繁/英文/拼音/多词查询）；qwencloud 正向与 `阿里云百炼`/`百炼` 负向；其他有文档依据的服务商别名及 openai 不误命中；canonical catalog-only 名、派生实例、ModelSelector 分组排序与别名命中；action 别名、preset 别名、ProviderLogoPicker `bailian`/`qwen` 原始 key 限制；本地 Agent 分组别名（含复制实例透传）；Redaction 别名搜索。

## 兼容性与迁移

- 无数据库迁移、持久化 schema 变更、locale key 变更、registry wire 变更、端点或图标变更。现有 provider id、凭据、模型绑定与端点覆盖都不受影响。
- 搜索行为变化：服务商列表可能通过 catalog 名与精选别名返回更多结果。ModelSelector 对无标点查询匹配服务商别名（会像现有显示名字段一样展开该服务商全部模型），且搜索态按最强 `getSearchMatchScore` 结果排序匹配的 provider/display group 与合并 display group 内的行，同分与无搜索时保留既有顺序。
- `ProviderLogoPicker` 的非 system 图标 key（`bailian`、`qwen` 等）不继承服务商别名。
- 回退实现 PR 可恢复原搜索词，无需清理数据。前置归一化 bug-fix PR 独立存在，可以先于别名实现合并。

## 验收标准

- AC1 — ProviderList 与 MinimalModelConnection 能通过精选别名找到 dashscope，别名包括 阿里云百炼、阿里百炼、Bailian、Model Studio、DashScope、灵积、通义千问、千问云、Qwen、Qwen AI Platform、Tongyi、Lingji，显示名保持不变；别名矩阵覆盖简繁与英文形式 (verification: renderer)
- AC2 — 别名查找将精选服务商 id 视为权威，仅无自有条目的派生 id 合并 presetProviderId 并去重，能安全处理未知、空、__proto__、constructor 键；派生预设副本继承别名；zai 与 minimax-global 等独立精选变体只使用自己的别名；qwen-token-plan 显式别名在无 presetProviderId 时仍生效 (verification: unit)
- AC3 — qwencloud 匹配 通义千问/通义 但不匹配 阿里云百炼/百炼；千问云 只属于 dashscope；平台级别名不附加到 qwen-token-plan (verification: unit)
- AC4 — 文档列出的 Kimi/moonshot、Claude/anthropic、腾讯云/Tencent Cloud/tokenhub、SiliconFlow/SiliconCloud/硅基流动/silicon、火山引擎/火山方舟/Volcengine/doubao、智谱/GLM/zhipu、文心一言/ERNIE/baidu-cloud、Google/Gemini、深度求索/deepseek、小米/mimo、魔搭/modelscope 及其他已列服务商别名可通过精选别名查找解析，且不误命中 openai；独立精选变体保持隔离（zai 不匹配 BigModel/智谱AI；minimax-global 不匹配 MiniMax CN/MiniMax 国内版）(verification: unit)
- AC5 — canonical 服务商搜索包含 catalog provider.name 与精选别名（用 `platformcn` 这类仅来自 catalog 名的查询验证）；non-canonical 保留 id 与 name 并追加别名；派生实例与 catalog 名可搜索 (verification: unit)
- AC6 — 别名词条可通过 ProviderList、MinimalModelConnection、ProviderLogoPicker、PresetInstancePicker 与 Redaction Exemptions 服务商选择器经共享归一化 `providerSearch.ts` matcher 命中；ModelSelector 的 provider 字段/动作与 groupLocalAgentModels（含复制的预设实例）通过未改动的 `getSearchMatchScore` 别名字段解析别名（字面标点、无 NFKC）(verification: renderer)
- AC7 — 搜索态 ModelSelector 按最强 `getSearchMatchScore` 结果排序匹配的 provider/display group，并在合并 display group 内按分数排序行；同分及无搜索时保留既有 provider 优先级与行顺序；现有评分层级不变，因此原始模型名命中仍排在原始仅别名命中之前，而归一化后才命中的模型名可能排在原始别名命中之后 (verification: renderer)
- AC8 — ProviderLogoPicker 的非 system 图标 key（bailian、qwen）不继承服务商别名；搜索 百炼 命中 dashscope，不命中 bailian 或 qwen，而字面量 `qwen` 仍可命中 qwen 图标 key (verification: renderer)
- AC9 — 设置全局搜索保持不变且不索引 provider 实体；不改显示名、i18n locale catalog、provider-registry schema/data、端点或图标 (verification: unit)
- AC10 — 每个实现 PR 运行定向测试、对改动文件的 oxlint/oxfmt、pnpm change:scope 与 pnpm docs:affected；note 格式与配对检查通过；最终层把本 note 移至 implemented，并为每条 AC 映射实际验证证据 (verification: docs gate)
- AC11 — 回归测试覆盖别名查找/原型安全/预设继承、独立精选变体别名隔离、dashscope 与其他服务商别名矩阵、qwen-token-plan、canonical/派生/catalog 名、ModelSelector 分组排序/action、本地 Agent 复制实例透传、ProviderLogoPicker 原始图标 key 与 Redaction 别名匹配 (verification: unit | renderer)

## 风险

- 别名表可能过期或过于嘈杂。`GPT`、`Google`、`Amazon` 或母公司名等宽泛词可能命中多个服务商或展开过多 ModelSelector 结果；应在注释里保留精选依据并根据反馈重审。
- 全局别名意味着英文 UI 用户能匹配 `灵积` 等中文别名，中文 UI 用户能匹配 `Tencent Cloud`。这对精选专有名词是有意结果，但与按 locale 隔离的关键词资源不同；如确有需要，以后可加可选 locale 限定。
- ModelSelector 接受全部服务商别名，输入模型系列别名时可能带出同服务商托管的第三方模型。搜索态按各组最强 `getSearchMatchScore` 结果排序匹配的 provider/display group，并以既有优先级作为同分 tie-break，但现有评分层级仍允许原始别名命中排在归一化后才命中的模型名之前；如出现噪音报告需重审。
- ProviderLogoPicker 非 system 图标 key 不在别名覆盖内。
- 别名事实会随厂商品牌变化而漂移；测试锁定当前列表，更新时需附来源说明。
- 未合并的 `qwen-token-plan` 预设身份分支会改变 canonical/派生形态；显式别名避免依赖该关联，但测试应覆盖两种形态。
- 别名实现依赖前置归一化 bug fix 提供共享服务商选择器 matcher 与服务商搜索文本；ModelSelector 与本地 Agent 模型分组保留既有模型评分器，本 Spec 不拥有归一化语义。
- Spec-first 流程：实现层必须等待当前 Spec PR head 获得明确人类 APPROVED review；对本 note 的实质修改需要重新批准。
