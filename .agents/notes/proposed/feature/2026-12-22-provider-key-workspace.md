# Agent Note: Manage a filtered set of saved provider keys

Status: proposed

English | [中文](2026-12-22-provider-key-workspace.zh.md)

## Problem

In the [key drawer](../../../../src/renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiKeyListDrawer.tsx), finding an entry and changing the active set are separate tasks. A user with hundreds of entries cannot safely infer whether “only these” will also disable items hidden by a filter. This is separate from adding entries in [the import proposal](https://github.com/CherryHQ/cherry-studio/pull/28762).

## Proposal

Paginate by 32. Support label, masked suffix, enabled state, list position (`#12-15,#27`) and enabled-pool position (`@2`). Keep selections by stable ID across pages, clear them on filter or provider changes and distinguish this page from all matches. Keep [editing masked](../../implemented/bug-fix/2026-12-15-provider-api-key-masking.md). Use keyboard-accessible controls, compact layouts and reduced-motion feedback.

Preview counts for enable, disable and exclusive activation, including hidden entries affected. Require a separate confirmation for deletion. Ask [ProviderService](../../../../src/main/data/services/ProviderService.ts) to recheck identity, eligibility and revision in the write transaction. Reject stale scope as a whole. Keep one session-only restore point per provider before the first consecutive exclusive change. Never restore a removed or unsafe entry. Offer an explicit next-start action for a currently enabled entry with a last-start marker; navigation alone must not change rotation.

## Alternatives considered

- Loop over visible rows. This misses other pages and can leave a partially updated set.
- Save the entire list for undo. This duplicates secrets and can resurrect deleted entries.

## Acceptance criteria

- AC1 — In 1,000 synthetic entries, a range query and cross-page selection use stable IDs. Changing the filter clears the selection without exposing full keys. (verification: renderer, owner: provider settings)
- AC2 — Enabling matches leaves other entries intact. Exclusive activation counts hidden changes. A concurrent edit or rejected transaction leaves the full set unchanged. (verification: integration, owner: ProviderService)
- AC3 — Consecutive exclusive changes restore the original eligible set before restart. A stale start marker cannot redirect the next call. Deleting an entry requires its own confirmation. (verification: integration, owner: key management)

## Risks

Hidden changes can surprise users. Warn before disabling the last enabled entry. Store IDs rather than credentials in selection and restore metadata.
