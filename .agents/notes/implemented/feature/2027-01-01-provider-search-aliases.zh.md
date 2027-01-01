# Agent Note: 服务商搜索别名

Status: implemented

[English](2027-01-01-provider-search-aliases.md) | 中文

## 问题

大陆阿里云服务商预设已从「阿里云百炼」更名为「千问 AI 平台」（#19811、#23704）。显示名中不再包含用户熟悉的名称（`阿里云百炼`、`Bailian`、`Model Studio`、`通义千问`、`DashScope`、`灵积`），而服务商搜索只匹配当前语言的显示名和 provider id。用户输入旧名、英文品牌名、公司名或模型系列名时搜不到结果。

服务商搜索需要精选别名策略、别名表数据和各个搜索入口的别名接入。空白/标点归一化与各入口 matcher 的统一由单独的 bug-fix note 负责；本 note 只涵盖别名词条及别名被搜索的位置。

## 限界上下文与领域模型

| 术语 | 含义 |
| --- | --- |
| 服务商身份 | 持久化的 `id` 与可选 `presetProviderId`、registry catalog 的 `name`，以及通过 `providerKeyMap` 解析的当前语言显示名。 |
| 精选别名 | 用户会输入、但不属于当前显示名的旧名、品牌名、产品名、公司名或模型系列名。别名是全局的：同一张表在所有 UI 语言下生效。 |
| 别名继承 | 别名同时按 provider id 与 `presetProviderId` 查找，因此复制出来的预设实例会继承预设别名。 |
| 服务商搜索文本 | 仅存在于 renderer 的搜索串，由当前显示名、id、catalog 名和精选别名拼接而成，从不持久化。 |
| 服务商搜索入口 | 参与选择服务商的入口：服务商列表、最小连接框、图标选择器、预设实例选择器、Redaction Exemptions 服务商选择器、ModelSelector 的 provider 字段与动作、本地 Agent 模型分组。 |

别名是精选关键词，不是自动导入的其他语言 label。全局别名策略与仓库现有的设置搜索 aliases / `tEn` alias 层一致，也与 Android 设置 `keywords`、Apple `kMDItemKeywords`、Raycast `keywords` 一样，都是在用户确实会输入的地方显式维护关键词。

## 所有权与边界

| 所有者 | 职责 |
| --- | --- |
| 新增 `src/renderer/utils/providerAliases.ts` | 精选别名表、合并 id 与 `presetProviderId` 的 `getProviderSearchAliases`、稳定去重、own-property 守卫防止 `__proto__`/`constructor`/未知/空 id；键类型包含 `SystemProviderId` 及需要别名的 CLI-only id。 |
| `providerDisplay.ts` | 组装服务商搜索串（显示名、id、catalog 名、别名），并负责 `matchKeywordsInProvider`。使用方是 ProviderList、MinimalModelConnection、PresetInstancePicker 与 Redaction Exemptions 服务商选择器。 |
| 服务商选择器 | 拥有各自的选项列表，并调用前置归一化修复提供的共享 matcher。`ProviderLogoPicker` 只有图标 key；`bailian`、`qwen` 等非 system key 不继承服务商别名。 |
| 不变的所有者 | 显示名、i18n locale、provider-registry schema/data、端点/图标、持久化数据、设置全局搜索，以及独立 bug-fix PR 拥有的归一化规则。 |

## 不变量

1. 别名是全局、精选、隐藏的。别名解析可以选中服务商，但绝不改变显示名。
2. 别名查找合并 id 与 `presetProviderId`，保持首次出现顺序、去重，并对未知、空、`__proto__`、`constructor` 键返回空。
3. canonical 服务商搜索包含 catalog 的 `provider.name` 与别名；non-canonical 保留 id 与 name 并追加别名。
4. `dashscope` 拥有百炼/DashScope/千问云系旧名；`qwencloud` 不匹配 `阿里云百炼` 或 `百炼`；`qwen-token-plan` 显式保留其产品别名，不依赖 `presetProviderId`。
5. 别名命中由前置 bug fix 的共享服务商 matcher 判定；别名词条不会削弱它的原始、拼音或归一化规则。
6. 设置全局搜索继续按设计不包含 provider 实体。显示名、locale catalog、provider registry schema/data、端点、图标或持久化数据都不变。
7. ProviderLogoPicker 非 system 图标 key 继续不在别名覆盖内；这是有测试覆盖的明确例外。

## 生命周期、故障与恢复

别名数据是静态 renderer 数据与纯查找函数，没有持久化、迁移、网络调用或后台生命周期。

| 事件 | 结果 |
| --- | --- |
| 别名条目缺失或被回滚 | 服务商仍能按当前显示名、id 和 catalog 名搜索；连接性与凭据不受影响。 |
| `presetProviderId` 缺失或未知 | 只应用 id 别名；不会发生原型查找。 |
| 复制预设实例 | 通过 `presetProviderId` 继承预设别名。 |
| `qwen-token-plan` 失去 `presetProviderId` | 显式的通义/千问系与百炼系别名仍然生效；它变成 canonical，搜索串仍含显示名、id、name 与别名。 |
| ProviderLogoPicker 非 system 图标 key | 只匹配原始图标 key 与它的 label，不应用服务商别名。 |
| 前置归一化 bug fix 不存在 | ProviderList 仍能通过现有 matcher 命中别名；别名接入 PR 堆叠在前置修复之上，不重复其归一化逻辑。 |
| 回滚 | 回退别名提交即可恢复原搜索词，无需清理数据。 |

## 可证伪假设与重审条件

- 用户确实会在两种 UI 语言下输入旧名、英文名、公司名或模型系列名；应根据使用情况或误报报告裁减 `GPT`、`Google` 或母公司名等宽泛别名。
- 精选专有名词别名足够具体，不会在跨语言时产生噪音。如果某别名导致误报，增加可选 locale 限定或移除它，而不是自动索引 locale catalog。
- 将 catalog 的 `provider.name` 加入 canonical 搜索是安全且有帮助的；如果 registry 名称变化或与用户文本冲突需重审。
- 在 ModelSelector 中匹配全部服务商别名是可接受的，因为它与现有服务商显示名字段行为一致；如果搜 `qwen` 或 `通义` 带出同服务商下不想要的第三方模型，再重审。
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

## 决策

已新增 `src/renderer/utils/providerAliases.ts`，别名键类型为 `SystemProviderId | 'claude-code' | 'openai-codex' | 'grok-cli'`；`getProviderSearchAliases` 使用 `Object.hasOwn` 守卫，合并 id + `presetProviderId` 并稳定去重。

别名数据（全局、精选）：

- `dashscope`：`阿里云百炼`、`阿里雲百煉`、`阿里百炼`、`阿里百煉`、`百炼`、`百煉`、`大模型服务平台百炼`、`大模型服務平台百煉`、`阿里云`、`阿里雲`、`通义千问`、`通義千問`、`通义`、`通義`、`灵积`、`靈積`、`千问云`、`千問雲`、`千问AI平台`、`千問AI平台`、`Bailian`、`Alibaba Cloud`、`Aliyun`、`Model Studio`、`ModelStudio`、`DashScope`、`Qwen`、`Qianwen`、`Qwen AI Platform`、`Qianwen AI Platform`、`Tongyi`、`Tongyi Qianwen`、`Lingji`。
- `qwencloud`：`通义千问`、`通義千問`、`通义`、`通義`。
- `qwen-token-plan`：`通义千问`、`通義千問`、`通义`、`通義`、`千问`、`千問`、`阿里云百炼`、`阿里雲百煉`、`百炼`、`百煉`、`Bailian`。百炼系别名记录该订阅产品的 metadata 归属；通义/千问系显式保留，以防未合并分支移除 `presetProviderId` 后丢失。`千问云`、`千问AI平台` 等平台级别名只留在 `dashscope`。
- 其他有文档依据的别名：`silicon`（`SiliconFlow`、`SiliconCloud`、`硅基流动`）；`moonshot`（`Kimi`、`Moonshot AI`、`月之暗面`）；`moonshot-global`（`Kimi`、`Moonshot AI`、`月之暗面`、`月之暗面海外版`）；`zhipu`（`智谱`、`智谱AI`、`BigModel`、`GLM`、`ZhiPu`）；`zai`（`智谱`、`智谱国际版`、`Zhipu`、`GLM`）；`doubao`（`豆包`、`火山引擎`、`火山方舟`、`Volcengine`）；`baidu-cloud`（`百度云`、`百度智能云`、`千帆`、`千帆大模型平台`、`Qianfan`、`文心一言`、`ERNIE`）；`tokenhub`（`腾讯云`、`Tencent Cloud`）；`mimo`（`小米`、`小米大模型`、`Xiaomi MiMo`）；`modelscope`（`魔搭`、`魔搭社区`）；`longcat`（`龙猫`、`美团`、`Meituan`、`LongCat AI`）；`deepseek`（`深度求索`）；`minimax`（`MiniMax CN`、`MiniMax 国内版`）；`minimax-global`（`MiniMax 海外版`、`MiniMax Global`）；`anthropic`（`Claude`）；`openai`（`ChatGPT`、`GPT`）；`gemini`（`Google`、`谷歌`、`Google Gemini`）；`vertexai`（`Google Cloud`、`GCP`、`谷歌云`）；`azure-openai`（`Microsoft`、`微软`、`Microsoft Azure`）；`aws-bedrock`（`Amazon`、`亚马逊`）；`grok` 与 `grok-cli`（`xAI`）；`mistral`（`Mistral AI`）；`together`（`Together AI`）；`fireworks`（`Fireworks AI`）；`jina`（`Jina AI`）；`nvidia`（`英伟达`、`NVIDIA NIM`）；`xirang`（`天翼云`、`息壤`、`CTyun`）；`qiniu`（`七牛`、`七牛云`）；`lanyun`（`蓝耘`、`蓝耘科技`）；`stepfun`（`阶跃`、`阶跃星辰`）；`ppio`（`派欧云`、`PPIO 派欧云`）；`baichuan`（`百川`、`百川智能`、`Baichuan AI`）。

接入：

1. `getProviderSearchString` 在 canonical 分支追加 `provider.name` 与 `getProviderSearchAliases(provider)`，在 non-canonical 分支追加别名。
2. `ProviderLogoPicker` 在搜索串中加入 `getProviderSearchAliases(id)`；非 system 图标 key 保持明确限制。
3. `useModelSelectorData.ts` 在模型与动作打分的字段中各加一个服务商别名段 `{ value: aliases.join(' '), weight: 2, allowAbbreviation: false, allowPinyin: true }`，并按 provider 在模型循环外预计算拼接后的别名串。`groupLocalAgentModels.ts` 使用 `model?.providerId` 增加相同字段。
4. ProviderList、MinimalModelConnection、PresetInstancePicker 与 Redaction Exemptions 服务商选择器通过前置 bug fix 建立的共享服务商搜索串与 matcher 自动继承别名。
5. 测试：别名查找/去重/预设继承/原型安全/未知 id；`qwen-token-plan` 无 preset 时的显式查找；dashscope 别名矩阵（简繁/英文/拼音/多词查询）；qwencloud 正向与 `阿里云百炼` 负向；其他服务商别名矩阵及 openai 不误命中；派生实例、catalog 名、ModelSelector 排序与别名命中；本地 Agent 分组别名；ProviderLogoPicker 别名与 `bailian` 图标 key 限制；Redaction 别名搜索。

## 影响

别名数据是仅存在于 renderer 的静态数据；不需要数据库迁移、持久化 schema 变更、locale key 变更、registry wire 变更、端点或图标变更。现有 provider id、凭据、模型绑定与端点覆盖都不受影响。

服务商列表、服务商选择器、ModelSelector 与本地 Agent 模型分组现在在所有 UI 语言下解析精选别名，canonical 服务商搜索包含 catalog 的 `provider.name`。ModelSelector 对无标点查询匹配服务商别名，会像现有显示名字段一样展开该服务商全部模型，且模型名命中排在前面。

`ProviderLogoPicker` 的非 system 图标 key（`bailian`、`qwen` 等）不继承服务商别名。回退别名层可恢复原搜索词，无需清理数据；前置归一化 bug fix 保持独立。

## 验证

- AC1 — `ProviderList.test.tsx`、`MinimalModelConnection.test.tsx` 与 `providerDisplay.test.ts` 验证 dashscope 可通过 阿里云百炼、阿里百炼、Bailian、Model Studio、DashScope、灵积、通义千问、千问云、Qwen、Qwen AI Platform、Tongyi、Lingji 的简繁/英文形式找到，显示名保持不变 (verification: renderer)
- AC2 — `providerAliases.test.ts` 与 `providerDisplay.test.ts` 验证合并 id/presetProviderId 查找、去重、未知/空/__proto__/constructor 键安全、派生实例继承，以及 qwen-token-plan 无 presetProviderId 时显式别名生效 (verification: unit)
- AC3 — `providerAliases.test.ts` 与 `providerDisplay.test.ts` 验证 qwencloud 匹配 通义千问/通义 但不匹配 阿里云百炼/百炼、千问云 只属于 dashscope，且平台级别名不附加到 qwen-token-plan (verification: unit)
- AC4 — `providerAliases.test.ts` 与服务商搜索测试验证 Kimi/moonshot、Claude/anthropic、腾讯云/Tencent Cloud/tokenhub、SiliconFlow/SiliconCloud/硅基流动/silicon、火山引擎/火山方舟/Volcengine/doubao、智谱/GLM/zhipu、文心一言/ERNIE/baidu-cloud、Google/Gemini、深度求索/deepseek、小米/mimo、魔搭/modelscope 及其他已列服务商别名跨 UI 语言命中，且不误命中 openai (verification: unit)
- AC5 — `providerDisplay.test.ts` 验证 canonical 搜索包含 catalog provider.name（如 Moonshot AI）与别名，non-canonical 保留 id/name/别名，派生实例与 catalog 名可搜索 (verification: unit)
- AC6 — `ProviderList.test.tsx`、`MinimalModelConnection.test.tsx`、`ProviderLogoPicker.test.tsx`、`providerDisplay.test.ts`、`RedactionSettings.test.tsx`、`useModelSelectorData.test.ts` 与 `groupLocalAgentModels.test.ts` 验证别名通过 ProviderList、MinimalModelConnection、ProviderLogoPicker、PresetInstancePicker 匹配、Redaction Exemptions 服务商选择器、ModelSelector provider 字段/动作与 groupLocalAgentModels 命中 (verification: renderer)
- AC7 — `useModelSelectorData.test.ts` 验证 ModelSelector 匹配服务商别名且模型名命中排在仅服务商别名命中之前 (verification: renderer)
- AC8 — `ProviderLogoPicker.test.tsx` 验证非 system 图标 key（bailian、qwen）不继承服务商别名，搜索 百炼 命中 dashscope 不命中 bailian 图标 key (verification: renderer)
- AC9 — `pnpm change:scope --base origin/main` 与未改动代码路径验证设置全局搜索仍不包含 provider 实体，且未改显示名、i18n locale catalog、provider-registry schema/data、端点或图标 (verification: unit and docs gate)
- AC10 — `pnpm docs:check`、定向 oxlint/oxfmt、`pnpm change:scope --base origin/main`、`pnpm docs:affected --base origin/main` 与 `pnpm agent-notes:check-transition --base origin/docs/provider-search-aliases-spec` 验证 note 格式、配对与 proposed→implemented 转换 (verification: docs gate)
- AC11 — 10 个定向 renderer 测试文件（含 `providerAliases.test.ts`、`providerSearch.test.ts`、`providerDisplay.test.ts`、`ProviderLogoPicker.test.tsx`、`useModelSelectorData.test.ts`、`groupLocalAgentModels.test.ts`、`RedactionSettings.test.tsx`、`ProviderList.test.tsx`、`MinimalModelConnection.test.tsx` 与 `ProviderEditorDrawer.test.tsx`）验证别名查找、矩阵、qwen-token-plan、canonical/派生/catalog 名与各入口别名匹配 (verification: unit and renderer)
