# Agent Note: Scope problem-report chat attachments to the errored conversation

Status: implemented

English | [中文](2026-11-20-problem-report-chat-consent.zh.md)

## Problem

Submitting an ordinary problem report could attach chat history from unrelated conversations in the last 24 hours.

## Decision

Omit chat history from ordinary reports. Keep message-error attachments off by default and scope them to the affected conversation. The [session context attachment](../feature/2026-11-29-error-report-session-context.md) supersedes the original 24-hour message history scope.

## Alternatives considered

- Offering an opt-in for all recent conversations would still expose unrelated messages.

## Consequences

Local diagnostic exports retain their own source selection.

## Verification

- Regression — `DiagnosticBundleService.test.ts` verifies archive contents for both conversation types, and the renderer tests verify the opt-in and error-report handoff.
