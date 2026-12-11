import { randomUUID } from 'node:crypto'

import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  ThinkingContent,
  UserMessage
} from '@earendil-works/pi-ai'
import type { UserInput } from '@earendil-works/pi-durable'
import { isToolUIPart, type UIMessage } from 'ai'

import type { AiStreamSource } from '@main/ai/streamManager'
import { isPiCompatibleModel } from '@shared/ai/piModelCompatibility'
import { type CherryUIMessageChunk } from '@shared/data/types/message'
import type { Model, ReasoningSummary, ServiceTierSelection } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { getRawModelId } from '@shared/utils/model'

import { createEphemeralPiDurableSession, type EphemeralSessionEvent } from './ephemeralSession'

const ZERO_USAGE: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

const IMAGE_MIME_RE = /^image\/[a-zA-Z0-9.+-]+$/

/** Parse `data:image/...;base64,...` in O(1) prefix work without scanning multi-MB payloads via regex. */
function parseBase64ImageDataUrl(url: string): { mimeType: string; data: string } | null {
  if (!url.startsWith('data:image/')) return null
  const marker = url.indexOf(';base64,', 11)
  if (marker < 0) return null
  const mimeType = url.slice(5, marker)
  if (!IMAGE_MIME_RE.test(mimeType)) return null
  const data = url.slice(marker + 8)
  return data.length > 0 ? { mimeType, data } : null
}

function toPiUserContent(parts: UIMessage['parts']): UserInput | null {
  const blocks: (TextContent | ImageContent)[] = []
  for (const part of parts) {
    if (isToolUIPart(part)) return null
    if (part.type === 'text') {
      if (part.text.length > 0) {
        blocks.push({ type: 'text', text: part.text })
      }
      continue
    }
    if (part.type === 'file') {
      const parsed = typeof part.url === 'string' ? parseBase64ImageDataUrl(part.url) : null
      if (!parsed) return null
      blocks.push({ type: 'image', mimeType: parsed.mimeType, data: parsed.data })
      continue
    }
    // Metadata-only data parts (e.g. data-knowledge-scope) do not block conversion;
    // unexpected interactive/step/reasoning parts on user turns trigger fallback.
    if (!part.type.startsWith('data-') && part.type !== 'step-start') {
      return null
    }
  }
  if (blocks.length === 0) return null
  if (blocks.every((block): block is TextContent => block.type === 'text')) {
    return blocks.map((block) => block.text).join('')
  }
  return blocks
}

function toPiAssistantMessage(
  parts: UIMessage['parts'],
  timestamp: number
): AssistantMessage | 'empty' | 'unsupported' {
  const content: (TextContent | ThinkingContent)[] = []
  for (const part of parts) {
    if (isToolUIPart(part) || part.type === 'file') return 'unsupported'
    if (part.type === 'text') {
      if (part.text.length > 0) content.push({ type: 'text', text: part.text })
      continue
    }
    if (part.type === 'reasoning') {
      if (part.text.length > 0) content.push({ type: 'thinking', thinking: part.text })
      continue
    }
    // Ignore step boundaries and data-* annotations when converting text/reasoning history.
  }
  if (content.length === 0) return 'empty'
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'cherry-seed',
    model: 'seed',
    usage: ZERO_USAGE,
    stopReason: 'stop',
    timestamp
  }
}

/**
 * Convert a UIMessage history array into `(seedMessages, prompt)` for an ephemeral Pi-Durable turn.
 * Returns `null` when history contains unsupported parts (tools, non-base64 files, system messages, etc.)
 * so the caller can cleanly fall back to `streamSdkText`.
 */
export function convertUiMessagesForEphemeralPi(
  messages: readonly UIMessage[]
): { seedMessages: Message[]; prompt: UserInput } | null {
  if (messages.length === 0) return null
  const last = messages[messages.length - 1]
  if (last.role !== 'user') return null

  const seedMessages: Message[] = []
  const baseTimestamp = Date.now() - messages.length * 10
  for (let i = 0; i < messages.length - 1; i++) {
    const msg = messages[i]
    const ts = baseTimestamp + i
    if (msg.role === 'user') {
      const content = toPiUserContent(msg.parts ?? [])
      if (content === null) return null
      const userMessage: UserMessage = { role: 'user', content, timestamp: ts }
      seedMessages.push(userMessage)
    } else if (msg.role === 'assistant') {
      const assistantMessage = toPiAssistantMessage(msg.parts ?? [], ts)
      if (assistantMessage === 'unsupported') return null
      if (assistantMessage !== 'empty') seedMessages.push(assistantMessage)
    } else {
      return null
    }
  }

  const prompt = toPiUserContent(last.parts ?? [])
  if (prompt === null) return null

  return { seedMessages, prompt }
}

interface EphemeralPiDurableStreamOptions {
  sessionId?: string
  messageId?: string
  provider: Provider
  model: Model
  instructions?: string
  effectiveLanguage?: string | null
  seedMessages?: readonly Message[]
  prompt: string | UserInput
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  reasoningEffort?: ReasoningEffortOption
  reasoningSummary?: ReasoningSummary
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
  signal?: AbortSignal
}

/**
 * Run a single ephemeral Pi-Durable turn and bridge its events into AI SDK `UIMessageChunk`s
 * for `AiStreamManager` (`source.kind === 'chunks'`).
 */
export async function createEphemeralPiDurableStreamSource(
  options: EphemeralPiDurableStreamOptions
): Promise<AiStreamSource> {
  // Validate Pi compatibility eagerly before opening the in-memory harness.
  if (!isPiCompatibleModel(options.provider, options.model)) {
    throw new Error(`Provider "${options.provider.id}" is not Pi-compatible for ephemeral durable streaming`)
  }

  const activeSession = await createEphemeralPiDurableSession({
    sessionId: options.sessionId,
    provider: options.provider,
    model: options.model,
    instructions: options.instructions,
    effectiveLanguage: options.effectiveLanguage,
    seedMessages: options.seedMessages,
    temperature: options.temperature,
    topP: options.topP,
    maxOutputTokens: options.maxOutputTokens,
    reasoningEffort: options.reasoningEffort,
    reasoningSummary: options.reasoningSummary,
    serviceTier: options.serviceTier,
    fastMode: options.fastMode
  })
  let cancelled = false

  const stream = new ReadableStream<CherryUIMessageChunk>({
    start(controller) {
      let closed = false
      let reasoningId: string | undefined
      let textId: string | undefined

      const safeEnqueue = (chunk: CherryUIMessageChunk) => {
        if (closed || cancelled) return
        try {
          controller.enqueue(chunk)
        } catch {
          closed = true
        }
      }

      const safeClose = () => {
        if (closed) return
        closed = true
        try {
          controller.close()
        } catch {
          // Ignore already-closed/errored streams.
        }
      }

      const closeReasoning = () => {
        if (!reasoningId) return
        safeEnqueue({ type: 'reasoning-end', id: reasoningId })
        reasoningId = undefined
      }

      const closeText = () => {
        if (!textId) return
        safeEnqueue({ type: 'text-end', id: textId })
        textId = undefined
      }

      safeEnqueue({ type: 'start', ...(options.messageId ? { messageId: options.messageId } : {}) })
      safeEnqueue({ type: 'start-step' })

      const handleEvent = (event: EphemeralSessionEvent) => {
        if (closed || cancelled) return
        switch (event.type) {
          case 'thinking-delta': {
            if (event.delta.length === 0) break
            closeText()
            if (!reasoningId) {
              reasoningId = `reasoning-${randomUUID()}`
              safeEnqueue({ type: 'reasoning-start', id: reasoningId })
            }
            safeEnqueue({ type: 'reasoning-delta', id: reasoningId, delta: event.delta })
            break
          }
          case 'text-delta': {
            if (event.delta.length === 0) break
            closeReasoning()
            if (!textId) {
              textId = `text-${randomUUID()}`
              safeEnqueue({ type: 'text-start', id: textId })
            }
            safeEnqueue({ type: 'text-delta', id: textId, delta: event.delta })
            break
          }
          case 'source': {
            if (event.source.sourceType === 'url') {
              safeEnqueue({
                type: 'source-url',
                sourceId: event.source.id,
                url: event.source.url,
                ...(event.source.title !== undefined && { title: event.source.title })
              })
            } else {
              safeEnqueue({
                type: 'source-document',
                sourceId: event.source.id,
                mediaType: event.source.mediaType,
                title: event.source.title,
                ...(event.source.filename !== undefined && { filename: event.source.filename })
              })
            }
            break
          }
          case 'file': {
            safeEnqueue({
              type: 'file',
              mediaType: event.file.mediaType,
              url: `data:${event.file.mediaType};base64,${event.file.base64}`
            })
            break
          }
          case 'turn-complete': {
            closeReasoning()
            closeText()
            safeEnqueue({ type: 'finish-step' })
            safeEnqueue({
              type: 'finish',
              finishReason: event.message?.stopReason === 'length' ? 'length' : 'stop'
            })
            safeClose()
            break
          }
          case 'aborted': {
            closeReasoning()
            closeText()
            safeEnqueue({ type: 'abort' })
            safeClose()
            break
          }
          case 'error': {
            closeReasoning()
            closeText()
            safeEnqueue({ type: 'error', errorText: event.error.message })
            safeClose()
            break
          }
          default:
            break
        }
      }

      void activeSession
        .sendPrompt(options.prompt, {
          requestId: options.messageId ? `${options.messageId}:${getRawModelId(options.model)}` : undefined,
          signal: options.signal,
          onEvent: handleEvent
        })
        .catch((error: unknown) => {
          if (closed || cancelled) return
          if (options.signal?.aborted) {
            closeReasoning()
            closeText()
            safeEnqueue({ type: 'abort' })
            safeClose()
            return
          }
          const message = error instanceof Error ? error.message : String(error)
          closeReasoning()
          closeText()
          safeEnqueue({ type: 'error', errorText: message })
          safeClose()
        })
        .finally(async () => {
          safeClose()
          await activeSession.dispose().catch(() => {})
        })
    },
    cancel() {
      cancelled = true
      void activeSession.abort().finally(() => activeSession.dispose().catch(() => {}))
    }
  })

  return { kind: 'chunks', stream }
}
