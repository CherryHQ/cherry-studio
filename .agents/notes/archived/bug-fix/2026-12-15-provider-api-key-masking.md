# Agent Note: Mask provider API keys during editing

Status: implemented

English | [中文](2026-12-15-provider-api-key-masking.zh.md)

## Problem

In #27862, editing a saved provider API key exposed the full key on screen even when the user only wanted to change its label.

## Decision

Each new or existing key opens in a password input bound to `draft.key`. Show and Hide change only the input type. Visibility belongs to `ApiKeyDraftRow` and ends when the row unmounts.

## Alternatives considered

Putting mask characters in the draft risks saving them over the credential. Sharing visibility across rows could expose the next key without a new request.

## Consequences

Label-only edits submit the original key through the existing validation path. Masking prevents accidental on-screen disclosure. The renderer still holds the key.

## Verification

- Regression — `ProviderApiKeyListDrawer.test.tsx`: Checks initial masking, reversible visibility, independent sessions, label-only saves, invalid drafts and new keys.
