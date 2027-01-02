# Agent Note: Normalize provider search text across provider pickers

Status: implemented

English | [中文](2027-01-01-provider-search-normalization.zh.md)

## Problem

Provider search is inconsistent across its entry points and does not tolerate missing whitespace or punctuation. `千问AI平台` does not match the dashscope label `千问 AI 平台`, and `newapi` does not match `New API` or `new-api`. ProviderList and MinimalModelConnection use `matchesSearchText` (lowercase substring plus pinyin initials), ProviderLogoPicker and PresetInstancePicker use a single substring, and the Redaction Exemptions provider picker relies on Combobox's default cmdk fuzzy filter (commandScore subsequence matching over the provider id and the English catalog name) with no localized label. ModelSelector already normalizes unpunctuated keywords but keeps literal punctuation semantics and has no NFKC.

## Decision

Add `src/renderer/utils/providerSearch.ts` with `normalizeProviderSearchText` (NFKC, lowercase, strip non-letter/number), `splitProviderQuery`, `matchesProviderSearchText`, `matchesProviderKeywords`, and `matchesProviderQuery`. In a keyword list, an empty keyword matches. A token that normalizes to empty is a separator ignored when at least one substantive token exists; a keyword list with non-empty tokens but no substantive token does not match, so exact labels such as `Qianwen AI platform - CN` still match while standalone punctuation stays rejected. Each substantive token tries the existing `matchesSearchText` and then a normalized substring. Keyword matching is AND across whitespace-split terms, and the haystack is normalized once per call.

Use the shared helpers from `src/renderer/utils/providerSearch.ts` (`matchKeywordsInProvider` and the new `matchPresetInstanceSearch`), re-exported by `providerDisplay.ts`. ProviderLogoPicker filters `${id} ${name}` with `matchesProviderQuery`. PresetInstancePicker uses `matchPresetInstanceSearch` with its source provider and name. The Redaction Exemptions provider picker uses `getProviderDisplayName` for the label and a `filterOption` over the provider search string, display name, catalog name, and id, while keeping the default label/value/description fallback for missing saved ids. Passing `filterOption` disables Combobox's cmdk default filter, so this picker now uses `matchesProviderQuery`'s contiguous matching (raw substring, pinyin initials, or normalized substring) instead of fuzzy subsequence matching. The model exemption picker is unchanged. Do not change `matchesSearchText`, `getSearchMatchScore`, provider-registry data, locale catalogs, display labels, or settings global search.

## Alternatives considered

- Extend global `matchesSearchText`: it affects about 27 renderer call sites and pinned tests such as `知识 库` plus `zsk` returning false.
- Reuse or change `model/search.ts` normalization: its literal punctuation contract (`org/model`, `c++`, `gpt :`) is pinned, and ModelSelector normalization skips punctuated keywords; a provider-scoped helper avoids changing it or adding a reverse dependency.
- Modify provider-registry schema or generated data: aliases and display search behavior are renderer UX, while the registry is a generated and remote wire contract.
- Add NFKC to ModelSelector's matcher: it would change documented literal behavior and is a separate concern; only the unpunctuated `千问AI平台` case is covered there.
- Leave the Redaction provider picker unchanged: it would remain unable to search by the localized provider name.
- Preserve cmdk's default fuzzy filter for the Redaction provider picker or add a picker-specific fuzzy fallback: it would keep non-contiguous abbreviations such as `qap` (`Qianwen AI platform - CN`) and `qc`/`ds` (`Qwen Cloud`, `DashScope`), but it reintroduces noisy short-query matches (`oa` matches 23 of 71 providers), leaves the picker as the only provider surface with fuzzy matching, and conflicts with `ModelSelector`, which already disables abbreviation matching for provider fields.

## Consequences

Provider-picker search surfaces share provider-aware normalization and pinyin initials; localized-label, alias, and normalized searches may return more matches, and entirely punctuation-only queries no longer match provider ids while punctuation separators inside meaningful queries still preserve exact-label matches. Because the Redaction Exemptions provider picker now uses `matchesProviderQuery` instead of cmdk's fuzzy filter, non-contiguous abbreviations such as `qap`, `qc`, `ds`, and `oai` no longer match there; this aligns it with the other provider pickers, while the model exemption picker keeps Combobox's default fuzzy filter. ModelSelector and local Agent model groups keep their existing model-search scorer and literal punctuation boundary. Redaction provider labels are localized for system providers while custom and missing saved options keep their behavior. No migration or persisted data change is needed. ProviderLogoPicker non-system icon keys remain searchable only by raw key/label. The later alias implementation stacks above this fix and reuses the shared matcher.

## Verification

- Regression — `src/renderer/utils/__tests__/providerSearch.test.ts`: empty/whitespace/punctuation keywords, punctuation separators in exact labels (`Qianwen AI platform - CN`, compact equivalent, en dash), standalone `-` rejection, NFKC full-width, missing whitespace/punctuation matches, pinyin initials, multi-keyword order, and raw-first behavior.
- Regression — `src/renderer/pages/settings/ProviderSettings/utils/__tests__/providerDisplay.test.ts`: canonical `千问 AI 平台` search text matches `千问AI平台`, PresetInstancePicker matcher, non-canonical id/name matching, and model-index extra text.
- Regression — `src/renderer/components/__tests__/ProviderLogoPicker.test.tsx`: normalized provider names/ids, multi-keyword and pinyin matching, and raw icon-key search.
- Regression — `src/renderer/pages/settings/ToolSettings/RedactionSettings/__tests__/RedactionSettings.test.tsx`: localized system provider label and normalized/id search still preserve the existing `Provider 14` and missing-option cases.
- Regression — `src/renderer/components/ModelSelector/__tests__/useModelSelectorData.test.ts`: `千问AI平台` matches a spaced provider display name through the existing normalized pass.
- Regression — `pnpm docs:check`, scoped oxlint/oxfmt, `pnpm change:scope --base origin/main`, and `pnpm docs:affected --base origin/main` validate the implemented bug-fix Agent Note, pairing, and change scope.
