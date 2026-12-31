# Agent Note: Simplify redaction overview and persist agent source attribution

Status: implemented

English | [中文](2026-12-30-redaction-overview-source-attribution.zh.md)

## Problem

The Privacy Redaction overview card split horizontal space with a decorative flow diagram that compressed the 7- and 30-day timeline bars. At the same time, agent requests routed through the gateway lacked `scope.assistant`, so audit rows and live events recorded a generic `Agent` label with a uniform robot icon, hiding which local CLI agent or Cherry agent sent each request. Joining historical rows through `agent_session.agent_id` would also misattribute past requests after a session is reassigned to a different agent.

## Decision

Remove `RedactionFlowDiagram`, its unused transit animations, and four obsolete i18n keys so the redacted count, range switcher, and timeline chart span the full width of the hero card.

Add optional attribution fields (`sourceAgentId`, `sourceAgentType`, `sourceAgentPresetId`, `sourceAgentAvatar`) to `RedactionAuditRecordSchema` (shared by `RedactionLiveEventSchema`) and append a nullable `source_agent_id` column (no foreign key) to `redaction_request_audit` via migration `0073_redaction_audit_source_agent_id`. At request time in `privacyRedaction.ts`, resolve the current session owner once, attach the attribution fields to live events, and persist `sourceAgentId` on the audit row.

In `RedactionAuditService`, resolve read-time agent metadata in one batched query keyed by the persisted `sourceAgentId` across `agent`, `agent_provider_binding`, `agent_provider`, and `agent_avatar_file_ref` (preferring `FileManager.getUrl(fileEntryId)` over emoji or derived Cherry IP fallbacks). Legacy rows where `source_agent_id` is `NULL` keep their persisted `sourceName` and generic attribution rather than inheriting a session's later owner. Render `LocalAgentIcon` (with a muted preset hint when a custom name differs) or `AgentAvatarGlyph` in `RedactionIndicators.tsx`, and include the resolved local preset name in Live event search in `AuditConsoleSection.tsx`.

## Alternatives considered

Joining historical audit rows through `agent_session.agent_id` avoids a migration, but rewrites history and search matches whenever a user switches the agent bound to a conversation. Storing a full copy of icon URLs and preset names in `redaction_request_audit` would duplicate mutable display fields instead of storing the immutable request-time `source_agent_id`.

## Consequences

New audit rows keep accurate request-time agent identity across session reassignment while reflecting updated uploaded avatars and local preset metadata. Legacy rows recorded before migration `0073` stay honestly attributed as recorded (`Agent`) instead of risking misattribution. If an agent is later deleted, rows retain their persisted `sourceName` and `sourceAgentId` and fall back to the generic `Bot` icon.

## Verification

- Regression — `RedactionAuditService.test.ts` covers session reassignment across list, detail, keyword search, overview sources, and distinct values; legacy `NULL`-owner rows staying generic; local agent preset search by persisted `sourceAgentId`; and uploaded `agent_avatar_file_ref` precedence over stored emoji avatars.
- Regression — `privacyRedactionFeature.test.ts` verifies `sourceAgentId` is persisted to `enqueueRequestAudit` and attribution metadata flows into live events.
- Regression — `OverviewHeroCard.test.tsx`, `AuditConsoleSection.test.tsx`, and `RedactionSettings.test.tsx` verify full-width timeline rendering, local CLI logo rendering with non-duplicating preset hints, uploaded `<img>` avatars, and Live search matching resolved local preset names.
- Regression — Live Electron dev inspection confirmed the full-width timeline chart and agent source display layout.
