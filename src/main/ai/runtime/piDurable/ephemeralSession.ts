import { randomUUID } from 'node:crypto'

import type { AssistantMessage, Message, TextContent, ThinkingContent, Usage } from '@earendil-works/pi-ai'
import type {
  ConversationView,
  EntryId,
  Extension,
  Harness as DurableHarness,
  LiveState
} from '@earendil-works/pi-durable'

import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { replacePromptVariables } from '@main/utils/prompt'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import {
  type Model,
  parseUniqueModelId,
  type ReasoningSummary,
  type ServiceTierSelection,
  type UniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { RetryPartData } from '@shared/data/types/uiParts'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { buildDurablePrompt, type PromptMode } from './durablePrompt'
import { createPiGatewayModelBinding } from './gatewayModelBinding'
import { loadPiSdk } from './piSdk'

export type EphemeralSessionEvent =
  | { type: 'text-delta'; delta: string; text: string }
  | { type: 'thinking-delta'; delta: string; thinking: string }
  | { type: 'message-update'; message: AssistantMessage }
  | { type: 'assistant-message'; entryId: EntryId; message: AssistantMessage }
  | { type: 'turn-complete'; submissionId: string; answerEntryId: EntryId; message?: AssistantMessage; text: string }
  | { type: 'aborted'; text: string }
  | { type: 'error'; error: Error }

export interface EphemeralSendPromptOptions {
  requestId?: string
  signal?: AbortSignal
  onEvent?: (event: EphemeralSessionEvent) => void
}

export interface EphemeralTurnResult {
  status: 'done' | 'aborted'
  submissionId: string
  answerEntryId?: EntryId
  message?: AssistantMessage
  text: string
  messages: Message[]
}

export interface CreateEphemeralPiDurableSessionOptions {
  sessionId?: string
  provider?: Provider
  model?: Model
  modelId?: UniqueModelId
  instructions?: string
  promptMode?: PromptMode
  agent?: Pick<AgentEntity, 'name' | 'instructions' | 'configuration' | 'modelName' | 'type'>
  cwd?: string
  agentDataPath?: string
  effectiveLanguage?: string | null
  mcpInstructions?: string
  knowledgeBaseScope?: readonly string[]
  skillPaths?: readonly string[]
  disabledTools?: ReadonlySet<string>
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  reasoningEffort?: ReasoningEffortOption
  reasoningSummary?: ReasoningSummary
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
  extensions?: readonly Extension[]
  onEvent?: (event: EphemeralSessionEvent) => void
  onUsage?: (usage: Usage, nativeSessionId: string | undefined, responseId?: string) => void
  onRetry?: (event: RetryPartData, nativeSessionId: string) => void
}

export interface EphemeralPiDurableSession {
  readonly sessionId: string
  sendPrompt(text: string, opts?: EphemeralSendPromptOptions): Promise<EphemeralTurnResult>
  abort(): Promise<void>
  getMessages(): Promise<Message[]>
  dispose(): Promise<void>
}

function extractAssistantText(message: Pick<AssistantMessage, 'content'>): string {
  return message.content
    .filter((part): part is TextContent => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function extractAssistantThinking(message: Pick<AssistantMessage, 'content'>): string {
  return message.content
    .filter((part): part is ThinkingContent => part.type === 'thinking')
    .map((part) => part.thinking)
    .join('')
}

function resolveProviderAndModel(options: CreateEphemeralPiDurableSessionOptions): {
  provider: Provider
  model: Model
} {
  if (options.provider && options.model) {
    return { provider: options.provider, model: options.model }
  }
  if (!options.modelId) {
    throw new Error('createEphemeralPiDurableSession requires either provider+model or modelId')
  }
  const parsed = parseUniqueModelId(options.modelId)
  return {
    provider: providerService.getByProviderId(parsed.providerId),
    model: modelService.getByKey(parsed.providerId, parsed.modelId)
  }
}

/**
 * In-memory Pi Durable session backed by `MemoryStorage` and Cherry's unified `AiService.streamSingleStep` gateway.
 * Writes zero SQLite files and creates no workspace directories on disk.
 */
export async function createEphemeralPiDurableSession(
  options: CreateEphemeralPiDurableSessionOptions
): Promise<EphemeralPiDurableSession> {
  const sessionId = options.sessionId ?? randomUUID()
  const { provider, model } = resolveProviderAndModel(options)
  const promptMode: PromptMode = options.promptMode ?? 'instructions-only'

  const [{ BACKGROUND_CONTEXT }, { createRegistry, defineExtension, Harness }, { MemoryStorage }, pi] =
    await Promise.all([
      import('@earendil-works/chord/context'),
      import('@earendil-works/pi-durable'),
      import('@earendil-works/pi-durable/storage/memory'),
      loadPiSdk()
    ])

  const effectiveAgent: Pick<AgentEntity, 'name' | 'instructions' | 'configuration' | 'modelName' | 'type'> =
    options.agent
      ? {
          ...options.agent,
          ...(options.instructions !== undefined && { instructions: options.instructions }),
          configuration: {
            ...options.agent.configuration,
            prompt_mode: promptMode
          }
        }
      : {
          type: 'pi-durable',
          name: '',
          instructions: options.instructions,
          modelName: model.name ?? model.id,
          configuration: { prompt_mode: promptMode }
        }

  let resolvedInstructions: string | undefined
  let promptSections: Extension['sections']

  if (promptMode === 'instructions-only' || (options.cwd !== undefined && options.agentDataPath !== undefined)) {
    const prompt = await buildDurablePrompt(pi, {
      agent: effectiveAgent,
      cwd: options.cwd ?? '',
      agentDataPath: options.agentDataPath ?? '',
      effectiveLanguage: options.effectiveLanguage ?? null,
      modelName: model.name ?? model.id,
      channelLinked: false,
      disabledTools: options.disabledTools ?? new Set(),
      knowledgeBaseScope: options.knowledgeBaseScope ?? [],
      skillPaths: options.skillPaths ?? [],
      mcpInstructions: options.mcpInstructions
    })
    resolvedInstructions = prompt.instructions || undefined
    promptSections = prompt.sections.length > 0 ? prompt.sections : undefined
  } else {
    resolvedInstructions = effectiveAgent.instructions?.trim()
      ? await replacePromptVariables(effectiveAgent.instructions, model.name ?? model.id)
      : undefined
    promptSections = options.mcpInstructions
      ? [
          {
            key: 'mcp_instructions',
            render: () => ({ text: options.mcpInstructions!, source: { kind: 'mcp-instructions' } })
          }
        ]
      : undefined
  }

  const registry = createRegistry()
  const extensions: Extension[] = [...(options.extensions ?? [])]
  if (promptSections?.length) {
    const promptExt = defineExtension({ name: 'cherry.ephemeral', sections: promptSections })
    extensions.push(promptExt)
  }
  for (const extension of extensions) {
    registry.install(extension)
  }

  const binding = await createPiGatewayModelBinding(
    {
      sessionId,
      reasoningEffort: options.reasoningEffort,
      serviceTier: options.serviceTier,
      fastMode: options.fastMode,
      temperature: options.temperature,
      topP: options.topP,
      maxOutputTokens: options.maxOutputTokens,
      reasoningSummary: options.reasoningSummary
    },
    provider,
    model,
    options.onUsage,
    undefined,
    options.onRetry,
    { recordUsage: false }
  )

  const storage = new MemoryStorage()
  let harness: DurableHarness | undefined
  try {
    harness = await Harness.open(
      storage,
      {
        registry,
        models: binding.modelRuntime,
        settings: {
          retry: { enabled: false, resumeInterrupted: false },
          progress: { partialIntervalMs: 16, persistWithinMs: 0 }
        }
      },
      BACKGROUND_CONTEXT
    )

    const conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: { provider: binding.model.provider, modelId: binding.model.id },
          ...(resolvedInstructions !== undefined && { instructions: resolvedInstructions }),
          ...(options.cwd !== undefined && { cwd: options.cwd }),
          ...(extensions.length > 0 && { extensions })
        }
      },
      BACKGROUND_CONTEXT
    )

    const seenEntryIds = new Set<EntryId>()
    const assistantByEntry = new Map<EntryId, AssistantMessage>()
    const turnListeners = new Set<(event: EphemeralSessionEvent) => void>()
    let currentGenText = ''
    let currentGenThinking = ''
    let activeGenKey: string | undefined
    let turnFinalText = ''
    let cachedMessages: Message[] = []
    let disposed = false
    let disposePromise: Promise<void> | undefined

    const emit = (event: EphemeralSessionEvent) => {
      options.onEvent?.(event)
      for (const listener of turnListeners) {
        listener(event)
      }
    }

    const processView = (view: ConversationView) => {
      for (const entry of view.entries) {
        if (seenEntryIds.has(entry.id)) continue
        seenEntryIds.add(entry.id)
        if (entry.kind !== 'pi.assistant' || entry.model?.[0]?.role !== 'assistant') continue
        const msg = entry.model[0]
        const fullText = extractAssistantText(msg)
        if (fullText.length > currentGenText.length && fullText.startsWith(currentGenText)) {
          const delta = fullText.slice(currentGenText.length)
          emit({ type: 'text-delta', delta, text: fullText })
        }
        const fullThinking = extractAssistantThinking(msg)
        if (fullThinking.length > currentGenThinking.length && fullThinking.startsWith(currentGenThinking)) {
          const delta = fullThinking.slice(currentGenThinking.length)
          emit({ type: 'thinking-delta', delta, thinking: fullThinking })
        }
        turnFinalText = fullText
        // Each committed assistant entry closes its generation so the next tool round
        // starts fresh offsets instead of requiring a shared prefix.
        currentGenText = ''
        currentGenThinking = ''
        activeGenKey = undefined
        assistantByEntry.set(entry.id, msg)
        emit({ type: 'assistant-message', entryId: entry.id, message: msg })
      }

      const live = view.docs['pi.live'] as LiveState | undefined
      if (live?.generation?.message) {
        const genKey = `${live.run?.taskId ?? ''}:${live.run?.turns ?? 0}:${live.generation.attempt}:${seenEntryIds.size}`
        if (genKey !== activeGenKey) {
          activeGenKey = genKey
          currentGenText = ''
          currentGenThinking = ''
        }
        const partial = live.generation.message as AssistantMessage
        const currentText = extractAssistantText(partial)
        if (currentText.length > currentGenText.length && currentText.startsWith(currentGenText)) {
          const delta = currentText.slice(currentGenText.length)
          currentGenText = currentText
          turnFinalText = currentText
          emit({ type: 'text-delta', delta, text: currentText })
        }
        const currentThinking = extractAssistantThinking(partial)
        if (currentThinking.length > currentGenThinking.length && currentThinking.startsWith(currentGenThinking)) {
          const delta = currentThinking.slice(currentGenThinking.length)
          currentGenThinking = currentThinking
          emit({ type: 'thinking-delta', delta, thinking: currentThinking })
        }
        emit({ type: 'message-update', message: partial })
      }
    }

    const observation = await harness.observeConversation(
      conversation.id,
      {
        advance(call) {
          if (call.kind === 'value') processView(call.value)
        },
        end() {}
      },
      BACKGROUND_CONTEXT
    )

    harness.resume()

    const abort = async (): Promise<void> => {
      if (disposed) return
      await conversation.abort(BACKGROUND_CONTEXT)
    }

    const getMessages = async (): Promise<Message[]> => {
      if (disposed) return [...cachedMessages]
      const contextView = await conversation.context(BACKGROUND_CONTEXT)
      cachedMessages = contextView.messages.filter((message) => message.role !== 'system')
      return [...cachedMessages]
    }

    const sendPrompt = async (text: string, opts?: EphemeralSendPromptOptions): Promise<EphemeralTurnResult> => {
      if (disposed) throw new Error('Ephemeral Pi Durable session has been disposed')
      if (opts?.signal?.aborted) {
        throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError')
      }

      currentGenText = ''
      currentGenThinking = ''
      activeGenKey = undefined
      turnFinalText = ''
      const listener = opts?.onEvent
      if (listener) turnListeners.add(listener)

      const onAbort = () => {
        void abort()
      }
      opts?.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const submission = await conversation.submit(
          { type: 'input', content: text, requestId: opts?.requestId ?? randomUUID() },
          BACKGROUND_CONTEXT
        )
        const settled = await submission.wait(BACKGROUND_CONTEXT)
        const messages = await getMessages()

        if (settled.status === 'done' && settled.type === 'input') {
          const answerEntryId = settled.answer
          const message =
            assistantByEntry.get(answerEntryId) ??
            [...messages].reverse().find((item): item is AssistantMessage => item.role === 'assistant')
          const finalText = message ? extractAssistantText(message) : turnFinalText
          emit({ type: 'turn-complete', submissionId: String(settled.id), answerEntryId, message, text: finalText })
          return {
            status: 'done',
            submissionId: String(settled.id),
            answerEntryId,
            message,
            text: finalText,
            messages
          }
        }

        const reason = settled.status === 'unanswered' ? settled.reason : 'unanswered'
        if (reason === 'aborted') {
          emit({ type: 'aborted', text: turnFinalText })
          return {
            status: 'aborted',
            submissionId: String(settled.id),
            text: turnFinalText,
            messages
          }
        }

        const rawDetail = settled.status === 'unanswered' ? settled.detail : undefined
        const detail =
          typeof rawDetail === 'string' ? rawDetail : rawDetail !== undefined ? JSON.stringify(rawDetail) : undefined
        const error = new Error(detail ? `${reason}: ${detail}` : `Ephemeral turn failed: ${reason}`)
        emit({ type: 'error', error })
        throw error
      } finally {
        opts?.signal?.removeEventListener('abort', onAbort)
        if (listener) turnListeners.delete(listener)
      }
    }

    const dispose = (): Promise<void> => {
      if (disposePromise) return disposePromise
      disposed = true
      disposePromise = (async () => {
        observation.detach()
        await harness!.close(BACKGROUND_CONTEXT)
      })()
      return disposePromise
    }

    return {
      sessionId,
      sendPrompt,
      abort,
      getMessages,
      dispose
    }
  } catch (error) {
    if (harness) {
      await harness.close(BACKGROUND_CONTEXT).catch(() => {})
    } else {
      await storage.close(BACKGROUND_CONTEXT).catch(() => {})
    }
    throw error
  }
}
