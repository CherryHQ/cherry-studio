/**
 * Agent-session DB backend — writes assistant turns to the `agent_session_message`
 * table via `agentSessionMessageService`. The user message is persisted
 * by AgentChatContextProvider before streaming starts (not here).
 *
 * The listener folds any error into `finalMessage.parts` upstream, so a
 * single `persistAssistant` handles success / paused / error uniformly.
 */

import type { RootProjectionCheckpoint } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from '@main/ai/runtime/fork'
import { preparePiBranch } from '@main/ai/runtime/pi/piContext'
import type { AgentSessionCostSnapshot } from '@shared/ai/agentSessionCost'
import type { LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import type { CherryUIMessage, MessageSnapshot } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'

import type { PersistAssistantInput, PersistedAssistant, PersistenceBackend } from '../../streamManager'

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
  localTurnUsage?: () => LocalAgentTurnUsage | undefined
  localSessionCost?: () => AgentSessionCostSnapshot | undefined
  forkAnchor?: () => RuntimeForkAnchor | undefined
  projection?: () => RootProjectionCheckpoint | undefined
  /** Identities parallel to the saved reply's parts, with their assigned timeline positions. */
  partPlacement?: (
    messageId: string
  ) => { partIds: readonly string[]; positions?: ReadonlyMap<string, number> } | undefined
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

  persistAssistant(input: PersistAssistantInput): PersistedAssistant<'agents-db'> {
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
    const parts = finalMessage?.parts ?? []
    const messageId = finalMessage?.id ?? this.opts.assistantMessageId
    const placement = this.opts.partPlacement?.(messageId)
    const save = (runtimeAnchor?: RuntimeForkAnchor) => {
      const nativeContext =
        runtimeResumeToken && runtimeAnchor?.checkpoint.runtime === 'pi'
          ? preparePiBranch(this.opts.sessionId, messageId, runtimeResumeToken)
          : undefined

      const saveContext: Omit<Parameters<typeof agentSessionMessageService.saveMessage>[0], 'message'> = {
        sessionId: this.opts.sessionId,
        runtimeAnchor,
        localSessionCost: this.opts.localSessionCost?.(),
        localTurnUsage: this.opts.localTurnUsage?.()
      }

      if (runtimeAnchor && nativeContext) saveContext.nativeContextId = nativeContext.id

      if (runtimeResumeToken) saveContext.runtimeResumeToken = runtimeResumeToken

      if (runtimeStats) saveContext.runtimeStats = runtimeStats
      if (placement) {
        saveContext.partIds = placement.partIds
        if (placement.positions !== undefined) saveContext.positions = placement.positions
      }
      return agentSessionMessageService.saveMessage(
        {
          ...saveContext,
          message: {
            id: messageId,
            role: 'assistant',
            status,
            data: { parts },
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
