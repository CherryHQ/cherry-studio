import { randomUUID } from 'node:crypto'

import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type {
  ConversationView,
  EntryId,
  Harness as DurableHarness,
  LiveState,
  UserInput
} from '@earendil-works/pi-durable'

import type { Model, ReasoningSummary, ServiceTierSelection } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { buildDurablePrompt } from './durablePrompt'
import { createPiGatewayModelBinding } from './gatewayModelBinding'
import { loadPiSdk } from './piSdk'
import type { ReplayAssistantFile, ReplayAssistantMessage, ReplayAssistantSource } from './replayHistory'

export type EphemeralSessionEvent =
  | { type: 'text-delta'; delta: string; text: string }
  | { type: 'thinking-delta'; delta: string; thinking: string }
  | { type: 'source'; source: ReplayAssistantSource }
  | { type: 'file'; file: ReplayAssistantFile }
  | { type: 'turn-complete'; submissionId: string; answerEntryId: EntryId; message?: AssistantMessage; text: string }
  | { type: 'aborted'; text: string }
  | { type: 'error'; error: Error }

interface EphemeralSendPromptOptions {
  requestId?: string
  signal?: AbortSignal
  onEvent?: (event: EphemeralSessionEvent) => void
}

interface EphemeralTurnResult {
  status: 'done' | 'aborted'
  submissionId: string
  answerEntryId?: EntryId
  message?: AssistantMessage
  text: string
}

interface CreateEphemeralPiDurableSessionOptions {
  sessionId?: string
  provider: Provider
  model: Model
  instructions?: string
  effectiveLanguage?: string | null
  seedMessages?: readonly Message[]
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  reasoningEffort?: ReasoningEffortOption
  reasoningSummary?: ReasoningSummary
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
}

interface EphemeralPiDurableSession {
  readonly sessionId: string
  sendPrompt(input: string | UserInput, opts?: EphemeralSendPromptOptions): Promise<EphemeralTurnResult>
  abort(): Promise<void>
  dispose(): Promise<void>
}

function loadEphemeralModulesOnce() {
  return Promise.all([
    import('@earendil-works/chord/context'),
    import('@earendil-works/pi-durable'),
    import('@earendil-works/pi-durable/storage/memory'),
    loadPiSdk()
  ])
}

let runtimeModulesPromise: ReturnType<typeof loadEphemeralModulesOnce> | undefined

function loadEphemeralRuntimeModules() {
  return (runtimeModulesPromise ??= loadEphemeralModulesOnce().catch((error) => {
    runtimeModulesPromise = undefined
    throw error
  }))
}

function extractAssistantText(message: Pick<AssistantMessage, 'content'>): string {
  const { content } = message
  if (content.length === 0) return ''
  if (content.length === 1) {
    const part = content[0]
    return part.type === 'text' ? part.text : ''
  }
  let out = ''
  for (let i = 0; i < content.length; i++) {
    const part = content[i]
    if (part.type === 'text') out += part.text
  }
  return out
}

function extractAssistantThinking(message: Pick<AssistantMessage, 'content'>): string {
  const { content } = message
  if (content.length === 0) return ''
  if (content.length === 1) {
    const part = content[0]
    return part.type === 'thinking' ? part.thinking : ''
  }
  let out = ''
  for (let i = 0; i < content.length; i++) {
    const part = content[i]
    if (part.type === 'thinking') out += part.thinking
  }
  return out
}

/**
 * In-memory Pi Durable session backed by `MemoryStorage` and Cherry's unified `AiService.streamSingleStep` gateway.
 * Writes zero SQLite files and creates no workspace directories on disk.
 */
export async function createEphemeralPiDurableSession(
  options: CreateEphemeralPiDurableSessionOptions
): Promise<EphemeralPiDurableSession> {
  const sessionId = options.sessionId ?? randomUUID()
  const { provider, model } = options

  const [{ BACKGROUND_CONTEXT }, { createRegistry, Harness }, { MemoryStorage }, pi] =
    await loadEphemeralRuntimeModules()

  const prompt = await buildDurablePrompt(pi, {
    agent: {
      type: 'pi-durable',
      name: '',
      instructions: options.instructions,
      modelName: model.name ?? model.id,
      configuration: { prompt_mode: 'instructions-only' }
    },
    cwd: '',
    agentDataPath: '',
    effectiveLanguage: options.effectiveLanguage ?? null,
    modelName: model.name ?? model.id,
    channelLinked: false,
    disabledTools: new Set(),
    knowledgeBaseScope: [],
    skillPaths: []
  })
  const resolvedInstructions = prompt.instructions || undefined

  const registry = createRegistry()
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
    undefined,
    undefined,
    undefined,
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

    const seedMessages = options.seedMessages
    const conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: { provider: binding.model.provider, modelId: binding.model.id },
          ...(resolvedInstructions !== undefined && { instructions: resolvedInstructions })
        },
        ...(seedMessages?.length && {
          init: async (tx, conversationId) => {
            for (const msg of seedMessages) {
              const kind =
                msg.role === 'user'
                  ? 'cherry.seed-user'
                  : msg.role === 'assistant'
                    ? 'cherry.seed-assistant'
                    : 'cherry.seed-message'
              await tx.appendEntry(conversationId, { kind, model: [msg] })
            }
          }
        })
      },
      BACKGROUND_CONTEXT
    )

    const seenEntryIds = new Set<EntryId>()
    const assistantByEntry = new Map<EntryId, AssistantMessage>()
    const turnListeners = new Set<(event: EphemeralSessionEvent) => void>()
    let processedEntryCount = 0
    let currentGenText = ''
    let currentGenThinking = ''
    let emittedSourceCount = 0
    let emittedFileCount = 0
    let activeGenKey: string | undefined
    let turnFinalText = ''
    let disposed = false
    let disposePromise: Promise<void> | undefined

    const emit = (event: EphemeralSessionEvent) => {
      for (const listener of turnListeners) {
        listener(event)
      }
    }

    const emitAuxiliaryDeltas = (msg: ReplayAssistantMessage) => {
      const sources = msg.cherrySources
      if (sources && sources.length > emittedSourceCount) {
        for (let i = emittedSourceCount; i < sources.length; i++) {
          emit({ type: 'source', source: sources[i] })
        }
        emittedSourceCount = sources.length
      }
      const files = msg.cherryFiles
      if (files && files.length > emittedFileCount) {
        for (let i = emittedFileCount; i < files.length; i++) {
          emit({ type: 'file', file: files[i] })
        }
        emittedFileCount = files.length
      }
    }

    const processView = (view: ConversationView) => {
      if (view.entries.length < processedEntryCount) {
        processedEntryCount = 0
      }
      for (let i = processedEntryCount; i < view.entries.length; i++) {
        const entry = view.entries[i]
        if (seenEntryIds.has(entry.id)) continue
        seenEntryIds.add(entry.id)
        if (entry.kind !== 'pi.assistant' || entry.model?.[0]?.role !== 'assistant') continue
        const msg = entry.model[0] as ReplayAssistantMessage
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
        emitAuxiliaryDeltas(msg)
        turnFinalText = fullText
        // Each committed assistant entry closes its generation so the next tool round
        // starts fresh offsets instead of requiring a shared prefix.
        currentGenText = ''
        currentGenThinking = ''
        emittedSourceCount = 0
        emittedFileCount = 0
        activeGenKey = undefined
        assistantByEntry.set(entry.id, msg)
      }
      processedEntryCount = view.entries.length

      const live = view.docs['pi.live'] as LiveState | undefined
      if (live?.generation?.message) {
        const genKey = `${live.run?.taskId ?? ''}:${live.run?.turns ?? 0}:${live.generation.attempt}:${seenEntryIds.size}`
        if (genKey !== activeGenKey) {
          activeGenKey = genKey
          currentGenText = ''
          currentGenThinking = ''
          emittedSourceCount = 0
          emittedFileCount = 0
        }
        const partial = live.generation.message as ReplayAssistantMessage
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
        emitAuxiliaryDeltas(partial)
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

    const sendPrompt = async (
      input: string | UserInput,
      opts?: EphemeralSendPromptOptions
    ): Promise<EphemeralTurnResult> => {
      if (disposed) throw new Error('Ephemeral Pi Durable session has been disposed')
      if (opts?.signal?.aborted) {
        throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError')
      }

      currentGenText = ''
      currentGenThinking = ''
      emittedSourceCount = 0
      emittedFileCount = 0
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
          { type: 'input', content: input, requestId: opts?.requestId ?? randomUUID() },
          BACKGROUND_CONTEXT
        )
        const settled = await submission.wait(BACKGROUND_CONTEXT)

        if (settled.status === 'done' && settled.type === 'input') {
          const answerEntryId = settled.answer
          const message = assistantByEntry.get(answerEntryId)
          const finalText = message ? extractAssistantText(message) : turnFinalText
          emit({ type: 'turn-complete', submissionId: String(settled.id), answerEntryId, message, text: finalText })
          return {
            status: 'done',
            submissionId: String(settled.id),
            answerEntryId,
            message,
            text: finalText
          }
        }

        const reason = settled.status === 'unanswered' ? settled.reason : 'unanswered'
        if (reason === 'aborted') {
          emit({ type: 'aborted', text: turnFinalText })
          return {
            status: 'aborted',
            submissionId: String(settled.id),
            text: turnFinalText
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
