import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginGeneratedImage, ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import { UniqueModelIdSchema } from '@shared/data/types/model'

type ModelGrant = 'model.generate' | 'model.image.generate'

const maxImageBytes = 16 * 1024 * 1024
const maxImagePixels = 8192 * 8192

export function createPluginModel(
  plugin: { id: string; name?: string },
  lifetime: AbortSignal,
  checkAccess: (grant: ModelGrant) => void,
  begin: () => () => void
): ServerPluginContext['model'] {
  let busy = false
  async function run<T>(
    grant: ModelGrant,
    input: { prompt: string; signal?: AbortSignal },
    send: (signal: AbortSignal) => Promise<T | undefined>
  ): Promise<T> {
    checkAccess(grant)
    if (busy) throw new PluginError(PluginErrorCode.RATE_LIMITED)
    if (typeof input?.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 16_384)
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT)

    const timeout = AbortSignal.timeout(grant === 'model.generate' ? 60_000 : 300_000)
    const revoked = new AbortController()
    const signals = [lifetime, timeout, revoked.signal]
    if (input.signal) signals.push(input.signal)
    const signal = AbortSignal.any(signals)
    if (signal.aborted) throw new PluginError(PluginErrorCode.CANCELLED)
    const unsubscribe = application
      .get('PreferenceService')
      .subscribeChange('plugin.official.denied_access', (denied) => {
        if (denied?.[plugin.id]?.includes(grant)) revoked.abort()
      })
    const end = begin()
    busy = true
    try {
      // Provider failures can include credentials or request data. Never relay the original error.
      const result = await send(signal).catch(() => undefined)
      checkAccess(grant)
      if (revoked.signal.aborted) throw new PluginError(PluginErrorCode.PERMISSION_DENIED)
      if (timeout.aborted) throw new PluginError(PluginErrorCode.TIMEOUT)
      if (signal.aborted) throw new PluginError(PluginErrorCode.CANCELLED)
      if (result === undefined) throw new PluginError(PluginErrorCode.UNAVAILABLE)
      return result
    } finally {
      unsubscribe()
      busy = false
      end()
    }
  }
  return {
    async generateText(input) {
      if (
        (input?.model !== 'quick' && input?.model !== 'default') ||
        (input.system !== undefined && (typeof input.system !== 'string' || input.system.length > 4096))
      )
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT)
      return run('model.generate', input, async (signal) => {
        const preferences = application.get('PreferenceService')
        const quick = input.model === 'quick' ? preferences.get('feature.quick_assistant.model_id') : null
        const uniqueModelId = UniqueModelIdSchema.parse(quick ?? preferences.get('chat.default_model_id'))
        const { text } = await application.get('AiService').generateText({
          uniqueModelId,
          conversation: { id: randomUUID(), singleShot: true },
          utilityTask: true,
          pluginSource: plugin,
          reasoningEffort: 'none',
          disableTools: true,
          system: input.system,
          prompt: input.prompt,
          requestOptions: { signal, maxRetries: 0 }
        })
        return text.length <= 8192 ? text.trim() || undefined : undefined
      })
    },
    generateImage(input) {
      return run('model.image.generate', input, async (signal) => {
        const uniqueModelId = UniqueModelIdSchema.parse(
          application.get('PreferenceService').get('feature.paintings.default_model_id')
        )
        const { files } = await application.get('AiService').generateImage({
          uniqueModelId,
          prompt: input.prompt,
          mode: 'generate',
          paramValues: {},
          cleanupPolicy: 'delete_when_unreferenced',
          requestOptions: { signal, maxRetries: 0 }
        })
        if (!files.length || files.length > 4) return
        let remaining = maxImageBytes
        const images: PluginGeneratedImage[] = []
        for (const file of files) {
          signal.throwIfAborted()
          if (file.origin !== 'internal' || file.size <= 0 || file.size > remaining) return
          remaining -= file.size
          const { mime, content } = await application.get('FileManager').read(file.id, { encoding: 'base64' })
          if (
            !/^image\/(?:png|jpeg|webp|gif|avif)$/.test(mime) ||
            !content ||
            Buffer.byteLength(content, 'base64') !== file.size
          )
            return
          const bytes = Buffer.from(content, 'base64')
          const { default: sharp } = await import('sharp')
          const image = sharp(bytes, { limitInputPixels: maxImagePixels, animated: true })
          const { format, compression } = await image.metadata()
          const type = format === 'heif' && compression === 'av1' ? 'avif' : format
          if (bytes.length !== file.size || mime !== 'image/' + type) return
          // Header checks alone accept truncated images. Decode without retaining the full raster.
          await image.resize(1, 1, { fit: 'fill' }).raw().toBuffer()
          images.push({ mimeType: mime, base64: content })
        }
        return images
      })
    }
  }
}
