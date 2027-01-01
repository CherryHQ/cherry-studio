# Agent Note: Normalize provider search text across provider pickers

Status: implemented

English | [中文](2027-01-01-provider-search-normalization.zh.md)

## Problem

Provider search is inconsistent across its entry points and does not tolerate missing whitespace or punctuation. `千问AI平台` does not match the dashscope label `千问 AI 平台`, and `newapi` does not match `New API` or `new-api`. ProviderList and MinimalModelConnection use `matchesSearchText` (lowercase substring plus pinyin initials), ProviderLogoPicker and PresetInstancePicker use a single substring, and the Redaction Exemptions provider picker uses Combobox's default substring over the English catalog name with no localized label. ModelSelector already normalizes unpunctuated keywords but keeps literal punctuation semantics and has no NFKC.

## Decision

Add `src/renderer/utils/providerSearch.ts` with `normalizeProviderSearchText` (NFKC, lowercase, strip non-letter/number), `splitProviderQuery`, `matchesProviderSearchText`, `matchesProviderKeywords`, and `matchesProviderQuery`. An empty keyword matches; a non-empty keyword that normalizes to empty (whitespace or punctuation only) does not; otherwise matching tries the existing `matchesSearchText` and then a normalized substring. Keyword matching is AND across whitespace-split terms, and the haystack is normalized once per call.

Use the shared helper in `providerDisplay.ts` `matchKeywordsInProvider` and a new `matchPresetInstanceSearch`. ProviderLogoPicker filters `${id} ${name}` with `matchesProviderQuery`. PresetInstancePicker uses `matchPresetInstanceSearch` with its source provider and name. The Redaction Exemptions provider picker uses `getProviderDisplayName` for the label and a `filterOption` over the provider search string, display name, catalog name, and id, while keeping the default label/value/description fallback for missing saved ids. The model exemption picker is unchanged. Do not change `matchesSearchText`, `getSearchMatchScore`, provider-registry data, locale catalogs, display labels, or settings global search.

## Alternatives considered

- Extend global `matchesSearchText`: it affects about 27 renderer call sites and pinned tests such as `知识 库` plus `zsk` returning false.
- Reuse or change `model/search.ts` normalization: its literal punctuation contract (`org/model`, `c++`, `gpt :`) is pinned, and ModelSelector normalization skips punctuated keywords; a provider-scoped helper avoids changing it or adding a reverse dependency.
- Modify provider-registry schema or generated data: aliases and display search behavior are renderer UX, while the registry is a generated and remote wire contract.
- Add NFKC to ModelSelector's matcher: it would change documented literal behavior and is a separate concern; only the unpunctuated `千问AI平台` case is covered there.
- Leave the Redaction provider picker unchanged: it would remain unable to search by the localized provider name.

## Consequences

All provider search surfaces share provider-aware normalization and pinyin initials; searches may return more matches, and punctuation-only keywords no longer match provider ids. Redaction provider labels are localized for system providers while custom and missing saved options keep their behavior. No migration or persisted data change is needed. ProviderLogoPicker non-system icon keys remain searchable only by raw key/label. The later alias implementation stacks above this fix and reuses the shared matcher. ModelSelector keeps its existing literal punctuation and non-NFKC boundary.

## Verification

- Regression — `src/renderer/utils/__tests__/providerSearch.test.ts`: empty/whitespace/punctuation keywords, NFKC full-width, missing whitespace/punctuation matches, pinyin initials, multi-keyword order, and raw-first behavior.
- Regression — `src/renderer/pages/settings/ProviderSettings/utils/__tests__/providerDisplay.test.ts`: canonical `千问 AI 平台` search text matches `千问AI平台`, PresetInstancePicker matcher, non-canonical id/name matching, and model-index extra text.
- Regression — `src/renderer/components/__tests__/ProviderLogoPicker.test.tsx`: normalized provider names/ids, multi-keyword and pinyin matching, and raw icon-key search.
- Regression — `src/renderer/pages/settings/ToolSettings/RedactionSettings/__tests__/RedactionSettings.test.tsx`: localized system provider label and normalized/id search still preserve the existing `Provider 14` and missing-option cases.
- Regression — `src/renderer/components/ModelSelector/__tests__/useModelSelectorData.test.ts`: `千问AI平台` matches a spaced provider display name through the existing normalized pass.
- Regression — `pnpm docs:check`, scoped oxlint/oxfmt, `pnpm change:scope --base origin/main`, and `pnpm docs:affected --base origin/main` validate the implemented bug-fix Agent Note, pairing, and change scope.
