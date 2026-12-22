/**
 * Decide which tools to defer behind `tool_search`. See
 * `docs/dev/references/ai/tool-registry.md` for the design (threshold,
 * gates, defer policies).
 */

import { countToolTokens } from '@main/ai/tokens/footprint'
import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/ai/builtinTools'

import { serializeToolSchema } from '../meta/schemaStub'
import type { ToolEntry } from '../types'

const DEFER_THRESHOLD_PCT = 10
const FALLBACK_CONTEXT_WINDOW = 32_000

/** Static cost of `tool_search` + `tool_inspect` + `tool_invoke` + DEFERRED_TOOLS header. */
const META_TOOLS_OVERHEAD_TOKENS = 500

/** Below this the meta-tools round-trip costs more than inlining. */
const MIN_AUTO_DEFER_COUNT = 5

export interface ShouldDeferResult {
  readonly deferredNames: ReadonlySet<string>
  readonly threshold: number
}

export interface ShouldDeferOptions {
  /**
   * Opt-in Code Mode (issue #25379): defer every `auto` candidate regardless
   * of the token threshold / minimum-count gates so the search + exec path is
   * always available on small-context local models. `never` entries (notably
   * approval-gated tools) are still never deferred. `generate_image` is also
   * exempt: its generated-image part carries the inline preview and Markdown
   * export, and nested execution emits only the outer `tool_exec` part, so
   * forced deferral would lose both (the exec adapter refuses it nested).
   */
  readonly forceDeferAuto?: boolean
}

export async function shouldDefer(
  entries: readonly ToolEntry[],
  contextWindow: number | undefined,
  options?: ShouldDeferOptions
): Promise<ShouldDeferResult> {
  const ctx = contextWindow && contextWindow > 0 ? contextWindow : FALLBACK_CONTEXT_WINDOW
  const threshold = Math.floor(ctx * (DEFER_THRESHOLD_PCT / 100))

  const alwaysDeferred = entries.filter((e) => e.defer === 'always')
  const autoCandidates = entries.filter((e) => e.defer === 'auto')

  const autoDeferred = await resolveAutoDeferred(autoCandidates, threshold, options?.forceDeferAuto === true)
  const deferredNames = new Set([...alwaysDeferred, ...autoDeferred].map((e) => e.name))

  return { deferredNames, threshold }
}

/**
 * Whether the auto pool is worth deferring. Returns `[]` for a pool below the minimum count
 * **without serializing any schema** — under `MIN_AUTO_DEFER_COUNT` the meta-tools round-trip
 * can never pay off, so the (async, per-tool) cost estimate is pure waste there.
 */
async function resolveAutoDeferred(
  autoCandidates: readonly ToolEntry[],
  threshold: number,
  forceDeferAuto = false
): Promise<readonly ToolEntry[]> {
  if (autoCandidates.length === 0) return []
  // Code Mode opt-in: expose the search + exec path even for tiny pools where
  // the meta-tools round-trip would otherwise cost more than inlining. The
  // point is enabling single-cell fan-out on small-context local models.
  // `generate_image` stays inline (see ShouldDeferOptions): a direct part is
  // what the renderer preview and image export consume.
  if (forceDeferAuto) return autoCandidates.filter((e) => e.name !== GENERATE_IMAGE_TOOL_NAME)
  if (autoCandidates.length < MIN_AUTO_DEFER_COUNT) return []
  const autoCost = await estimateAutoTokens(autoCandidates)
  return autoCost > threshold && autoCost > META_TOOLS_OVERHEAD_TOKENS ? autoCandidates : []
}

/**
 * Token cost of the auto-defer pool — name + `tool.description` + the canonical JSONSchema of
 * `tool.inputSchema`. `serializeToolSchema` normalizes Zod / `jsonSchema()` wrappers to the
 * exact schema the model receives (undefined on failure → name+description only). It shares
 * `countToolTokens` (schema normalization + per-tool formula) with the gateway estimator, but
 * deliberately uses `tokenx` — this is a defer/inline *gate*, not a budget, so it does not need
 * the gateway's per-dialect BPE tokenizer (o200k etc.) and their absolute counts may differ.
 */
async function estimateAutoTokens(entries: readonly ToolEntry[]): Promise<number> {
  const perEntry = await Promise.all(
    entries.map(async (entry) => {
      const tool = entry.tool as { description?: string; inputSchema?: unknown }
      const schema = await serializeToolSchema(tool.inputSchema)
      return countToolTokens({ name: entry.name, description: tool.description, schema }, tokenxTokenizer)
    })
  )
  return perEntry.reduce((sum, tokens) => sum + tokens, 0)
}
