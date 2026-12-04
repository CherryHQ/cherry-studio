/**
 * Agent-session DB backend — writes assistant turns to the `agent_session_message`
 * table via `agentSessionMessageService`. The user message is persisted
 * by AgentChatContextProvider before streaming starts (not here).
 *
 * The listener folds any error into `finalMessage.parts` upstream, so a
 * single `persistAssistant` handles success / paused / error uniformly.
 *
 * #24555: oversized tool outputs are trimmed to `$persistedToolOutput`
 * envelopes (FileManager blobs + `tool_output` refs) before the synchronous
 * save — mirroring chat's `MessageServiceBackend`. Without this, native `Read`
 * results accumulated full in `agent_session_tool_output` (10-15 MB messages,
 * 303 MB sessions) and `listSessionMessages` OOM'd.
 */

import { isToolUIPart } from 'ai'

import type { RootProjectionCheckpoint } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { hydrateStoredToolPart } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from '@main/ai/runtime/fork'
import { preparePiBranch } from '@main/ai/runtime/pi/piContext'
import { MessagePartBody } from '@main/utils/MessagePartBody'
import type { AgentSessionCostSnapshot } from '@shared/ai/agentSessionCost'
import type { LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import { isDeferredToolOutput, toolResultValue } from '@shared/ai/transport'
import type { ContextSettingsOverride } from '@shared/data/types/contextSettings'
import type { CherryMessagePart, CherryUIMessage, MessageSnapshot } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'

import type { PersistAssistantInput, PersistedAssistant, PersistenceBackend } from '../../streamManager'
import { needsToolOutputTrim, trimOversizedToolOutputs } from '../../streamManager'

const logger = loggerService.withContext('AgentSessionMessageBackend')

export interface AgentSessionMessageBackendOptions {
  /** Cherry Studio agent-session id. */
  sessionId: string
  /** Existing assistant placeholder id to finalize. */
  assistantMessageId: string
  /** Model id used for this assistant message. */
  modelId?: UniqueModelId
  messageSnapshot?: () => MessageSnapshot | undefined
  /** Opaque runtime resume token persisted for future recovery; `undefined` when unknown. */
  runtimeResumeToken?: string | (() => string | undefined)
  /** Executing harness context id when message attribution cannot come from dispatch alone. */
  contextId?: () => string | undefined
  localTurnUsage?: () => LocalAgentTurnUsage | undefined
  localSessionCost?: () => AgentSessionCostSnapshot | undefined
  forkAnchor?: () => RuntimeForkAnchor | undefined
  projection?: () => RootProjectionCheckpoint | undefined
  /**
   * Assistant-layer context-settings override snapshot (taken at prepare time).
   * Agents have no per-assistant override today, so callers leave this unset
   * and the trim resolves globals (same default 50k threshold as chat).
   */
  contextSettingsOverride?: ContextSettingsOverride | null
  /** Identities aligned with the saved reply's parts, with their assigned timeline positions. */
  partBody?: (messageId: string) => MessagePartBody | undefined
  /** Runs at the synchronous commit boundary, before any terminal observer or post-save work. */
  onPersisted?: () => void
  /** Post-success hook — typically session auto-rename. */
  afterPersist?: (finalMessage: CherryUIMessage) => Promise<void>
}

export class AgentSessionMessageBackend implements PersistenceBackend<'agents-db'> {
  readonly kind = 'agents-db'
  readonly canPersistEmptyTerminal = true
  readonly canPersistEmptySuccessTerminal = true
  readonly afterPersist?: (finalMessage: CherryUIMessage) => Promise<void>

  constructor(private readonly opts: AgentSessionMessageBackendOptions) {
    this.afterPersist = opts.afterPersist
  }

  persistAssistant(
    input: PersistAssistantInput
  ): PersistedAssistant<'agents-db'> | Promise<PersistedAssistant<'agents-db'>> {
    const { finalMessage, status, runtimeStats } = input
    const runtimeResumeToken = this.getRuntimeResumeToken()
    let forkAnchor: RuntimeForkAnchor | undefined
    if (status === 'success') {
      try {
        const candidate = this.opts.forkAnchor?.()
        forkAnchor = candidate === undefined ? undefined : RuntimeForkAnchorSchema.parse(candidate)
      } catch (error) {
        logger.warn('Fork checkpoint capture failed; preserving completed answer', { error })
      }
    }
    const projection = this.opts.projection?.()
    const messageId = finalMessage?.id ?? this.opts.assistantMessageId
    const initialBody = this.opts.partBody?.(messageId) ?? MessagePartBody.fromFreshParts(finalMessage?.parts ?? [])

    // Sync fast-path: tiny messages (the common case) skip the async FileManager
    // offload entirely, so the save below runs synchronously before the first
    // `await` in the caller (PersistenceListener). That preserves the pre-#24555
    // synchronous commit timing that `RootMessageProjection` and `closeSession`
    // tests rely on. Only genuinely oversized outputs — inline or already
    // deferred to the sidecar by `saveCompletedMessageParts` — take the async lane.
    let needsTrim = false
    let hasDeferred = false
    try {
      const parts = [...initialBody.parts()]
      hasDeferred = parts.some(
        (part) => isToolUIPart(part) && part.state === 'output-available' && isDeferredToolOutput(toolResultValue(part))
      )
      needsTrim = needsToolOutputTrim(parts, this.opts.contextSettingsOverride)
    } catch {
      needsTrim = false
      hasDeferred = false
    }
    if (!needsTrim && !hasDeferred) {
      return this.saveWithBody(initialBody, messageId, status, runtimeStats, runtimeResumeToken, forkAnchor, projection)
    }
    return (async () => {
      // Offload oversized tool outputs BEFORE the synchronous save tx (the
      // FileManager write is async); the tx then writes the envelope data and
      // its tool_output file refs together. Mirrors MessageServiceBackend.
      //
      // Completed native `Read` results (>32k transport budget) are already
      // deferred to `agent_session_tool_output` by `saveCompletedMessageParts`
      // before the reply settles. The terminal `finalMessage`/`partBody` then
      // carries `$deferredToolResult` refs, which the trimmer skips — leaving
      // the full sidecar row behind. Hydrate those refs back to full outputs so
      // the trim policy applies to completed results too; the subsequent
      // `saveMessage` upsert drops the converted sidecar rows (they are no
      // longer retained) while `tool_output` refs keep the new blobs alive.
      // Part IDs/positions are preserved so on-demand reads stay addressable.
      let workingBody = initialBody
      if (hasDeferred) {
        try {
          workingBody = this.hydrateDeferredParts(messageId, initialBody)
        } catch (error) {
          logger.warn('Deferred tool-output hydration failed; trimming inline parts only', { error })
        }
      }
      const parts = [...workingBody.parts()]
      const trimmedParts = await trimOversizedToolOutputs(parts, this.opts.contextSettingsOverride)
      let finalBody = workingBody
      if (trimmedParts !== parts) {
        const ids = [...workingBody.partIds()]
        finalBody = MessagePartBody.fromEntries(
          trimmedParts.map((payload, index) => {
            const id = ids[index]
            return [id, { payload, pos: workingBody.get(id)?.pos ?? null }] as const
          }),
          { sessionId: this.opts.sessionId, messageId }
        )
      }
      return this.saveWithBody(finalBody, messageId, status, runtimeStats, runtimeResumeToken, forkAnchor, projection)
    })()
  }

  /**
   * Replace `$deferredToolResult` payloads with their full sidecar bodies so the
   * terminal trim sees completed results. Each live ref is resolved by the
   * archive's part identity (`$deferredToolResult.partId`, falling back to the
   * live entry id) — never by `toolCallId` alone, so two completed results
   * sharing one `toolCallId` keep their own outputs. Restoration reuses the
   * read-path hydrator, so settlement reopens byte-identically to history.
   * IDs and positions of `body` are preserved.
   */
  private hydrateDeferredParts(messageId: string, body: MessagePartBody): MessagePartBody {
    let storedById: Map<string, CherryMessagePart>
    try {
      storedById = new Map()
      for (const { partId, payload } of agentSessionMessageService.getStoredMessageParts(
        this.opts.sessionId,
        messageId
      )) {
        storedById.set(partId, payload)
      }
    } catch {
      return body
    }
    if (storedById.size === 0) return body
    let changed = false
    const next = body.mapParts((part, id) => {
      if (!isToolUIPart(part) || part.state !== 'output-available') return part
      if (!isDeferredToolOutput(toolResultValue(part))) return part
      try {
        const restored = this.restoreDeferredPart(part, String(id), storedById, messageId)
        if (!restored) return part
        changed = true
        return restored
      } catch (error) {
        logger.warn('Deferred tool-output hydration failed for a part; trimming inline parts only', { error })
        return part
      }
    })
    return changed ? next : body
  }

  /**
   * Restore one deferred live part from its sidecar row, addressed by the
   * archive's part identity. Returns `undefined` when the archive cannot serve
   * this part (the caller keeps the deferred ref, preserving on-demand reads).
   */
  private restoreDeferredPart(
    part: CherryMessagePart,
    liveId: string,
    storedById: Map<string, CherryMessagePart>,
    messageId: string
  ): CherryMessagePart | undefined {
    if (!isToolUIPart(part) || part.state !== 'output-available') return undefined
    const value = toolResultValue(part)
    if (!isDeferredToolOutput(value)) return undefined
    const ref = value.$deferredToolResult
    const targetId = ref.partId ?? liveId
    const stored = storedById.get(targetId)
    if (!stored || !isToolUIPart(stored) || stored.toolCallId !== part.toolCallId) return undefined
    if (stored.state !== 'output-available') return undefined
    const storedValue = toolResultValue(stored)
    if (!isDeferredToolOutput(storedValue)) {
      // The archive row already holds the full output inline (or a persisted
      // envelope the trimmer handles) — adopt it, keeping live identity fields.
      const merged: CherryMessagePart = { ...part, output: stored.output }
      if ('resultProviderMetadata' in stored && stored.resultProviderMetadata !== undefined) {
        ;(merged as { resultProviderMetadata?: unknown }).resultProviderMetadata = stored.resultProviderMetadata
      } else {
        delete (merged as { resultProviderMetadata?: unknown }).resultProviderMetadata
      }
      return merged
    }
    const sidecar = agentSessionMessageService.getRawSessionToolOutput(
      this.opts.sessionId,
      ref.messageId ?? messageId,
      part.toolCallId,
      targetId
    )
    if (!sidecar.found) return undefined
    // Same semantics as history reads (archived provider-metadata pairs
    // restore output and metadata together); malformed pairs throw and the
    // caller keeps the deferred ref. The raw pair is required here — the
    // unwrapping read path would return only the inner output and break the
    // archived-metadata hydrator.
    return hydrateStoredToolPart(part, sidecar.output)
  }

  private saveWithBody(
    partBody: MessagePartBody,
    messageId: string,
    status: PersistAssistantInput['status'],
    runtimeStats: PersistAssistantInput['runtimeStats'],
    runtimeResumeToken: string | undefined,
    forkAnchor: RuntimeForkAnchor | undefined,
    projection: RootProjectionCheckpoint | undefined
  ): PersistedAssistant<'agents-db'> {
    const save = (runtimeAnchor?: RuntimeForkAnchor) => {
      const contextId = this.opts.contextId?.()
      const nativeContext =
        runtimeResumeToken && runtimeAnchor?.checkpoint.runtime === 'pi'
          ? preparePiBranch(this.opts.sessionId, messageId, runtimeResumeToken)
          : undefined
      return agentSessionMessageService.saveMessage(
        {
          sessionId: this.opts.sessionId,
          runtimeAnchor,
          localSessionCost: this.opts.localSessionCost?.(),
          localTurnUsage: this.opts.localTurnUsage?.(),
          ...(contextId ? { contextId } : {}),
          ...(runtimeAnchor && nativeContext ? { nativeContextId: nativeContext.id } : {}),
          ...(runtimeResumeToken ? { nativeThreadId: runtimeResumeToken } : {}),
          ...(runtimeStats ? { runtimeStats } : {}),
          partBody,
          message: {
            id: messageId,
            role: 'assistant',
            status,
            data: {},
            modelId: this.opts.modelId,
            messageSnapshot: this.opts.messageSnapshot?.()
          }
        },
        {
          publishDataChange: true,
          projection
        }
      )
    }
    let saved
    try {
      saved = save(forkAnchor)
    } catch (error) {
      if (!forkAnchor) throw error
      logger.warn('Fork checkpoint persistence failed; retrying completed answer without checkpoint', { error })
      saved = save()
    }
    this.opts.onPersisted?.()
    return {
      messageId: saved.id,
      messageRevision: String(Date.parse(saved.updatedAt)),
      historyRevision: String(Date.parse(agentSessionService.getById(this.opts.sessionId).updatedAt))
    }
  }

  markTerminalError(): void {
    agentSessionMessageService.markAssistantMessageTerminalError(this.opts.sessionId, this.opts.assistantMessageId)
  }

  private getRuntimeResumeToken(): string | undefined {
    return typeof this.opts.runtimeResumeToken === 'function'
      ? this.opts.runtimeResumeToken()
      : this.opts.runtimeResumeToken
  }
}
