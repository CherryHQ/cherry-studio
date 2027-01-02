# Agent Note: 服务商搜索别名

Status: implemented

[English](2027-01-01-provider-search-aliases.md) | 中文

## 问题

大陆阿里云服务商预设已从「阿里云百炼」更名为「千问 AI 平台」（#19811、#23704）。显示名中不再包含用户熟悉的名称（`阿里云百炼`、`Bailian`、`Model Studio`、`通义千问`、`DashScope`、`灵积`），而服务商搜索只匹配当前语言的显示名和 provider id。用户输入旧名、英文品牌名、公司名或模型系列名时搜不到结果。

本 note 覆盖精选别名策略、别名表数据和各个服务商搜索入口的别名接入。空白/标点归一化与共享的服务商选择器 matcher 属于独立的 bug-fix note；ModelSelector 与本地 Agent 模型分组保留既有模型评分器。本文只定义别名词条及别名在哪里被搜索。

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

## 决策

已新增 `src/renderer/utils/providerAliases.ts`，别名键类型为 `SystemProviderId | 'claude-code' | 'openai-codex' | 'grok-cli'`；`getProviderSearchAliases` 使用 `Object.hasOwn` 守卫，精选 id 具有权威性（仅无自有条目的派生 id 才合并 `presetProviderId`），并稳定去重。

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

## 影响

别名数据是仅存在于 renderer 的静态数据；不需要数据库迁移、持久化 schema 变更、locale key 变更、registry wire 变更、端点或图标变更。现有 provider id、凭据、模型绑定与端点覆盖都不受影响。

服务商列表、服务商选择器、ModelSelector 与本地 Agent 模型分组现在在所有 UI 语言下解析精选别名，canonical 服务商搜索包含 catalog 的 `provider.name`。服务商选择器使用共享的归一化 `providerSearch.ts` matcher。ModelSelector 与本地 Agent 模型分组保留未改动的 `getSearchMatchScore` 评分器与 weight-2 别名字段（字面标点、无 NFKC）；本地 Agent gateway option 会从 source provider 透传 `presetProviderId`，因此复制的预设实例继承别名。搜索态 ModelSelector 按最强结果排序匹配的 provider/display group 与合并 display group 内的行，同分时保留既有 provider 优先级与顺序；现有评分层级仍允许原始别名命中排在归一化后才命中的模型名之前。

`ProviderLogoPicker` 的非 system 图标 key（`bailian`、`qwen` 等）不继承服务商别名。回退别名层可恢复原搜索词，无需清理数据；前置归一化 bug fix 保持独立。

## 验证

- AC1 — `ProviderList.test.tsx`、`MinimalModelConnection.test.tsx` 与 `providerDisplay.test.ts` 验证 dashscope 别名查找：UI 测试覆盖 `阿里云百炼`（两者）与归一化 `千问AI平台`（ProviderList），`providerDisplay.test.ts` 验证简繁/英文 dashscope 别名矩阵且显示文本不变 (verification: renderer)
- AC2 — `providerAliases.test.ts` 与 `providerDisplay.test.ts` 验证精选 id 权威性、仅无自有条目的派生 id 合并 presetProviderId、去重、未知/空/__proto__/constructor 键安全、独立精选变体隔离、派生副本继承，以及 qwen-token-plan 无 presetProviderId 时显式别名生效 (verification: unit)
- AC3 — `providerAliases.test.ts` 与 `providerDisplay.test.ts` 验证 qwencloud 匹配 通义千问/通义 但不匹配 阿里云百炼/百炼、千问云 只属于 dashscope，且平台级别名不附加到 qwen-token-plan (verification: unit)
- AC4 — `providerAliases.test.ts` 表驱动覆盖全部精选服务商组的文档别名（moonshot/Kimi、anthropic/Claude、tokenhub/腾讯云、silicon/SiliconFlow、doubao/火山引擎、zhipu/智谱、baidu-cloud/文心一言、gemini/Google、deepseek/深度求索、mimo/小米、modelscope/魔搭 等），`providerDisplay.test.ts` 验证服务商隔离（`ChatGPT` 命中 openai，不命中 gemini）及独立精选变体隔离（`zai` 不匹配 `BigModel`/`智谱AI`；`minimax-global` 不匹配 `MiniMax CN`/`MiniMax 国内版`）(verification: unit)
- AC5 — `providerDisplay.test.ts` 验证 canonical catalog-only 查询 `platformcn`、包含 `provider.name` 与别名的 canonical/派生搜索文本，以及派生名 `mydashscope` 搜索 (verification: unit)
- AC6 — `ProviderList.test.tsx`、`MinimalModelConnection.test.tsx`、`ProviderLogoPicker.test.tsx`、`providerDisplay.test.ts` 与 `RedactionSettings.test.tsx` 验证服务商选择器通过共享归一化 `providerSearch.ts` matcher 查找别名；`useModelSelectorData.test.ts` 验证 ModelSelector provider/action 别名匹配及其无 NFKC 标点边界（`Bai-lian` 不命中）；`groupLocalAgentModels.test.ts`、`useLocalAgentModelSelection.test.ts` 与 `LocalAgentsPage.test.tsx` 验证本地 Agent 分组与复制实例的 `presetProviderId` 透传（含 selected fallback）及既有字面标点边界 (verification: renderer)
- AC7 — `useModelSelectorData.test.ts` 验证跨 provider group 排序、provider 优先级同分保留、合并 display group 行排序、原始别名命中压过归一化模型名的既有评分层级边界，以及无搜索时组顺序不变 (verification: renderer)
- AC8 — `ProviderLogoPicker.test.tsx` 验证非 system 图标 key（bailian、qwen）不继承服务商别名，搜索 百炼 命中 dashscope 但不命中 bailian 或 qwen，且字面量 `qwen` 仍命中 qwen 图标 key (verification: renderer)
- AC9 — 针对 PR base 的 `pnpm change:scope` 与未改动代码路径验证设置全局搜索仍不包含 provider 实体，且未改显示名、i18n locale catalog、provider-registry schema/data、端点或图标 (verification: unit and docs gate)
- AC10 — `pnpm docs:check`、定向 oxlint/oxfmt、`pnpm change:scope`、`pnpm docs:affected` 与 `pnpm agent-notes:check-transition --base origin/docs/provider-search-aliases-spec` 验证 note 格式、配对与 proposed→implemented 转换 (verification: docs gate)
- AC11 — 11 个定向 renderer 测试文件（`providerAliases.test.ts`、`providerSearch.test.ts`、`providerDisplay.test.ts`、`ProviderLogoPicker.test.tsx`、`useModelSelectorData.test.ts`、`groupLocalAgentModels.test.ts`、`useLocalAgentModelSelection.test.ts`、`LocalAgentsPage.test.tsx`、`RedactionSettings.test.tsx`、`ProviderList.test.tsx`、`MinimalModelConnection.test.tsx`）验证别名查找、矩阵、独立精选变体隔离、qwen-token-plan、canonical/派生/catalog 名、复制实例透传、排序与各入口别名匹配 (verification: unit and renderer)
