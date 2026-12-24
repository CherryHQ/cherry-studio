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
import {
  externalizePersistedAgentSessionToolMedia,
  needsAgentSessionToolMediaExternalization
} from '@main/ai/contextBuild/toolMediaStore'
import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from '@main/ai/runtime/fork'
import { MessagePartBody } from '@main/utils/MessagePartBody'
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
  /** Executing harness context id when message attribution cannot come from dispatch alone. */
  contextId?: () => string | undefined
  localTurnUsage?: () => LocalAgentTurnUsage | undefined
  localSessionCost?: () => AgentSessionCostSnapshot | undefined
  forkAnchor?: () => RuntimeForkAnchor | undefined
  projection?: () => RootProjectionCheckpoint | undefined
  /** Identities aligned with the saved reply's parts, with their assigned timeline positions. */
  partBody?: (messageId: string) => MessagePartBody | undefined
  /** Runs at the synchronous commit boundary, before any terminal observer or post-save work. */
  onPersisted?: () => void
  /** Post-success hook — typically session auto-rename. */
  afterPersist?: (finalMessage: CherryUIMessage) => Promise<void>
}

export class AgentSessionMessageBackend implements PersistenceBackend<'agents-db'> {
  readonly kind = 'agents-db'
  readonly assistantMessageId: string
  readonly canPersistEmptyTerminal = true
  readonly canPersistEmptySuccessTerminal = true
  readonly afterPersist?: (finalMessage: CherryUIMessage) => Promise<void>

  constructor(private readonly opts: AgentSessionMessageBackendOptions) {
    this.assistantMessageId = opts.assistantMessageId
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
    const messageId = this.opts.assistantMessageId
    const partBody = this.opts.partBody?.(messageId) ?? MessagePartBody.fromFreshParts(finalMessage?.parts ?? [])
    const save = (runtimeAnchor?: RuntimeForkAnchor) => {
      const contextId = this.opts.contextId?.()
      return agentSessionMessageService.saveMessage(
        {
          sessionId: this.opts.sessionId,
          runtimeAnchor,
          localSessionCost: this.opts.localSessionCost?.(),
          localTurnUsage: this.opts.localTurnUsage?.(),
          ...(contextId ? { contextId } : {}),
          ...(runtimeResumeToken ? { nativeThreadId: runtimeResumeToken } : {}),
          ...(runtimeStats ? { runtimeStats } : {}),
          ...(finalMessage?.metadata?.answeredModel ? { answeredModel: finalMessage.metadata.answeredModel } : {}),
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
    if (needsAgentSessionToolMediaExternalization(partBody)) {
      void externalizePersistedAgentSessionToolMedia(this.opts.sessionId, saved.id).catch((error) => {
        logger.warn('Failed to externalize persisted agent session tool media', {
          sessionId: this.opts.sessionId,
          messageId: saved.id,
          error: error instanceof Error ? error.message : String(error)
        })
      })
    }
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
