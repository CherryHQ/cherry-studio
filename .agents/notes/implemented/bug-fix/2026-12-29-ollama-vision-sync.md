# Agent Note: Refresh vision on saved Ollama tags during model sync

Status: implemented

English | [中文](2026-12-29-ollama-vision-sync.zh.md)

## Problem

Ollama can replace the model behind a tag. Sync showed the new vision capability, but an existing tag skipped creation and kept its original text-only configuration after reload.

## Decision

The model drawer sends confirmed vision IDs in the optional `ollamaVisionIds` field of the existing provider reconcile request. The main process reads the provider and its current rows inside the write transaction. It adds image recognition only to matching custom Ollama models without an explicit input modality choice. The saved choice includes an explicitly empty list.

## Alternatives considered

Replacing a capability list from the renderer can overwrite an edit made during discovery. The renderer also cannot distinguish an explicit opt-out from historical defaults. Recreating rows could discard unrelated settings.

## Consequences

Sync can add vision without changing model membership. The operation is idempotent and leaves presets alone. A failed inspection can omit vision, so sync never removes it. A user who switches a tag back to a text-only model can disable image input manually.

## Verification

- Regression — `useProviderModelPullReconcile.test.ts` checks that sync reports vision IDs without writing a stale list of capabilities.
- Regression — `models.test.ts` checks that the handler rejects another provider's IDs.
- Regression — `ModelService.test.ts` covers persisted capabilities, repeat sync, explicit opt-outs, preset protection and provider isolation against SQLite.
