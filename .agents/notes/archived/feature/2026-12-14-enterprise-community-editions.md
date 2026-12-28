# Agent Note: Enterprise and Community edition comparison

Status: implemented

English | [中文](2026-12-14-enterprise-community-editions.zh.md)

## Problem

Encountering Enterprise information left users asking how it differs from the standard product. The non-Enterprise name was inconsistent (`Personal edition` in the issue vs `Community Edition` in `README.md` licensing), and no canonical comparison existed at Enterprise discovery points (`AboutSettings` Enterprise row, `README.md` Enterprise section).

## Decision

Use `Community Edition` as the canonical non-Enterprise name and `Enterprise Edition` for the commercial offering. The canonical detailed comparison lives in website docs at `docs/website/content/contact-us/editions-comparison.md` (zh-cn) and `docs/website/content/i18n/english/contact-us/editions-comparison.md` (en), registered in both `SUMMARY.md` files under About.

The comparison covers deployment model, administration/identity, data boundaries, support, licensing/cost, update policy, and compatibility in one scannable three-column table. Unknown or plan-dependent cells say `varies by agreement` / `to be announced` instead of being omitted, and a hint states an unlisted capability is not automatically unavailable.

Discovery points link to it: `AboutSettings.tsx` adds a `settings.about.editions.title` row (`Scale` icon) opening the language-aware docs URL (`/docs/zh-cn/...` for zh, `/docs/en/...` otherwise) next to the existing Enterprise row, and `README.md` adds a summary table plus links to both language pages. No Enterprise capabilities or pricing were defined or changed.

## Alternatives considered

- **Keep `Personal edition` as a formal name:** rejected. `README.md` License and the AGPL `Community Edition` wording are the existing contract; introducing `Personal` adds a third label.
- **Canonical page on the external Enterprise site only:** rejected. Website docs sync (`docs/website/content/`) keeps zh-cn/en paired, reviewable, and linkable from app and README.
- **Wide in-app comparison table:** rejected. A second `AboutLinkRow` keeps desktop/mobile layouts intact and points to one canonical page.

## Consequences

- Users see `Community vs Enterprise` in Settings About and a summary in `README.md`, both reaching the same canonical page.
- `settings.about.editions.title` exists in all 18 renderer locales with completed translations (en + zh-cn/zh-tw/ja-jp localized, remaining 14 locales translated to match each locale's Enterprise wording).
- Docs changes stay inside syncable `content/`, `SUMMARY.md` files; no mobile guides removed, no generated output edited.

## Verification

- AC1 — `pnpm vitest run src/renderer/pages/settings/AboutSettings/__tests__/AboutSettings.test.tsx`: 12 passed, including language matrix asserting official, Enterprise, and locale-prefixed comparison URLs per locale with immediate per-click assertions.
- AC2 — `pnpm i18n:check`: passed (141580 translations), all locales carry the new key in sorted order.
- AC3 — `pnpm test:scripts scripts/websiteDocs/content.test.ts`: 15 passed; new pages exist in both trees and both SUMMARY files.
- AC4 — `git diff --check` clean; `pnpm exec oxlint` on touched TSX clean; tables use explicit varies/to-be-announced cells plus unlisted-capability hint.
- AC5 — Pending Electron before/after capture of Settings About on desktop and 360px widths (draft gap); layout reuses `SettingsContentColumn`/`SettingGroup` with no wide in-app table.
