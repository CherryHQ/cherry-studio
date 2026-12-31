import { createHash } from 'node:crypto'

import {
  InvalidArgumentError,
  type LanguageModelV3FilePart,
  type LanguageModelV3Prompt,
  type LanguageModelV3ProviderTool,
  type LanguageModelV3ToolCallPart,
  UnsupportedFunctionalityError
} from '@ai-sdk/provider'
import {
  combineHeaders,
  createJsonErrorResponseHandler,
  createJsonResponseHandler,
  postFormDataToApi,
  mediaTypeToExtension,
  zodSchema
} from '@ai-sdk/provider-utils'
import type { LanguageModelMiddleware } from 'ai'
import * as z from 'zod'

import {
  definePlugin,
  openaiRuntimeProvider as openai,
  type OpenAIProviderSettings
} from '@cherrystudio/model-runtime/runtime'
import { openAIResponsesAudioRejection } from '@shared/ai/nativeAudio'

import type { RequestFeature } from '../feature'
import { resolveNativeFileSupport, supportsOpenAIResponsesMedia } from '../nativeFileSupport'

const uploadedFileSchema = zodSchema(z.object({ id: z.string().startsWith('file-') }))
const uploadErrorHandler = createJsonErrorResponseHandler({
  errorSchema: zodSchema(z.object({ error: z.object({ message: z.string() }) })),
  errorToMessage: (data) => data.error.message
})

type VideoReadExecution = 'server' | 'client'

function readPartVideoExecution(
  providerOptions: LanguageModelV3FilePart['providerOptions'],
  providerOptionsName?: string
): VideoReadExecution | undefined {
  const options = (providerOptionsName ? providerOptions?.[providerOptionsName] : undefined) ?? providerOptions?.openai
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return undefined
  const execution = (options as Record<string, unknown>).execution
  return execution === 'client' || execution === 'server' ? execution : undefined
}

function parseVideoReadCallInput(
  input: unknown
): { execution?: VideoReadExecution; fileId?: string; videoId?: string } | undefined {
  let value = input
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const execution = record.execution === 'client' || record.execution === 'server' ? record.execution : undefined
  const fileId = typeof record.fileId === 'string' ? record.fileId : undefined
  const videoId = typeof record.videoId === 'string' ? record.videoId : undefined
  return { execution, fileId, videoId }
}

function reconcileVideoReadHistory(
  prompt: LanguageModelV3Prompt,
  options: {
    providerVideoReadToolName?: string
    defaultExecution: VideoReadExecution
    providerOptionsName?: string
  }
): LanguageModelV3Prompt {
  const { providerVideoReadToolName, defaultExecution, providerOptionsName } = options
  const precedingServerFileIds = new Set<string>()
  const precedingClientVideoIds = new Set<string>()
  const keptVideoCallIds = new Set<string>()
  const droppedVideoCallIds = new Set<string>()

  const isMatchingVideoReadCall = (part: LanguageModelV3ToolCallPart): boolean =>
    providerVideoReadToolName !== undefined
      ? part.toolName === providerVideoReadToolName
      : part.toolName === 'video_read' && part.providerExecuted === true

  const isMatchingAssistantVideoReadResult = (toolName: string): boolean =>
    providerVideoReadToolName !== undefined ? toolName === providerVideoReadToolName : toolName === 'video_read'

  const nextPrompt: LanguageModelV3Prompt = []
  for (const message of prompt) {
    if (message.role === 'user') {
      for (const part of message.content) {
        if (
          part.type === 'file' &&
          part.mediaType.startsWith('video/') &&
          typeof part.data === 'string' &&
          part.data.length > 0
        ) {
          const execution = readPartVideoExecution(part.providerOptions, providerOptionsName) ?? defaultExecution
          if (execution === 'client') {
            precedingClientVideoIds.add(part.data)
          } else if (part.data.startsWith('file-')) {
            precedingServerFileIds.add(part.data)
          }
        }
      }
      nextPrompt.push(message)
      continue
    }

    if (message.role === 'assistant') {
      let changed = false
      const content = message.content.filter((part) => {
        if (part.type === 'tool-call' && isMatchingVideoReadCall(part)) {
          const parsed = parseVideoReadCallInput(part.input)
          const execution = parsed?.execution ?? defaultExecution
          const valid =
            execution === 'client'
              ? precedingClientVideoIds.size > 0 &&
                (parsed?.videoId === undefined || precedingClientVideoIds.has(parsed.videoId))
              : precedingServerFileIds.size > 0 &&
                (parsed?.fileId === undefined || precedingServerFileIds.has(parsed.fileId))
          if (valid) {
            keptVideoCallIds.add(part.toolCallId)
            return true
          }
          droppedVideoCallIds.add(part.toolCallId)
          changed = true
          return false
        }
        if (part.type === 'tool-result' && isMatchingAssistantVideoReadResult(part.toolName)) {
          if (droppedVideoCallIds.has(part.toolCallId) || !keptVideoCallIds.has(part.toolCallId)) {
            changed = true
            return false
          }
        }
        return true
      })
      if (changed && content.length === 0) continue
      nextPrompt.push(changed ? { ...message, content } : message)
      continue
    }

    if (message.role === 'tool') {
      let changed = false
      const content = message.content.filter((part) => {
        if (part.type !== 'tool-result') return true
        if (providerVideoReadToolName !== undefined) {
          if (
            part.toolName === providerVideoReadToolName &&
            (droppedVideoCallIds.has(part.toolCallId) || !keptVideoCallIds.has(part.toolCallId))
          ) {
            changed = true
            return false
          }
        } else if (part.toolName === 'video_read' && droppedVideoCallIds.has(part.toolCallId)) {
          // Only drop results paired with dropped provider-executed calls; keep caller function results.
          changed = true
          return false
        }
        return true
      })
      if (changed && content.length === 0) continue
      nextPrompt.push(changed ? { ...message, content } : message)
      continue
    }

    nextPrompt.push(message)
  }

  return nextPrompt
}

export function createOpenAIVideoMiddleware(settings: OpenAIProviderSettings): LanguageModelMiddleware {
  const uploads = new Map<string, Promise<string>>()
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      const providerVideoReadTool = params.tools?.find(
        (tool): tool is LanguageModelV3ProviderTool => tool.type === 'provider' && tool.id === 'openai.video_read'
      )
      const providerVideoReadToolName = providerVideoReadTool?.name
      const defaultVideoReadExecution: VideoReadExecution =
        providerVideoReadTool?.args?.execution === 'client' ? 'client' : 'server'

      const hasVideo = params.prompt.some(
        (message) =>
          message.role === 'user' &&
          message.content.some((part) => part.type === 'file' && part.mediaType.startsWith('video/'))
      )
      if (hasVideo && params.tools?.some((tool) => tool.type === 'function' && tool.name === 'video_read')) {
        throw new InvalidArgumentError({
          argument: 'tools',
          message: 'video_read tool conflict: native video requires the OpenAI hosted tool'
        })
      }
      if (hasVideo && !providerVideoReadTool) {
        throw new InvalidArgumentError({
          argument: 'tools',
          message: 'Native video requires the enabled OpenAI hosted video_read tool'
        })
      }
      const uploadedPrompt = await Promise.all(
        params.prompt.map(async (message) => {
          if (message.role !== 'user') return message
          const content = await Promise.all(
            message.content.map(async (part) => {
              if (part.type === 'file' && part.mediaType.startsWith('audio/') && !(part.data instanceof URL)) {
                const encodedBytes =
                  typeof part.data === 'string' ? part.data.length : 4 * Math.ceil(part.data.byteLength / 3)
                const reason = openAIResponsesAudioRejection(
                  part.mediaType,
                  encodedBytes + `data:${part.mediaType};base64,`.length
                )
                if (reason) return { type: 'text' as const, text: `[audio attachment omitted: ${reason}]` }
              }
              if (part.type !== 'file' || !part.mediaType.startsWith('video/')) return part
              const partExecution =
                readPartVideoExecution(part.providerOptions, settings.name) ?? defaultVideoReadExecution
              if (partExecution === 'client' && typeof part.data === 'string' && part.data.length > 0) return part
              if (typeof part.data === 'string' && part.data.startsWith('file-')) return part
              if (part.data instanceof URL) {
                throw new UnsupportedFunctionalityError({ functionality: 'OpenAI video file parts with URLs' })
              }
              params.abortSignal?.throwIfAborted()
              const bytes = typeof part.data === 'string' ? Buffer.from(part.data, 'base64') : part.data
              const key = createHash('sha256').update(part.mediaType).update(bytes).digest('hex')
              let upload = uploads.get(key)
              if (!upload) {
                const formData = new FormData()
                formData.set('purpose', 'user_data')
                formData.set('expires_after[anchor]', 'created_at')
                formData.set('expires_after[seconds]', '86400')
                formData.set(
                  'file',
                  new Blob([new Uint8Array(bytes)], { type: part.mediaType }),
                  part.filename ?? `video.${mediaTypeToExtension(part.mediaType) ?? 'mp4'}`
                )
                const headers = new Headers()
                const combinedHeaders = combineHeaders(
                  {
                    Authorization: `Bearer ${settings.apiKey}`,
                    'OpenAI-Organization': settings.organization,
                    'OpenAI-Project': settings.project,
                    ...settings.headers
                  },
                  params.headers
                )
                for (const [key, value] of Object.entries(combinedHeaders)) {
                  if (value !== undefined) headers.set(key, value)
                }
                // Multipart requests need their own boundary, even when the chat headers declare JSON.
                headers.delete('content-type')
                upload = postFormDataToApi({
                  url: `${(settings.baseURL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')}/files`,
                  headers: Object.fromEntries(headers),
                  formData,
                  failedResponseHandler: uploadErrorHandler,
                  successfulResponseHandler: createJsonResponseHandler(uploadedFileSchema),
                  abortSignal: params.abortSignal,
                  fetch: settings.fetch
                }).then(({ value }) => value.id)
                uploads.set(key, upload)
                void upload.catch(() => uploads.delete(key))
              }
              const fileId = await upload
              params.abortSignal?.throwIfAborted()
              return { ...part, data: fileId }
            })
          )
          return { ...message, content }
        })
      )
      // Drop historical video_read items whose preceding input_video_reference was pruned or replaced.
      const reconciledPrompt = reconcileVideoReadHistory(uploadedPrompt, {
        providerVideoReadToolName,
        defaultExecution: defaultVideoReadExecution,
        providerOptionsName: settings.name
      })
      let tools = params.tools
      let toolChoice = params.toolChoice
      if (!hasVideo && providerVideoReadTool) {
        const remainingTools = params.tools?.filter(
          (tool) => !(tool.type === 'provider' && tool.id === 'openai.video_read')
        )
        tools = remainingTools && remainingTools.length > 0 ? remainingTools : undefined
        if (toolChoice?.type === 'tool' && toolChoice.toolName === providerVideoReadToolName) {
          toolChoice = undefined
        }
      }
      return { ...params, prompt: reconciledPrompt, tools, toolChoice }
    }
  }
}

export const openaiVideoFeature: RequestFeature = {
  name: 'openai-video',
  applies: (scope) =>
    resolveNativeFileSupport(scope.provider, scope.model, {
      aiSdkProviderId: scope.aiSdkProviderId,
      runtimeProviderId: scope.sdkConfig.providerId,
      endpointType: scope.endpointType
    }).audioInputPolicy === 'openai-responses',
  contributeModelAdapters: (scope) => [
    definePlugin({
      name: 'openai-video',
      configureContext: (context) => {
        context.middlewares ??= []
        context.middlewares.push(
          createOpenAIVideoMiddleware(scope.sdkConfig.providerSettings as OpenAIProviderSettings)
        )
      },
      transformParams: (params) => {
        const mayContainVideo = scope.request.messages?.some(
          (message) =>
            message.role === 'user' &&
            message.parts.some(
              (part) =>
                part.type === 'file' &&
                (part.mediaType.startsWith('video/') || part.mediaType === 'application/octet-stream')
            )
        )
        if (
          scope.request.disableTools ||
          !mayContainVideo ||
          !supportsOpenAIResponsesMedia(scope.provider, scope.model, {
            aiSdkProviderId: scope.aiSdkProviderId,
            runtimeProviderId: scope.sdkConfig.providerId,
            endpointType: scope.endpointType
          })
        )
          return params
        return { ...params, tools: { video_read: openai.tools.videoRead({ execution: 'server' }), ...params.tools } }
      }
    })
  ]
}
