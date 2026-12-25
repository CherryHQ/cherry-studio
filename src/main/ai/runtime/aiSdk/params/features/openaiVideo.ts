import { createHash } from 'node:crypto'

import { openai, type OpenAIProviderSettings } from '@ai-sdk/openai'
import { InvalidArgumentError, UnsupportedFunctionalityError } from '@ai-sdk/provider'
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

import { definePlugin } from '@cherrystudio/ai-core'
import { openAIResponsesAudioRejection } from '@shared/ai/nativeAudio'

import type { RequestFeature } from '../feature'
import { resolveNativeFileSupport, supportsOpenAIResponsesMedia } from '../nativeFileSupport'

const uploadedFileSchema = zodSchema(z.object({ id: z.string().startsWith('file-') }))
const uploadErrorHandler = createJsonErrorResponseHandler({
  errorSchema: zodSchema(z.object({ error: z.object({ message: z.string() }) })),
  errorToMessage: (data) => data.error.message
})

export function createOpenAIVideoMiddleware(settings: OpenAIProviderSettings): LanguageModelMiddleware {
  const uploads = new Map<string, Promise<string>>()
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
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
      if (hasVideo && !params.tools?.some((tool) => tool.type === 'provider' && tool.id === 'openai.video_read')) {
        throw new InvalidArgumentError({
          argument: 'tools',
          message: 'Native video requires the enabled OpenAI hosted video_read tool'
        })
      }
      const prompt = await Promise.all(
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
      return { ...params, prompt }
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
