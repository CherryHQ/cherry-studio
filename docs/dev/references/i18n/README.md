---
description: Internationalization (i18n) domain contract — locale catalog ownership, flat-key & plural model, validation invariants, anti-patterns, and navigation
sources:
  - src/renderer/i18n
  - src/main/i18n/locales
  - scripts/i18n-sync.ts
  - scripts/i18n-check.ts
  - scripts/i18n-renderer-keys.ts
  - scripts/i18n-key-format.ts
  - scripts/i18n-plurals.ts
  - scripts/i18n-glossary.json
---

# Internationalization (i18n) Reference

English | [中文](README.zh.md)

Cherry Studio manages user-visible localization through independent flat JSON catalogs for the renderer and main processes, anchored on `en-us.json` and verified deterministically by repository i18n scripts.

## Ownership & ACL

- **Renderer & Main catalogs (`src/renderer/i18n/locales/`, `src/main/i18n/locales/`)**: Independent locale directories. Both treat `en-us.json` as the canonical source of truth (`TRANSLATION_BASE_LOCALE` overrides only for explicit validation) and `zh-cn.json` as semantic translator context.
- **Sync, check, and plural tooling (`scripts/i18n-sync.ts`, `scripts/i18n-check.ts`, `scripts/i18n-key-format.ts`, `scripts/i18n-plurals.ts`, `scripts/i18n-renderer-keys.ts`)**: Own locale key scaffolding, lexicographic sorting, key-format validation, plural-category enforcement, unused-key detection, and hardcoded-string scanning.
- **Terminology registry (`scripts/i18n-glossary.json`)**: Hand-maintained authority for `doNotTranslate` protected product/protocol names (enforced by `pnpm i18n:check`) and per-locale guidance `terms`.
- **Static label maps (`src/renderer/i18n/label.ts`)**: Map finite dynamic values to static translation keys so editors and unused-key scanners track every referenced key.

## Domain model

- **Flat dotted catalogs**: Every locale file is a flat JSON object (`keySeparator: false` in i18next) sorted lexicographically over the full dotted key path, making keys greppable and merge-friendly.
- **CLDR plural forms**: `en-us.json` carries `<key>_one` and `<key>_other`; other locales may declare language-valid `Intl.PluralRules` suffixes (e.g., `_few`, `_many`), while `COMPLETE_PLURAL_LOCALES` (`scripts/i18n-plurals.ts`) require every category for that language.
- **Independent usage analysis**: Renderer keys are scanned across renderer, main, shared, and package source (since main can emit renderer keys), whereas main keys count only literal `t()` calls imported from `@main/i18n` in production main source.

### Translation Completion in Pull Requests

Every PR that adds or edits user-visible text must ship synchronized, translated locale files across both catalogs (CI never translates automatically):

1. Add the canonical English text in `en-us.json` and an accurate Chinese reference in `zh-cn.json`.
2. Verify the new string renders properly in English and Chinese.
3. Run `pnpm i18n:sync` to scaffold missing keys with `[to be translated]` and sort keys.
4. Translate every `[to be translated]` entry across all locales, preserving `{{interpolation}}`, `<Trans>` tags, `$t()` references, and `scripts/i18n-glossary.json` protected terms.
5. Run `pnpm i18n:check` and `pnpm i18n:unused:check` before committing. See [i18n Workflow and Tooling Guide](./workflow-and-tooling.md#translation-completion-in-pull-requests) for the full CI gate and translation prompt.

## Invariants

- `INV-I18N-01` — All renderer and main locale catalogs are flat JSON objects whose keys contain at least two non-empty dot-separated segments without whitespace and stay sorted lexicographically. (Enforced by: `scripts/__tests__/i18n-key-format.test.ts`, `scripts/i18n-check.ts`)
- `INV-I18N-02` — Every locale stays synchronized with `en-us.json` (zero uncommitted `pnpm i18n:sync` diff), and every translation preserves `{{interpolation}}` variables, `<Trans>` tags/attributes, `$t()` references, and `doNotTranslate` terms with no leftover placeholders or translator notes. (Enforced by: `scripts/__tests__/i18n-check-values.test.ts`, `scripts/i18n-check.ts`)
- `INV-I18N-03` — Plural keys obey each locale's `Intl.PluralRules` categories: unsupported forms are rejected, complete-plural locales carry every required category, and deleting an English `_other` key deletes its locale-only siblings. (Enforced by: `scripts/__tests__/i18n-plurals.test.ts`)
- `INV-I18N-04` — Production `t()` calls avoid dynamic template literals, and every renderer or main catalog key is statically referenced in source so unused keys fail CI. (Enforced by: `scripts/lint/i18n.mjs`, `scripts/__tests__/i18n-check-unused.test.ts`, `scripts/__tests__/i18n-main-keys.test.ts`)
- `INV-I18N-05` — User-visible UI text must live in locale catalogs rather than hardcoded source literals. (Enforced by: `scripts/__tests__/i18n-check-hardcoded-strings.test.ts`)

## Deprecated & Anti-patterns

- **Nested JSON locale objects**: Never nest keys in locale JSON; `keySeparator: false` expects literal dotted keys.
- **Template strings in `t()`**: Never pass `` t(`prefix.${key}`) `` — use an explicit static value-to-key map (`src/renderer/i18n/label.ts`) so i18n Ally and unused-key checks can resolve keys.
- **Unreviewed `i18n:extract` / `i18n:lint` rewrites**: Not part of the canonical workflow; never run them to bulk-rewrite catalogs without reviewing scope.
- **Unresolved placeholders or translated markers**: Never leave `[to be translated]`, translated markers, or explanatory notes in locale files.

## Documentation map

| Document | Scope |
| --- | --- |
| [i18n Workflow and Tooling Guide](./workflow-and-tooling.md) | i18n Ally setup, flat-key/static-map examples, full script command table, unused-key cleanup workflow, plural rules, and PR translation prompt |
| [Bilingual Documentation Contract](../../i18n/README.md) | Pairing contract for repository Markdown docs (`.md` / `.zh.md` / `.i18n.yaml`) |
| [Documentation Terminology](../../i18n/terminology.md) | Generated English/Chinese terminology table synchronized with `scripts/i18n-glossary.json` |
| [i18n Glossary](../../../../scripts/i18n-glossary.json) | Source-of-truth `doNotTranslate` list and per-locale terminology guidance |
