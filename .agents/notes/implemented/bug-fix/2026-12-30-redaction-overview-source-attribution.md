# Agent Note: Simplify redaction overview and resolve agent source attribution

Status: implemented

English | [中文](2026-12-30-redaction-overview-source-attribution.zh.md)

## Problem

The Privacy Redaction overview card split horizontal space with a decorative flow diagram that compressed the 7- and 30-day timeline bars. At the same time, agent requests routed through the gateway lacked `scope.assistant`, so audit rows and live events recorded a generic `Agent` label with a uniform robot icon, hiding which local CLI agent or Cherry agent sent each request.

## Decision

Remove `RedactionFlowDiagram`, its unused transit animations, and four obsolete i18n keys so the redacted count, range switcher, and timeline chart span the full width of the hero card.

Add optional attribution fields (`sourceAgentId`, `sourceAgentType`, `sourceAgentPresetId`, `sourceAgentAvatar`) to `RedactionAuditRecordSchema` (shared by `RedactionLiveEventSchema`). In `RedactionAuditService`, resolve agent metadata in one batched zero-migration join across `agent_session`, `agent`, `agent_provider_binding`, and `agent_provider` keyed by normalized `sessionId`. Populate those fields on write and live events in `privacyRedaction.ts`, enrich read paths and keyword search (replacing legacy `'Agent'` names on read and matching resolved agent or local preset names), and render `LocalAgentIcon` (with a muted preset hint when a custom name differs) or `AgentAvatarGlyph` in `RedactionIndicators.tsx`.

## Alternatives considered

Adding columns to `redaction_request_audit` for agent icon or preset metadata would require a schema migration and still leave pre-existing `'Agent'` rows unattributed. Keeping the flow diagram beside the sparkline left insufficient horizontal width for 30-day bars.

## Consequences

Existing audit rows immediately display their originating agent's current name and logo without a schema migration. If an agent is later deleted, new rows keep its persisted `sourceName` and fall back to the generic `Bot` icon.

## Verification

- Regression — `RedactionAuditService.test.ts` seeds an agent, local provider binding (`opencode`), session, and legacy `'Agent'` audit row to verify read-time enrichment, preset keyword search, detail responses, and overview source aggregation.
- Regression — `privacyRedactionFeature.test.ts` verifies agent attribution metadata flows into audit inserts and live events while falling back cleanly to `'Agent'` when unavailable.
- Regression — `OverviewHeroCard.test.tsx`, `AuditConsoleSection.test.tsx`, and `RedactionSettings.test.tsx` verify full-width timeline rendering, local CLI logo rendering with non-duplicating preset hints, and Cherry agent avatar rows.
- Regression — Live Electron dev inspection confirmed the full-width timeline chart and existing audit rows rendering OpenCode logos and names.
