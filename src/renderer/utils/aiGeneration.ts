/**
 * Renderer helpers that call the AI (`ai.text.generate`) to produce short text:
 * generic text generation plus topic/note auto-naming. Stateless request/response.
 * Every request passes `reasoningEffort: 'none'`: short throwaway output never
 * benefits from provider-default thinking, which only adds latency and tokens.
 */
import { isFileUIPart } from 'ai'
import { takeRight } from 'es-toolkit/compat'

import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { Assistant } from '@renderer/types/assistant'
import type { ExportableMessage } from '@renderer/types/messageExport'
import { purifyMarkdownImages } from '@renderer/utils/markdownLight'
import { getNamingTextContent } from '@renderer/utils/message/find'
import { readDefaultModel, readQuickModel } from '@renderer/utils/model'
import { normalizeGeneratedNoteName, removeSpecialCharactersForTopicName } from '@renderer/utils/naming'
import { replacePromptVariables } from '@renderer/utils/prompt'
import { containsSupportedVariables } from '@shared/ai/promptVariables'
import type { Model } from '@shared/data/types/model'
import { clampSurrogateBoundary } from '@shared/utils/text'

const logger = loggerService.withContext('aiGeneration')
const SUMMARY_MESSAGE_TEXT_LIMIT = 2000

/**
 * Names a conversation from its last messages. `error` is a localized message for an app-side
 * failure, or the original thrown error so callers can classify and localize it.
 */
export async function fetchMessagesSummary({
  messages
}: {
  messages: ExportableMessage[]
}): Promise<{ text: string | null; error?: unknown }> {
  let prompt = (await preferenceService.get('topic.naming_prompt')) || i18n.t('prompts.title')
  const model = await readQuickModel()
  if (!model) {
    return { text: null, error: i18n.t('error.model.not_exists') }
  }

  if (prompt && containsSupportedVariables(prompt)) {
    prompt = await replacePromptVariables(prompt, model.name)
  }

  // 取最后5条消息，结构化为 JSON
  const contextMessages = takeRight(messages, 5)
  const structuredMessages = contextMessages.map((message) => {
    const fileList = (message.parts ?? [])
      .filter(isFileUIPart)
      .filter((p) => !p.mediaType?.startsWith('image/'))
      .map((p) => p.filename)
      .filter((name): name is string => Boolean(name))
    const text = purifyMarkdownImages(getNamingTextContent(message))
    return {
      role: message.role,
      mainText: text.slice(0, clampSurrogateBoundary(text, SUMMARY_MESSAGE_TEXT_LIMIT)),
      files: fileList.length > 0 ? fileList : undefined
    }
  })
  const conversation = JSON.stringify(structuredMessages)

  try {
    const { text } = await ipcApi.request('ai.text.generate', {
      uniqueModelId: model.id,
      utilityTask: true,
      reasoningEffort: 'none',
      system: prompt,
      prompt: conversation
    })

    const result = removeSpecialCharactersForTopicName(text)
    return result ? { text: result } : { text: null, error: i18n.t('error.no_response') }
  } catch (error: unknown) {
    return { text: null, error }
  }
}

export async function fetchNoteSummary({
  content
}: {
  content: string
  assistant?: Assistant
}): Promise<string | null> {
  let prompt = i18n.t('prompts.note_title')
  // Note summarisation always uses the quick-assistant model. The optional
  // assistant parameter was a v1 escape hatch (read assistant.model); in v2 the
  // assistant has no embedded model, so we go straight to the user's quick
  // model preference.
  const model = (await readQuickModel()) ?? (await readDefaultModel())
  if (!model) return null

  if (prompt && containsSupportedVariables(prompt)) {
    prompt = await replacePromptVariables(prompt, model.name)
  }

  // only 2000 chars, no images
  const purifiedContent = purifyMarkdownImages(content.substring(0, 2000))

  try {
    const { text } = await ipcApi.request('ai.text.generate', {
      uniqueModelId: model.id,
      utilityTask: true,
      reasoningEffort: 'none',
      system: prompt,
      prompt: purifiedContent
    })
    return normalizeGeneratedNoteName(text)
  } catch (error: any) {
    return null
  }
}

export async function fetchGenerate({
  prompt,
  content,
  model,
  throwOnError = false,
  signal,
  onTextDelta,
  utilityTask
}: {
  prompt: string
  content: string
  model?: Model
  throwOnError?: boolean
  signal?: AbortSignal
  /** Marks a utility task (prompt helpers), not a conversation turn. */
  utilityTask?: boolean
  /** Streams the reply: each text delta as it arrives; the returned text is still the whole reply. */
  onTextDelta?: (delta: string) => void
}): Promise<string> {
  let stopAbortRelay: (() => void) | undefined
  let stopDeltas: (() => void) | undefined

  try {
    signal?.throwIfAborted()
    const resolvedModel = model ?? (await readDefaultModel())
    if (!resolvedModel) {
      logger.error('fetchGenerate: no model available')
      if (throwOnError) throw new Error(i18n.t('error.model.not_exists'))
      return ''
    }
    signal?.throwIfAborted()

    // Cancellation is main-side: relay the abort to `ai.text.abort` and let the
    // in-flight `ai.text.generate` reject on its own.
    const requestId = signal || onTextDelta ? crypto.randomUUID() : undefined
    if (onTextDelta && requestId) {
      // Subscribed before the request, so the first delta cannot arrive unheard.
      stopDeltas = ipcApi.on('ai.text.delta', (event) => {
        if (event.requestId === requestId) onTextDelta(event.delta)
      })
    }
    if (signal && requestId) {
      const relayAbort = () => void ipcApi.request('ai.text.abort', { requestId }).catch(() => undefined)
      signal.addEventListener('abort', relayAbort, { once: true })
      stopAbortRelay = () => signal.removeEventListener('abort', relayAbort)
    }

    const { text } = await ipcApi.request('ai.text.generate', {
      ...(requestId ? { requestId } : {}),
      ...(onTextDelta ? { streamDeltas: true } : {}),
      uniqueModelId: resolvedModel.id,
      ...(utilityTask ? { utilityTask: true } : {}),
      reasoningEffort: 'none',
      system: prompt,
      prompt: content
    })
    return text || ''
  } catch (error: any) {
    if (!signal?.aborted) {
      logger.error('fetchGenerate failed', error)
    }
    if (throwOnError) throw error
    return ''
  } finally {
    stopAbortRelay?.()
    stopDeltas?.()
  }
}
