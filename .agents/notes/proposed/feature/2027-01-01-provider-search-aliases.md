# Agent Note: Provider search aliases

Status: proposed

English | [中文](2027-01-01-provider-search-aliases.zh.md)

## Problem

The mainland Alibaba provider preset was rebranded from Alibaba Cloud Bailian to Qwen AI Platform (#19811, #23704). Its display label no longer contains the names users know (`阿里云百炼`, `Bailian`, `Model Studio`, `通义千问`, `DashScope`, `灵积`), and provider search only matches the current-locale label and provider id. Users typing former names, English brand names, company names, or model-family names get no result.

This Spec defines the curated alias policy, alias-table data, and alias integration across provider search surfaces. Whitespace/punctuation normalization and the shared provider-picker matcher belong to a separate bug-fix PR; ModelSelector and local Agent model groups keep the existing model scorer. This Spec defines only the alias terms and where they are searched.

## Current behavior and evidence

- `provider.dashscope` is `千问 AI 平台` in [zh-cn.json](../../../../src/renderer/i18n/locales/zh-cn.json), `Qianwen AI platform - CN` in [en-us.json](../../../../src/renderer/i18n/locales/en-us.json), and `千問 AI 平台` in [zh-tw.json](../../../../src/renderer/i18n/locales/zh-tw.json). PR #19811 first added "（原阿里云百炼）"; PR #23704 removed the suffix.
- `src/renderer/utils/providerSearch.ts` (introduced by the prerequisite normalization fix) builds `${label} ${provider.id}` for canonical presets and `${provider.id} ${provider.name}` for other rows; [providerDisplay.ts](../../../../src/renderer/pages/settings/ProviderSettings/utils/providerDisplay.ts) re-exports those helpers. Canonical search omits the catalog `provider.name`, and there is no alias source anywhere.
- Provider search surfaces are ProviderList and MinimalModelConnection (through `matchKeywordsInProvider`), [ProviderLogoPicker.tsx](../../../../src/renderer/components/ProviderLogoPicker.tsx), `PresetInstancePicker` in [ProviderEditorDrawer.tsx](../../../../src/renderer/pages/settings/ProviderSettings/ProviderList/ProviderEditorDrawer.tsx), the Redaction Exemptions provider picker in [RulesConfigTab.tsx](../../../../src/renderer/pages/settings/ToolSettings/RedactionSettings/RulesConfigTab.tsx), [useModelSelectorData.ts](../../../../src/renderer/components/ModelSelector/useModelSelectorData.ts), and [groupLocalAgentModels.ts](../../../../src/renderer/components/localAgent/groupLocalAgentModels.ts).
- Settings global search only indexes `settingsMenu` plus static `*.search.ts` entries ([aggregate.ts](../../../../src/renderer/pages/settings/settingsSearch/aggregate.ts), [provider.search.ts](../../../../src/renderer/pages/settings/ProviderSettings/provider.search.ts)). It never loads providers; its cross-language `tEn` and alias tiers in [searchEngine.ts](../../../../src/renderer/pages/settings/settingsSearch/searchEngine.ts) only score indexed settings rows.
- `SystemProviderId` excludes CLI-only ids `claude-code`, `openai-codex`, and `grok-cli` ([generate-system-provider-ids.ts](../../../../scripts/generate-system-provider-ids.ts), [systemProviderId.ts](../../../../src/shared/utils/systemProviderId.ts)). `Provider.presetProviderId` is an arbitrary string, and existing tests use `__proto__`, so a plain object lookup requires an own-property guard.
- [qwen-token-plan.ts](../../../../packages/provider-registry/src/providers/qwen-token-plan.ts) currently declares `presetProviderId: 'qwencloud'`. The unmerged branch `origin/fix/29672-qwen-token-plan-instance-preset` (commit `29d12b3dd8`) removes it and adds an upgrade seeder. Its metadata links `bailian.console.aliyun.com/.../token-plan` and `help.aliyun.com/zh/model-studio/token-plan-*`; PR #23261 records Alibaba Cloud Model Studio as the vendor.
- `dashscope` metadata points to `qianwenai.com`; `qwencloud` metadata points to `qwencloud.com` ([dashscope.ts](../../../../packages/provider-registry/src/providers/dashscope.ts), [qwencloud.ts](../../../../packages/provider-registry/src/providers/qwencloud.ts)). Alibaba Cloud launched the mainland site 千问云 at `qianwenai.com` on 2026-05-20; its overseas counterpart is Qwen Cloud.
- The [provider quick reference](../../../../docs/website/content/pre-basic/providers/quick-reference.md) and provider pages use common names that current search does not find: `Moonshot AI (Kimi)`, `硅基流动` / SiliconCloud, `火山引擎` / 豆包, `ZhiPu` / GLM, `Baidu Cloud (文心一言)`, and `腾讯云` TokenHub.
- The prerequisite normalization bug fix is recorded separately in an implemented `bug-fix` note. It introduces the shared provider matcher used by the later alias integration; it does not define aliases.

## Bounded context and domain model

| Term | Meaning |
| --- | --- |
| Provider identity | The persisted `id` and optional `presetProviderId`, the registry catalog `name`, and the current-locale display label resolved through `providerKeyMap`. |
| Curated alias | An explicit former name, brand name, product name, company name, or model-family name that users type but that is not the current display label. Aliases are global: the same table applies in every UI language. |
| Alias inheritance | A curated provider entry is authoritative for its own id. Derived or copied ids without an own curated entry also merge aliases from `presetProviderId`, so UUID-backed copies inherit the preset's aliases while distinct curated variants keep their own aliases. |
| Provider search text | A renderer-only haystack assembled from the current label, id, catalog name, and curated aliases. It is never persisted. |
| Provider search surface | Contributes to provider selection: provider list, minimal connection dialog, logo picker, preset instance picker, Redaction Exemptions provider picker, ModelSelector provider fields and actions, local Agent model groups. |

Aliases are curated keywords, not automatically imported other-locale labels. The global alias policy follows the repository's existing settings-search aliases and `tEn` alias tier, and the curated-keyword model used by Android settings `keywords`, Apple `kMDItemKeywords`, and Raycast `keywords`: bilingual or cross-script terms are added deliberately where users actually type them.

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| New `src/renderer/utils/providerAliases.ts` | Curated alias table and `getProviderSearchAliases`: own curated entries are authoritative, while derived ids without an own entry merge `presetProviderId`; stable dedupe and own-property lookup guard `__proto__`, `constructor`, and unknown or empty ids. Its key type includes `SystemProviderId` and the CLI-only ids that need aliases. |
| `src/renderer/utils/providerSearch.ts` (from the prerequisite normalization fix) | Owns the normalized provider-picker matcher (`normalizeProviderSearchText`, `matchesProviderKeywords`, `matchesProviderQuery`) and the provider search text/matcher helpers (`getProviderSearchString`, `matchKeywordsInProvider`, `matchPresetInstanceSearch`). The alias layer extends `getProviderSearchString` to append catalog `provider.name` and aliases. |
| `providerDisplay.ts` | Re-exports the provider search helpers for ProviderSettings callers and owns display/preset helpers such as `getFancyProviderName` and `isProviderPresetInstanceSource`. |
| Provider pickers | ProviderList, MinimalModelConnection, PresetInstancePicker, and the Redaction Exemptions provider picker use the shared normalized provider matcher; ProviderLogoPicker and the Redaction picker import `providerSearch.ts` directly. `ProviderLogoPicker` only has icon keys; non-system keys such as `bailian` and `qwen` do not inherit provider aliases. |
| `src/renderer/utils/model/search.ts` | Unchanged model scorer (`getSearchMatchScore`) used by ModelSelector provider fields/actions and `groupLocalAgentModels`. It keeps literal punctuation semantics and no NFKC (punctuated keywords skip flexible matching); alias integration only adds a weight-2 alias field. |
| Unchanged owners | Display labels, i18n locale catalogs, provider-registry schema/data, endpoints/icons, persisted data, and settings global search. |

## Invariants

1. Aliases are global, curated, and hidden from display. Resolving aliases may select a provider, but it never changes a display label.
2. Alias lookup treats a curated provider id as authoritative; only ids without an own curated entry merge `presetProviderId`. It preserves first-seen order, dedupes, and returns no alias for unknown, empty, `__proto__`, or `constructor` keys.
3. Canonical provider search includes the catalog `provider.name` and aliases; non-canonical search keeps id and name and adds aliases.
4. `dashscope` owns the former Bailian/DashScope/千问云 names; `qwencloud` does not match `阿里云百炼` or `百炼`; `qwen-token-plan` explicitly keeps its product aliases without depending on `presetProviderId`. Distinct curated variants keep their own alias entries: `zai` does not inherit `BigModel`/`智谱AI` from `zhipu`, and `minimax-global` does not inherit `MiniMax CN`/`MiniMax 国内版` from `minimax`.
5. Provider-picker alias detection uses the shared `providerSearch.ts` matcher from the prerequisite bug fix and never weakens its raw, pinyin, or normalization rules. ModelSelector and local Agent alias matching uses the unchanged `getSearchMatchScore` model scorer with a weight-2 alias field, keeping literal punctuation semantics and no NFKC.
6. Settings global search continues to exclude provider entities by design. No display label, locale catalog, provider registry schema/data, endpoint, icon, or persisted data changes.
7. ProviderLogoPicker non-system icon keys remain outside alias coverage; this is an explicit exception covered by a test.

## Lifecycle, failure, and recovery

Alias data is static renderer data with pure lookup. There is no persistence, migration, network call, or background lifecycle.

| Event | Result |
| --- | --- |
| Alias entry missing or reverted | The provider remains searchable by current label, id, and catalog name; connectivity and credentials are unaffected. |
| `presetProviderId` is absent or unknown | Only id aliases apply; no prototype lookup occurs. |
| A preset instance without an own curated entry is copied | It inherits the preset aliases through `presetProviderId`. |
| Distinct curated provider variant | It uses only its own curated alias entry (for example `zai` and `minimax-global`) and does not inherit regional aliases from `presetProviderId`. |
| `qwen-token-plan` loses `presetProviderId` | Its explicit Qwen/Tongyi and Bailian aliases still resolve; it becomes canonical and its search string remains label, id, name, and aliases. |
| ProviderLogoPicker non-system icon key | Only the raw icon key and its label match; no provider alias applies. |
| Prerequisite normalization bug fix absent | Provider-picker surfaces lose the shared `providerSearch.ts` matcher and normalized provider search text; the alias layer stacks above the fix instead of duplicating normalization. ModelSelector and local Agent alias fields use the existing model scorer and do not depend on that fix. |
| Rollback | Reverting the alias commits restores the prior search terms; no data cleanup is needed. |

## Falsifiable assumptions and revisit conditions

- Users actually type former, English, company, or model-family names in both UI languages; usage or false-positive reports should drive trimming broad aliases such as `GPT`, `Google`, or parent-company names.
- Curated proper-noun aliases are specific enough to avoid noise across locales. If an alias causes false positives, add optional locale scoping or remove it rather than auto-indexing locale catalogs.
- Including catalog `provider.name` in canonical search is safe and useful. Revisit if registry names change or collide with user text.
- Matching all provider aliases in ModelSelector is acceptable when active searches rank provider/display groups by their strongest `getSearchMatchScore` result and preserve existing order for ties; revisit if searching `qwen` or `通义` still surfaces unwanted models from an aliased provider.
- Provider entities remain outside settings global search. Revisit only if the product explicitly asks for entity search there.
- `千问云` belongs to the mainland `qianwenai.com` platform (`dashscope`), not `qwencloud`; revisit only if official naming changes.
- `qwen-token-plan` Bailian aliases reflect its metadata links to Bailian/Model Studio; revisit if the product separates its naming from Bailian.

## Alternatives considered

- **Restore `阿里云百炼` as the display label or add a former-brand suffix.** This reverses #23704 and conflicts with the current `qianwenai.com` endpoints, metadata, and docs.
- **Put aliases in provider-registry schema/data.** Registry data is generated, CI enforces source sync in both directions, and it is a main/remote wire contract; aliases are renderer search UX only.
- **Automatically index all locale labels.** This adds stale translations as search noise and is not the dominant convention. Cross-language lookup uses explicit keywords/aliases such as Android `keywords`, Apple `kMDItemKeywords`, and VS Code original English command names.
- **Scope aliases by UI locale (for example, only zh UI matches 灵积).** UI language does not equal user language proficiency; bilingual users and the repository's settings-search aliases/`tEn` precedent argue for global curated aliases. Locale scoping can be added later if a specific term causes trouble.
- **Index providers in settings global search.** That search intentionally indexes settings rows and requires static DOM anchors; provider entities are data, not settings rows.
- **Map ProviderLogoPicker non-system icon keys to provider aliases.** It is a small icon-picker edge; document and test the limitation instead unless users report it.
- **Add aliases for every parent company and model family.** This bloats the table and increases noise; only high-confidence names documented by provider metadata, docs, or product naming are included.
- **Fold alias policy and data into the normalization bug fix.** Normalization is a direct behavior repair; alias naming policy and the curated table need their own review and can grow later, so it stays a separate Spec.
- **Split aliases into inheritable preset aliases and provider-specific regional aliases.** Two alias classes and conflict resolution would complicate the table for four registry variants; making curated ids authoritative keeps one table while UUID-derived copies still inherit `presetProviderId`.

## Proposal

This is delivered as one implementation PR stacked above the prerequisite normalization bug-fix PR and this Spec PR, after explicit human approval of the current Spec head.

Add `src/renderer/utils/providerAliases.ts` with alias keys typed as `SystemProviderId | 'claude-code' | 'openai-codex' | 'grok-cli'` and `getProviderSearchAliases` using `Object.hasOwn` guards, authoritative curated ids (merging `presetProviderId` only for derived ids without an own entry), and stable dedupe.

Alias data (global, curated):

- `dashscope`: `阿里云百炼`, `阿里雲百煉`, `阿里百炼`, `阿里百煉`, `百炼`, `百煉`, `大模型服务平台百炼`, `大模型服務平台百煉`, `阿里云`, `阿里雲`, `通义千问`, `通義千問`, `通义`, `通義`, `灵积`, `靈積`, `千问云`, `千問雲`, `千问AI平台`, `千問AI平台`, `Bailian`, `Alibaba Cloud`, `Aliyun`, `Model Studio`, `ModelStudio`, `DashScope`, `Qwen`, `Qianwen`, `Qwen AI Platform`, `Qianwen AI Platform`, `Tongyi`, `Tongyi Qianwen`, `Lingji`.
- `qwencloud`: `通义千问`, `通義千問`, `通义`, `通義`.
- `qwen-token-plan`: `通义千问`, `通義千問`, `通义`, `通義`, `千问`, `千問`, `阿里云百炼`, `阿里雲百煉`, `百炼`, `百煉`, `Bailian`. The Bailian aliases record the subscription product's metadata ownership; the Qwen/Tongyi aliases remain explicit if the pending branch removes `presetProviderId`. Platform-level aliases such as `千问云` and `千问AI平台` stay on `dashscope` only.
- Other documented aliases: `silicon` (`SiliconFlow`, `SiliconCloud`, `硅基流动`); `moonshot` (`Kimi`, `Moonshot AI`, `月之暗面`); `moonshot-global` (`Kimi`, `Moonshot AI`, `月之暗面`, `月之暗面海外版`); `zhipu` (`智谱`, `智谱AI`, `BigModel`, `GLM`, `ZhiPu`); `zai` (`智谱`, `智谱国际版`, `Zhipu`, `GLM`); `doubao` (`豆包`, `火山引擎`, `火山方舟`, `Volcengine`); `baidu-cloud` (`百度云`, `百度智能云`, `千帆`, `千帆大模型平台`, `Qianfan`, `文心一言`, `ERNIE`); `tokenhub` (`腾讯云`, `Tencent Cloud`); `mimo` (`小米`, `小米大模型`, `Xiaomi MiMo`); `modelscope` (`魔搭`, `魔搭社区`); `longcat` (`龙猫`, `美团`, `Meituan`, `LongCat AI`); `deepseek` (`深度求索`); `minimax` (`MiniMax CN`, `MiniMax 国内版`); `minimax-global` (`MiniMax 海外版`, `MiniMax Global`); `anthropic` (`Claude`); `openai` (`ChatGPT`, `GPT`); `gemini` (`Google`, `谷歌`, `Google Gemini`); `vertexai` (`Google Cloud`, `GCP`, `谷歌云`); `azure-openai` (`Microsoft`, `微软`, `Microsoft Azure`); `aws-bedrock` (`Amazon`, `亚马逊`); `grok` and `grok-cli` (`xAI`); `mistral` (`Mistral AI`); `together` (`Together AI`); `fireworks` (`Fireworks AI`); `jina` (`Jina AI`); `nvidia` (`英伟达`, `NVIDIA NIM`); `xirang` (`天翼云`, `息壤`, `CTyun`); `qiniu` (`七牛`, `七牛云`); `lanyun` (`蓝耘`, `蓝耘科技`); `stepfun` (`阶跃`, `阶跃星辰`); `ppio` (`派欧云`, `PPIO 派欧云`); `baichuan` (`百川`, `百川智能`, `Baichuan AI`).

Integration:

1. `getProviderSearchString` appends `provider.name` and `getProviderSearchAliases(provider)` in the canonical branch, and appends aliases in the non-canonical branch.
2. `ProviderLogoPicker` adds `getProviderSearchAliases(id)` to its haystack; non-system icon keys remain an explicit limitation.
3. `useModelSelectorData.ts` adds a provider-alias field `{ value: aliases.join(' '), weight: 2, allowAbbreviation: false, allowPinyin: true }` to both model and action scoring, precomputing the joined alias text per provider outside model loops. While a search is active it ranks matching provider/display groups by their strongest `getSearchMatchScore` result and orders rows inside a merged display group by score, preserving existing provider/display-group order for ties and when not searching. `groupLocalAgentModels.ts` adds the same alias field using `{ id: model?.providerId, presetProviderId: model?.presetProviderId }`; both local Agent option builders (`useLocalAgentModelSelection.ts`, including its selected fallback, and `useManagedLocalAgentDetails.ts`) carry `presetProviderId` from the source provider.
4. ProviderList, MinimalModelConnection, ProviderLogoPicker, PresetInstancePicker, and the Redaction Exemptions provider picker inherit aliases through the shared provider search text and matcher established by the prerequisite bug fix; ProviderLogoPicker and the Redaction picker import `providerSearch.ts` directly.
5. Tests: alias lookup/dedupe/preset inheritance/prototype safety/unknown ids; distinct curated variant isolation (`zai` vs `zhipu`, `minimax-global` vs `minimax`); `qwen-token-plan` explicit lookup without preset; dashscope alias matrix in simplified/traditional/English/pinyin queries; qwencloud positive and `阿里云百炼`/`百炼` negative; other documented provider aliases and openai non-match; canonical catalog-only name, derived instance, ModelSelector group ranking and alias matches; action alias, preset-instance alias, ProviderLogoPicker `bailian`/`qwen` raw-key limitation; group local Agent aliases including copied-instance projection; Redaction alias search.

## Compatibility and migration

- No database migration, persisted schema change, locale key change, registry wire change, or endpoint/icon change. Existing provider ids, credentials, model bindings, and endpoint overrides are untouched.
- Search behavior changes: provider lists may return additional matches via catalog name and curated aliases. ModelSelector matches provider aliases for unpunctuated queries (expanding all models of that provider as its display-name field already does) and, while a search is active, ranks matching provider/display groups and rows within merged display groups by strongest `getSearchMatchScore` result while preserving existing order for ties and when not searching.
- `ProviderLogoPicker` non-system icon keys (`bailian`, `qwen`, etc.) do not inherit provider aliases.
- Reverting the implementation PR restores prior search terms without data cleanup. The prerequisite normalization bug-fix PR is independent and can merge before this alias implementation.

## Acceptance criteria

- AC1 — ProviderList and MinimalModelConnection find dashscope by its curated aliases including 阿里云百炼, 阿里百炼, Bailian, Model Studio, DashScope, 灵积, 通义千问, 千问云, Qwen, Qwen AI Platform, Tongyi, and Lingji while display labels remain unchanged; the alias matrix covers simplified, traditional, and English forms (verification: renderer)
- AC2 — Alias lookup keeps curated provider ids authoritative and merges presetProviderId only for derived ids without an own entry, with dedupe and safety for unknown, empty, __proto__, and constructor keys; derived preset copies inherit aliases; distinct curated variants such as zai and minimax-global use only their own aliases; qwen-token-plan explicit aliases work without presetProviderId (verification: unit)
- AC3 — qwencloud matches 通义千问/通义 but not 阿里云百炼/百炼; 千问云 belongs only to dashscope; platform-level aliases are not attached to qwen-token-plan (verification: unit)
- AC4 — Documented aliases for Kimi/moonshot, Claude/anthropic, 腾讯云/Tencent Cloud/tokenhub, SiliconFlow/SiliconCloud/硅基流动/silicon, 火山引擎/火山方舟/Volcengine/doubao, 智谱/GLM/zhipu, 文心一言/ERNIE/baidu-cloud, Google/Gemini, 深度求索/deepseek, 小米/mimo, 魔搭/modelscope, and the other listed providers resolve from the curated alias lookup without an openai false positive; distinct curated variants stay scoped (zai does not match BigModel/智谱AI; minimax-global does not match MiniMax CN/MiniMax 国内版) (verification: unit)
- AC5 — Canonical provider search includes catalog provider.name and curated aliases (verified with a catalog-only query such as `platformcn`); non-canonical search keeps id and name and adds aliases; derived instances and catalog names are searchable (verification: unit)
- AC6 — Alias terms are searchable through ProviderList, MinimalModelConnection, ProviderLogoPicker, PresetInstancePicker, and the Redaction Exemptions provider picker via the shared normalized `providerSearch.ts` matcher; ModelSelector provider fields/actions and groupLocalAgentModels, including copied preset instances, resolve aliases through the unchanged `getSearchMatchScore` alias field (literal punctuation, no NFKC) (verification: renderer)
- AC7 — While searching, ModelSelector ranks matching provider/display groups by their strongest `getSearchMatchScore` result and orders rows within a merged display group by score, preserving existing provider priority and row order for ties and leaving order unchanged without a search; existing score tiers remain unchanged, so raw model-name hits rank ahead of raw alias-only hits while normalized-only model-name hits may rank behind raw alias hits (verification: renderer)
- AC8 — ProviderLogoPicker non-system icon keys (bailian and qwen) do not inherit provider aliases; searching 百炼 finds dashscope and neither bailian nor qwen, while literal `qwen` still matches the qwen icon key (verification: renderer)
- AC9 — Settings global search remains unchanged and does not index provider entities; no display label, i18n locale catalog, provider-registry schema/data, endpoint, or icon changes (verification: unit)
- AC10 — Each implementation PR runs scoped tests, oxlint/oxfmt on changed files, pnpm change:scope, and pnpm docs:affected; note format and pairing checks pass; the final layer moves this note to implemented with every AC mapped to actual verification evidence (verification: docs gate)
- AC11 — Regression tests cover alias lookup/prototype safety/preset inheritance, distinct curated variant alias isolation, dashscope and other provider alias matrices, qwen-token-plan, canonical/derived/catalog name, ModelSelector group ranking/action, local Agent copied-instance projection, ProviderLogoPicker raw icon keys, and Redaction alias matching (verification: unit | renderer)

## Risks

- The alias table can grow stale or noisy. Broad terms such as `GPT`, `Google`, `Amazon`, or parent-company names may match more than one provider or expand many ModelSelector results; keep curated sources in comments and revisit based on reports.
- Global aliases mean English UI users can match Chinese aliases such as `灵积` and Chinese UI users can match `Tencent Cloud`. This is intended for curated proper nouns but differs from locale-scoped keyword resources; optional locale scoping can be added later if needed.
- ModelSelector accepts all provider aliases, which can surface third-party models hosted by the same provider when a model-family alias is typed. Active search ranks matching provider/display groups by their strongest `getSearchMatchScore` result with existing priority as tie-break, but existing score tiers still let a raw alias hit outrank a normalized-only model-name hit; revisit if reports show noise.
- ProviderLogoPicker non-system icon keys remain outside alias coverage.
- Alias facts can drift with vendor rebranding; tests lock the current list and require updates with source notes.
- The pending `qwen-token-plan` preset-identity branch changes canonical-vs-derived behavior; explicit aliases avoid depending on the link, but tests should cover both shapes.
- The alias implementation depends on the prerequisite normalization bug fix for the shared provider-picker matcher and search text; ModelSelector and local Agent model groups keep the existing model scorer, and this Spec does not own normalization semantics.
- Spec-first process: implementation waits for explicit human APPROVED review on the current Spec PR head, and material edits to this note require renewed approval.
