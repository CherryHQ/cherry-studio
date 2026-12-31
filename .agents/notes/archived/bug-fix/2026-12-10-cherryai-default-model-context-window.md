# Agent Note: Give the CherryAI default model a context window and parse its overflow error

Status: implemented

English | [中文](2026-12-10-cherryai-default-model-context-window.zh.md)

## Problem

The built-in default model `cherryai::qwen` was seeded with `contextWindow: null`. The provider registry had no entry for it, and the seeder only inserted a missing row. With a null window, several safeguards were off for this model:

- window-relative context budgets
- in-loop compaction and its overflow-recovery middleware
- durable compaction
- Claude Code's `CLAUDE_CODE_MAX_CONTEXT_TOKENS`

As a result, an Agent session could grow to about 586K tokens against the endpoint's 262,144-token limit. The endpoint then rejected every turn.

`/compact` could not recover the session either. The endpoint reports the overflow as `The input (N tokens) is longer than the model's context length (M tokens)`. The API gateway did not recognize that wording, so it never rewrote the error to Anthropic's `N tokens > M maximum`. Claude Code needs that form to size its compaction, so it failed with `native-failed` (#27130).

## Decision

- Declare the window Cherry Studio knows the CherryAI endpoint enforces, 262,144 tokens, as `CHERRYAI_DEFAULT_MODEL_CONTEXT_WINDOW`.
- Seed the default model with that window. The changed seed hash re-runs the seeder on existing installs; it backfills the window only when the stored value is null, so a window the user set is kept.
- Extend the gateway's overflow-count parsing to recognize the endpoint's wording.

## Alternatives considered

- **A generic fallback window for every model that declares none.** This would also change budgets and compaction timing for user-added models whose real limit Cherry does not know. That is a broader behavior change and would be the wrong value for small local models (see #22138).
- **Reading the window from server metadata.** The CherryAI endpoint exposes no model metadata route, so there is nothing to sync from.
- **Fixing only the gateway wording.** Claude Code could then recover once a session overflows, but proactive compaction would stay off and every overflow would still fail one turn first.

## Consequences

The window is a client-side constant, so it must change if the CherryAI endpoint changes its model or limit. The backfill replaces only null values. A later change to the constant therefore does not reach installs that already stored the old value; that change needs its own upgrade step.

## Verification

- Regression — `src/main/data/db/seeding/seeders/__tests__/cherryaiDefaultModelSeeder.test.ts`: a fresh seed stores the window, a null window on an existing row is backfilled, and a user-set window is preserved.
- Regression — `src/main/features/apiGateway/__tests__/errors.http.test.ts`: the CherryAI overflow wording reaches Claude Code as `Prompt is too long: 586107 tokens > 262144 maximum` over both HTTP and SSE.
