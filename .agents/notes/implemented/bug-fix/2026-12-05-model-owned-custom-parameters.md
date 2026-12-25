# Agent Note: Model-owned custom parameters

Status: implemented

English | [中文](2026-12-05-model-owned-custom-parameters.zh.md)

## Problem

An Assistant's custom parameters followed the Assistant into every request. Switching models could send fields meant for the previous model or provider, including arbitrary wire fields outside the model capability checks.

## Decision

Each editable provider-model row owns its custom parameters. The AI SDK request builder reads the selected row, including on model fallback. Call overrides and final compatibility filtering retain their precedence.

The database migration groups active Assistants' settings by saved provider-model ID and parameter name. For each name, the last value in an Assistant's list represents that Assistant. A value moves to the model when all configured values agree in their stored type and value. After transferring agreed values, the migration removes the obsolete key from every Assistant.

## Alternatives considered

- Extending the compatibility filter covers known parameters. Arbitrary provider fields can have overlapping names with different meanings.
- Choosing the latest Assistant when values conflict would make its setting take effect for other Assistants without a deliberate choice.

## Consequences

Text requests built for the same provider-model row share its custom values. Conflicting values and values without an editable target are discarded during upgrade.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts`: verifies an A → B → A switch on HTTP request bodies and sampling isolation on model fallback.
- Regression — `pnpm test:main src/main/data/db/__tests__/modelCustomParametersMigration.test.ts`: upgrades a populated historical database, moves agreed values, removes the obsolete Assistant field, and preserves a later edit when migrations are rerun.
