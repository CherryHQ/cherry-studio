/**
 * Persistence backend strategy — the storage-specific half of
 * `PersistenceListener`. Concrete backends live near the storage domain
 * they write to; stream-manager only owns the generic contract.
 *
 * The listener attaches error parts, terminalizes interrupted parts, and
 * extracts message-owned runtime stats before calling the backend — backends
 * never synthesise UIMessages or repeat projection logic.
 */

import { hasAnthropicThinkingCredential } from '@main/ai/messages/anthropicThinking'
import type { CherryMessagePart, CherryUIMessage, MessageRuntimeStatsInput } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'
import {
  type AgentTaskEventPartData,
  type CherryReasoningMeta,
  hasRenderableAnswer as hasSharedRenderableAnswer,
  hasRenderableTurnContent as hasSharedRenderableTurnContent,
  isReasoningWithoutAnswer as isSharedReasoningWithoutAnswer,
  readCherryMeta,
  withCherryMeta
} from '@shared/data/types/uiParts'

const TERMINAL_TOOL_STATES: ReadonlySet<string> = new Set(['output-available', 'output-error', 'output-denied'])

function isToolPart(part: CherryMessagePart): boolean {
  const t = part.type
  return t.startsWith('tool-') || t === 'dynamic-tool'
}

/**
 * Drop transient status parts that must never reach storage. `data-retry`
 * (model retry/fallback status) is emitted live for the renderer but is not
 * part of the assistant's answer, so it is stripped before persistence.
 * Returns the same array reference when nothing was removed.
 */
export function stripTransientStatusParts(parts: CherryMessagePart[]): CherryMessagePart[] {
  const filtered = parts.filter(
    (part) => part.type !== 'data-retry' && part.type !== 'data-prompt-progress' && part.type !== 'data-runtime-status'
  )
  return filtered.length === parts.length ? parts : filtered
}

export function finalizeInterruptedParts(
  parts: CherryMessagePart[],
  status: 'success' | 'paused' | 'error'
): CherryMessagePart[] {
  if (status === 'success') return parts
  const interruptionReason = status === 'paused' ? 'Interrupted by user' : 'Stream errored'
  const taskError = status === 'paused' ? interruptionReason : `${interruptionReason} before task completed`
  const toolError = status === 'paused' ? interruptionReason : `${interruptionReason} before tool completed`
  return parts.map((part) => {
    if (part.type === 'data-compaction-anchor' && part.data.status === 'compacting')
      return { ...part, data: { ...part.data, status: 'skipped' } }

    // A `text` part left `streaming` by a mid-response failure renders as a still-typing
    // cursor instead of the truncated sentence the user actually received.
    if (part.type === 'text') {
      return part.state === 'streaming' ? { ...part, state: 'done' } : part
    }

    if (part.type === 'reasoning') {
      if (part.state === 'streaming') {
        const cherry = readCherryMeta(part)
        const startedAt = cherry?.startedAt
        const thinkingMs = cherry?.thinkingMs

        let patch: Partial<CherryReasoningMeta> = {}
        if (typeof startedAt === 'number' && Number.isFinite(startedAt) && !Number.isFinite(thinkingMs)) {
          patch = {
            thinkingMs: Math.max(0, Date.now() - startedAt)
          }
        }

        // TODO(stream-manager-redesign): AI SDK's ReasoningUIPart currently only supports 'streaming' | 'done'.
        // Investigate expanding the state machine with an 'error' terminal state.
        return withCherryMeta(
          {
            ...part,
            state: 'done'
          },
          patch
        )
      }
      return part
    }

    if (part.type === 'data-agent-task-event') {
      const taskPart = part as CherryMessagePart & { data: AgentTaskEventPartData }
      if (taskPart.data.status !== 'in_progress') return part
      return {
        ...taskPart,
        data: {
          ...taskPart.data,
          status: 'error',
          error: taskPart.data.error ?? taskError
        }
      } as CherryMessagePart
    }

    if (!isToolPart(part)) return part
    const toolPart = part as CherryMessagePart & { state?: string; errorText?: string }
    if (toolPart.state && TERMINAL_TOOL_STATES.has(toolPart.state)) return part
    return {
      ...toolPart,
      state: 'output-error',
      errorText: toolPart.errorText ?? toolError
    } as CherryMessagePart
  })
}

/**
 * Whether a terminal message holds reasoning content but no answer — the
 * silent blank state from #19314 (reasoning finished, final answer missing).
 * Delegates to the shared owner (`@shared/data/types/uiParts`), which also
 * owns `hasRenderableTurnContent` below; `PersistenceListener` treats this as
 * an empty turn and downgrades it with the shared `turn.no_content` sentinel.
 */
export function isReasoningWithoutAnswer(parts: readonly CherryMessagePart[] | undefined): boolean {
  return isSharedReasoningWithoutAnswer(parts)
}

/**
 * Whether terminal parts carry a user-visible answer (stricter than
 * {@link hasRenderableTurnContent}: reasoning alone does not count).
 * Delegates to the shared owner in `@shared/data/types/uiParts`.
 */
export function hasRenderableAnswer(parts: readonly CherryMessagePart[] | undefined): boolean {
  return hasSharedRenderableAnswer(parts)
}

/**
 * Drop parts that carry no renderable content — empty/whitespace-only `text`
 * and `reasoning` parts. The AI SDK accumulator can leave these behind at step
 * boundaries (e.g. a final text step that produced no output); persisting them
 * yields invisible message blocks that still inject layout spacing on render.
 * Empty reasoning with provider replay state must survive storage.
 *
 * Returns the original array by reference when nothing is dropped, so a clean
 * turn keeps a stable identity (matching `finalizeInterruptedParts`).
 */
export function dropEmptyContentParts(parts: CherryMessagePart[]): CherryMessagePart[] {
  const filtered = parts.filter((part) => {
    if (part.type !== 'text' && part.type !== 'reasoning') return true
    const reasoningDetails = part.providerMetadata?.openrouter?.reasoning_details
    if (
      part.type === 'reasoning' &&
      (hasAnthropicThinkingCredential(part.providerMetadata) ||
        (Array.isArray(reasoningDetails) && reasoningDetails.length > 0) ||
        Object.values(part.providerMetadata ?? {}).some(
          (entry) =>
            entry != null &&
            typeof entry === 'object' &&
            ((typeof entry.reasoningEncryptedContent === 'string' && entry.reasoningEncryptedContent.length > 0) ||
              (typeof entry.itemId === 'string' && entry.itemId.length > 0) ||
              (entry.rawReasoningContent === true && part.text.length > 0))
        ))
    ) {
      return true
    }
    return part.text.trim().length > 0
  })
  return filtered.length === parts.length ? parts : filtered
}

/**
 * Whether persisted parts contain any user-visible or actionable turn output.
 * Blank text/reasoning, hidden metadata, transient retry parts, and non-manual
 * compaction markers do not count as a completed answer. Reasoning counts as
 * turn content here; {@link isReasoningWithoutAnswer} is the stricter #19314
 * check for a reasoning panel with no answer behind it. Shared owner lives in
 * `@shared/data/types/uiParts`.
 */
export function hasRenderableTurnContent(parts: readonly CherryMessagePart[] | undefined): boolean {
  return hasSharedRenderableTurnContent(parts)
}

export interface PersistAssistantInput {
  /** Undefined when the stream errored before producing any chunks. */
  finalMessage?: CherryUIMessage
  status: 'success' | 'paused' | 'error'
  /** Set when the topic is multi-model. */
  modelId?: UniqueModelId
  runtimeStats?: MessageRuntimeStatsInput
}

type SavedByBackend = {
  sqlite: { messageId: string }
  'agents-db': { messageId: string; messageRevision: string; historyRevision: string }
  temp: undefined
}

export type PersistedAssistant<K extends 'sqlite' | 'agents-db' = 'sqlite' | 'agents-db'> = SavedByBackend[K]

export type PersistenceBackend<K extends keyof SavedByBackend = keyof SavedByBackend> = {
  [Kind in K]: {
    readonly kind: Kind
    persistAssistant(input: PersistAssistantInput): SavedByBackend[Kind] | Promise<SavedByBackend[Kind]>
  }
}[K] & {
  /** Pre-created assistant placeholder id owned by this backend, if any. */
  readonly assistantMessageId?: string

  /**
   * True for backends that finalize a pre-created placeholder row. They must
   * still write terminal status when a stream is paused before producing chunks.
   */
  readonly canPersistEmptyTerminal?: boolean

  /** True only when an empty successful response is itself a valid terminal result. */
  readonly canPersistEmptySuccessTerminal?: boolean

  /**
   * Best-effort recovery when `persistAssistant` throws: drive the backing
   * placeholder row to a terminal `error` state so a reload shows a terminal
   * bubble instead of a frozen `pending` one. Backends that finalize a
   * pre-existing placeholder implement this.
   */
  markTerminalError?(): void

  /** Best-effort post-success hook; failures are swallowed by the listener. */
  afterPersist?(finalMessage: CherryUIMessage): Promise<void>
}
