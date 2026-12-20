# Agent Note: Tool calls state their purpose

Status: implemented

English | [中文](2026-11-12-tool-call-intent.zh.md)

## Problem

While a Pi or Pi Durable agent works, the user sees a stream of tool rows whose titles the renderer guesses from
the arguments. `ToolHeader.getCommandActivity` matches a Bash command against regular expressions, so
`cd ~/repo && grep -rn …` becomes "Switch folder" and `ls` becomes "View file list". The rows say what ran, not why
it ran. Most models fill that gap themselves with a short sentence before each call ("Now check the CI status"), but
DeepSeek models call tool after tool without one and keep their reasoning in a separate thinking block. With them the
user cannot tell what the agent is trying to achieve and loses trust in a long run.

## Decision

The [tool grouping decision](2026-12-18-tool-process-groups.md) supersedes the collection and display rules below. Pi Durable retains argument cleanup for older conversations. Tools that declare their own `intent` still receive it. The following sections record the original design and its verification.

### Original design

When a Pi or Pi Durable agent runs a DeepSeek model, every tool call carries an optional `intent` argument: one short
sentence, in the user's language, saying why the call is being made. The renderer shows it the way other models'
narration reads: a line of text above the tool row.

1. **Shared rule.** `@cherrystudio/agent-behavior` exports the argument name, the system-prompt guide,
   `offersToolIntent(modelId)` (true for DeepSeek model ids) and `createToolIntent()`, a factory for a transform taking
   a tool and whether to offer `intent`. When offered, the transform adds `intent: { type: "string" }` to an object
   schema that does not already declare it, without adding it to `required`. Either way it wraps `prepareArguments`
   so the argument is removed before the tool's own repair, schema validation, approval gates, hooks and execution, so
   a call that still carries `intent` after a model switch runs normally. Pi validates a copy, so the model's original
   call, with `intent`, stays in the native transcript and in the product message.
2. **Pi.** The `pi-coding-agent` patch gives `AgentSession.setToolTransform`, applied in `_applyToolLoadout`, the single
   point where built-in, custom, extension, MCP and activated deferred tools become the declared and executable set.
   `createAgentRuntimeSession` installs the shared transform for roots and children, offering `intent` and appending the
   guide to the system prompt only for a DeepSeek model.
3. **Pi Durable.** The `pi-durable` patch lets an extension declare `wrapTools(tool, model)`, applied in `resolveAgent`
   to every composed tool with the agent's model. Cherry's `cherry.behavior` extension carries the transform and a
   `tool_intent` prompt section that renders the guide only for a DeepSeek agent.
4. **Renderer.** A non-empty `intent` appears once above its own tool row. The outer title shows execution status.
5. **Disclosure.** The agent adapter opens live steps while completed history starts compact; Chat starts compact in both. An explicit choice takes priority, except that changing the thinking preference re-syncs reasoning-bearing completed groups (and their Thought rows) to the requested visibility.
6. **Grouping.** Calls with purposes remain separate and, in the original design, suppressed intervening reasoning in that run. Superseded in completed history: intervening reasoning stays visible there regardless of intents. In a live run, tool folds contain only tool items while reasoning renders as its own entry. Adjacent exploration without purposes groups by operation family.

The contract is soft: a model that ignores the guide, a schema that is not an object, and calls in sessions created
before this change all render as before.

## Alternatives considered

- **Offer `intent` to every model.** Models that already narrate between calls would say the same thing twice.
  Rejected; only DeepSeek models are offered it.
- **Wrap only the tools Cherry registers.** Needs a replacement for each Pi built-in tool and still misses tools
  that Pi extensions register themselves (tool search, codemode). Rejected for incomplete coverage.
- **Add `intent` to the provider request in the gateway.** The gateway sees several wire formats, and Pi validates
  tool arguments against the registered schema, whose built-in tools reject unknown properties. Rejected.
- **Strip `intent` in the `tool_call` / `beforeTool` hook.** Runs after schema validation, which fails for
  `additionalProperties: false` schemas. Rejected.
- **Ask DeepSeek to narrate in assistant text.** The text has no stable link to the call it explains, and parallel
  calls share one paragraph. Rejected.
- **Hard-code `intent` inside the vendor patches.** Leaves the rule untested in vendor `dist` code and duplicated
  across two engines. The patches expose a generic transform; the rule stays in Cherry code with tests.

## Consequences

DeepSeek agents in Pi and Pi Durable explain each step in the user's language. In live sessions with DeepSeek V4.1
Flash every call carried an intent (18 of 18 and 36 of 36 in two PR-review runs). Other models see no schema or prompt
change. Existing DeepSeek sessions see a one-time tool declaration change, which invalidates their prompt cache once.
Each request carries the guide and one short property per tool, and history carries each call's sentence. Upgrading
`pi-coding-agent` or `pi-durable` requires carrying the two patch hunks forward.

## Verification

- AC1 — `pnpm exec vitest run packages/agent-behavior/tests/orchestration/toolIntent.test.ts`: 11 tests pass, covering the offered schema, untouched non-object and self-declared schemas, intent removed before the tool's own repair whether or not offered, and `offersToolIntent` for DeepSeek and other model ids.
- AC2 — `pnpm exec vitest run packages/agent-runtime-pi/tests/session.test.ts`: a DeepSeek session declares `intent` on every tool and in the system prompt, gates and executes the call without it and keeps it in the transcript; another model's session declares neither and still runs a call carrying it.
- AC3 — `pnpm exec vitest run packages/agent-runtime-pi-durable/tests/toolIntent.test.ts`: a DeepSeek agent declares `intent`, gates, validates and executes without it and keeps it in the transcript; another agent declares neither and still runs such a call without errors.
- AC4 — `pnpm test:renderer src/renderer/components/chat/messages/blocks/__tests__/ToolBlockGroup.test.tsx` — A stated purpose appears only above its call.
- AC5 — `pnpm test:renderer src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx src/renderer/components/chat/messages/blocks/__tests__/ToolBlockGroup.test.tsx` — Agent shows live steps and starts completed history compact; Chat starts compact. Manual choices survive same-preference re-renders and settlement. Changing the thinking preference re-syncs reasoning-bearing completed groups.
- AC6 — `pnpm test:renderer src/renderer/components/chat/messages/blocks/__tests__/ToolBlockGroup.test.tsx src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx` — Distinct purposes stay separate. Reasoning visibility follows the user's thinking preference, not the presence of an intent in the run: completed-history Thought rows stay visible beside intent-bearing calls, and a manually closed tool fold does not hide sibling Thought rows after the preference re-opens the outer group.
