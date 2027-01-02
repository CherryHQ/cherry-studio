# Agent Note: 统一服务商搜索文本归一化

Status: implemented

[English](2027-01-01-provider-search-normalization.md) | 中文

## 问题

服务商搜索在各入口之间实现不一致，也不容忍缺少空格或标点差异。`千问AI平台` 匹配不到 dashscope 的显示名 `千问 AI 平台`，`newapi` 匹配不到 `New API` 或 `new-api`。ProviderList 与 MinimalModelConnection 使用 `matchesSearchText`（小写子串加拼音首字母），ProviderLogoPicker 与 PresetInstancePicker 只做单次子串，Redaction Exemptions 服务商选择器依赖 Combobox 默认的 cmdk 模糊过滤（commandScore 对 provider id 与英文 catalog 名做子序列匹配）且没有本地化 label。ModelSelector 已对无标点关键词做归一化，但保留字面标点语义且没有 NFKC。

## 决策

新增 `src/renderer/utils/providerSearch.ts`，包含 `normalizeProviderSearchText`（NFKC、转小写、去掉非字母数字字符）、`splitProviderQuery`、`matchesProviderSearchText`、`matchesProviderKeywords` 与 `matchesProviderQuery`。关键词列表中空关键词命中。归一化为空的 token 在存在实质 token 时作为分隔符忽略；若列表只有非空但无实质内容的 token 则不命中，因此 `Qianwen AI platform - CN` 这类含独立标点的精确显示名仍可命中，而纯标点查询仍被拒绝。每个实质 token 先尝试现有 `matchesSearchText`，再尝试归一化子串。关键词按空白拆分并做 AND，搜索文本每次调用只归一化一次。

在 `src/renderer/utils/providerSearch.ts` 的共享 helper（`matchKeywordsInProvider` 与新增的 `matchPresetInstanceSearch`）中实现，并由 `providerDisplay.ts` re-export。ProviderLogoPicker 用 `matchesProviderQuery` 过滤 `${id} ${name}`。PresetInstancePicker 使用 `matchPresetInstanceSearch` 并带上 source provider 与 name。Redaction Exemptions 服务商选择器使用 `getProviderDisplayName` 作为 label，并用 `filterOption` 匹配服务商搜索串、显示名、catalog 名与 id，同时为缺失的已保存 id 保留默认 label/value/description 兜底。传入 `filterOption` 会关闭 Combobox 的 cmdk 默认过滤，因此 Redaction 服务商选择器改用 `matchesProviderQuery` 的连续匹配（原始子串、拼音首字母或归一化子串），不再使用子序列模糊匹配。模型豁免选择器不变。不修改 `matchesSearchText`、`getSearchMatchScore`、provider-registry 数据、locale catalog、显示名或设置全局搜索。

## 考虑过的替代方案

- 扩展全局 `matchesSearchText`：它影响约 27 处 renderer 调用与已固定测试（如 `知识 库` 加 `zsk` 返回 false）。
- 复用或修改 `model/search.ts` 的归一化：它的字面标点契约（`org/model`、`c++`、`gpt :`）已被测试固定，ModelSelector 对带标点关键词跳过归一化；使用服务商专用 helper 可避免改变它或引入反向依赖。
- 修改 provider-registry schema 或生成数据：别名与显示搜索属于 renderer UX，而 registry 是生成物和远程 wire 契约。
- 给 ModelSelector matcher 增加 NFKC：会改变既有字面行为，是另一个问题；那里只覆盖无标点的 `千问AI平台` 场景。
- 保持 Redaction 服务商选择器不变：它仍无法按本地化服务商名搜索。
- 保留 Redaction 服务商选择器的 cmdk 默认模糊过滤或增加选择器专用模糊兜底：可保留 `qap`（`Qianwen AI platform - CN`）、`qc`/`ds`（`Qwen Cloud`、`DashScope`）等非连续缩写命中，但会重新引入短查询噪音（`oa` 命中 71 个服务商中的 23 个），使该选择器成为唯一保留模糊匹配的服务商入口，并与 `ModelSelector` 对 provider 字段禁用缩写匹配的既有行为冲突。

## 影响

服务商选择器搜索入口共享服务商感知的归一化与拼音首字母匹配；本地化 label、别名与归一化搜索可能返回更多结果，纯标点查询不再匹配 provider id，而有实质关键词时的标点分隔词不会阻断精确显示名匹配。由于 Redaction Exemptions 服务商选择器改用 `matchesProviderQuery` 而非 cmdk 模糊过滤，`qap`、`qc`、`ds`、`oai` 等非连续缩写在该选择器不再命中；这使其与其他服务商选择器一致，而模型豁免选择器仍保留 Combobox 默认模糊过滤。ModelSelector 与本地 Agent 模型分组保留既有模型搜索评分器与字面标点边界。Redaction 服务商选择器对系统服务商显示本地化 label，同时保持 custom 和缺失已保存选项的行为。无需迁移或持久化数据变更。ProviderLogoPicker 非 system 图标 key 仍只按原始 key/label 搜索。后续别名实现堆叠在本修复之上并复用共享 matcher。

## 验证

- Regression — `src/renderer/utils/__tests__/providerSearch.test.ts`：空/空白/纯标点关键词、精确显示名中的标点分隔（`Qianwen AI platform - CN`、紧凑形式、en dash）、独立 `-` 拒绝、NFKC 全角、缺空格/标点匹配、拼音首字母、多关键词顺序与原始优先行为。
- Regression — `src/renderer/pages/settings/ProviderSettings/utils/__tests__/providerDisplay.test.ts`：canonical `千问 AI 平台` 搜索串匹配 `千问AI平台`、PresetInstancePicker matcher、non-canonical id/name 匹配与模型索引附加文本。
- Regression — `src/renderer/components/__tests__/ProviderLogoPicker.test.tsx`：归一化服务商名/id、多关键词与拼音匹配，以及原始图标 key 搜索。
- Regression — `src/renderer/pages/settings/ToolSettings/RedactionSettings/__tests__/RedactionSettings.test.tsx`：本地化系统服务商 label 与归一化/id 搜索，同时保留现有 `Provider 14` 与缺失选项用例。
- Regression — `src/renderer/components/ModelSelector/__tests__/useModelSelectorData.test.ts`：`千问AI平台` 通过既有归一化分支匹配带空格的服务商显示名。
- Regression — `pnpm docs:check`、定向 oxlint/oxfmt、`pnpm change:scope --base origin/main` 与 `pnpm docs:affected --base origin/main` 验证 implemented bug-fix Agent Note、双语配对与变更范围。
