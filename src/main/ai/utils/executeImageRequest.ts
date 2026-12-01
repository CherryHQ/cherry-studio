import { NoImageGeneratedError } from 'ai'

import { application } from '@application'
import { generateImage as aiCoreGenerateImage } from '@cherrystudio/ai-core'
import type { SourceSnapshot } from '@data/services/AiUsageRecordService'
import { jobService } from '@data/services/JobService'
import type { JobHandle } from '@main/core/job/types'
import { t } from '@main/i18n'
import { downloadImageAsBase64, downloadPublicImageAsBase64 } from '@main/utils/downloadAsBase64'
import { createPaintingGenerateError } from '@shared/ai/paintingGenerateError'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'
import { Base64StringSchema } from '@shared/types/file'

import type { AiImageRequest, AiImageResult, AsInProcess } from '../AiService'
import type { NativeImageTarget } from '../provider/custom/imageTransportRegistry'
import { deleteImageInputEntries } from '../provider/custom/tasks/imageGenerationJobHandler'
import type { ImageGenerationJobPayload, ImageJobInput } from '../provider/custom/tasks/jobTypes'
import { imageGenerationJobOutputSchema } from '../provider/custom/tasks/jobTypes'
import { buildSdkImageOptions, resolveSdkImageConfig } from '../provider/imageSdk'
import type { AppProviderSettingsMap } from '../types'
import { customFetch } from './customFetch'
import { assertImageRequestActive, discardImageResults, stageImageResults } from './imageResults'
import { assertImageMediaType, type prepareImageExecution } from './prepareImageRequest'
import { createModelUsageCaptureContext, createProviderCallHandler } from './usageCapture'

type PreparedImageExecution = ReturnType<typeof prepareImageExecution>

/** Synchronous business commit, before the abort registry releases this request. */
export type ImageResultDelivery = (result: AiImageResult) => undefined

/** Execute the prepared scheduling decision, then deliver persisted image files. */
export async function executeImageRequest(
  prepared: PreparedImageExecution,
  source: SourceSnapshot | undefined,
  deliver?: ImageResultDelivery
): Promise<AiImageResult> {
  let result: AiImageResult | undefined
  const signal = prepared.request.requestOptions?.signal
  try {
    assertImageRequestActive(signal)
    result = await stageImageRequest(prepared, source)
    assertImageRequestActive(signal)
    if (deliver) deliver(result)
    else if (prepared.request.cleanupPolicy === 'manual') {
      result = { files: application.get('FileManager').retainEntries(result.files.map((file) => file.id)) }
    }
    return result
  } catch (error) {
    if (result) await discardImageResults(result.files)
    throw error
  }
}

async function stageImageRequest(
  prepared: PreparedImageExecution,
  source: SourceSnapshot | undefined
): Promise<AiImageResult> {
  const { request, target } = prepared
  if (target.scheduling === 'job') {
    return executeImageJob(
      { ...request, uniqueModelId: prepared.model.id },
      request.requestOptions?.signal,
      source,
      target.protocol,
      target.modelId,
      target.connectionKey
    )
  }
  const { result } = await executeDirectImageRequest(prepared, source)
  const urls = result.images.map((image) => {
    if (!image.base64 || !image.mediaType) throw new Error('Image generation returned an invalid image')
    return `data:${image.mediaType};base64,${image.base64}`
  })
  return { files: await stageImageResults(urls, request.requestOptions?.signal) }
}

/** Probes use the same prepared adapter and runtime, without creating an undeliverable Job or output files. */
export async function probeImageRequest(prepared: PreparedImageExecution): Promise<void> {
  await executeDirectImageRequest(prepared, undefined)
}

async function executeDirectImageRequest(prepared: PreparedImageExecution, source: SourceSnapshot | undefined) {
  const { request, provider, model, target } = prepared
  const signal = request.requestOptions?.signal
  const { sdkConfig, credentialReceipt } = await resolveSdkImageConfig(provider, model, target, request.apiKeyOverride)
  const sdkRequest =
    target.kind === 'sdk'
      ? {
          ...request,
          inputImages: request.inputImages
            ? await Promise.all(request.inputImages.map((image) => downloadSdkImageInput(image, prepared, signal)))
            : undefined,
          mask: request.mask ? await downloadSdkImageInput(request.mask, prepared, signal) : undefined
        }
      : request
  const downloadSettings = sdkConfig.providerId === 'openai-compatible' ? sdkConfig.providerSettings : undefined
  let imageDownloadFailed = false
  let imageDownloadErrorDetails: string | undefined
  const imageParams = {
    ...buildSdkImageOptions(sdkRequest, sdkConfig, signal),
    experimental_download: async (downloads) => {
      return Promise.all(
        downloads.map(async ({ url }) => {
          const downloaded =
            sdkConfig.providerId === 'google'
              ? await downloadPublicImageAsBase64(url.href, signal)
              : await downloadImageAsBase64(url.href, {
                  signal,
                  // Keep all hops of a provider-authenticated download on the manual redirect path.
                  fetch: downloadSettings ? undefined : customFetch,
                  baseURL: downloadSettings?.baseURL,
                  apiKey: downloadSettings?.apiKey,
                  onHttpError: (host, status) => {
                    imageDownloadErrorDetails = `${host}, HTTP ${status}`
                  }
                })
          if (!downloaded) {
            imageDownloadFailed = true
            return null
          }
          return {
            data: Buffer.from(downloaded.data, 'base64'),
            mediaType: downloaded.media_type
          }
        })
      )
    }
  }

  const imageUsageContext = createModelUsageCaptureContext({
    provider,
    model,
    sdkModelId: sdkConfig.modelId,
    credentialReceipt,
    source,
    messageRef: null
  })
  try {
    const result = await aiCoreGenerateImage<AppProviderSettingsMap>(sdkConfig.providerId, sdkConfig.providerSettings, {
      ...imageParams,
      onProviderCallStart: () => createProviderCallHandler(imageUsageContext())
    })
    if (signal?.aborted) throw new DOMException('Image generation aborted', 'AbortError')
    return { result, sdkConfig }
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Image generation aborted', 'AbortError')
    if (imageDownloadFailed && NoImageGeneratedError.isInstance(error)) {
      const message = t('paintings.image_download_failed')
      throw createPaintingGenerateError('REMOTE_ERROR', {
        message: imageDownloadErrorDetails ? `${message} (${imageDownloadErrorDetails})` : message
      })
    }
    throw error
  }
}

async function downloadSdkImageInput(
  image: string,
  prepared: PreparedImageExecution,
  signal: AbortSignal | undefined
): Promise<string> {
  if (image.startsWith('data:')) return image
  const downloaded = await downloadImageAsBase64(image, { signal, fetch: customFetch })
  if (!downloaded) throw createPaintingGenerateError('IMAGE_RETRY_REQUIRED')
  assertImageMediaType(prepared.capability, downloaded.media_type)
  return `data:${downloaded.media_type};base64,${downloaded.data}`
}

async function executeImageJob(
  request: AsInProcess<AiImageRequest>,
  signal: AbortSignal | undefined,
  source: SourceSnapshot | undefined,
  target: NativeImageTarget,
  modelId: string,
  connectionKey: string
): Promise<AiImageResult> {
  const uniqueModelId = request.uniqueModelId
  if (!uniqueModelId) throw new Error('executeImageJob requires a uniqueModelId')

  const fileManager = application.get('FileManager')
  const jobManager = application.get('JobManager')

  const createdEntryIds: string[] = []
  const persistInputImage = async (value: string): Promise<ImageJobInput> => {
    if (!value.startsWith('data:')) return { type: 'url', url: value }
    const entry = await fileManager.createInternalEntry({
      source: 'base64',
      data: Base64StringSchema.parse(value),
      cleanupPolicy: 'delete_when_unreferenced'
    })
    createdEntryIds.push(entry.id)
    return { type: 'file', fileId: entry.id }
  }

  let handle: JobHandle
  try {
    // allSettled (not all) so every create resolves before we decide: a partial
    // failure still leaves `createdEntryIds` complete for the catch to clean up.
    if (signal?.aborted) throw new DOMException('Image generation aborted', 'AbortError')
    const settled = await Promise.allSettled((request.inputImages ?? []).map(persistInputImage))
    const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (rejected) throw rejected.reason
    const inputImages = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    const mask = request.mask ? await persistInputImage(request.mask) : undefined
    if (signal?.aborted) throw new DOMException('Image generation aborted', 'AbortError')

    const payload: ImageGenerationJobPayload = {
      uniqueModelId,
      modelId,
      connectionKey,
      prompt: request.prompt,
      paramValues: request.paramValues,
      inputImages,
      mask,
      target,
      requestTimeoutMs: request.requestTimeoutMs,
      ...(source && { source })
    }
    // Publish the Job and its input ownership atomically, before GC can reclaim the inputs.
    handle = application.get('DbService').withWriteTx((tx) => {
      const jobHandle = jobManager.enqueueTx(tx, 'image-generation.generate', payload)
      jobService.addFileRefsTx(tx, [
        ...inputImages.flatMap((image) =>
          image.type === 'file'
            ? [
                {
                  fileEntryId: image.fileId,
                  sourceId: jobHandle.id,
                  role: 'input' as const
                }
              ]
            : []
        ),
        ...(mask?.type === 'file' ? [{ fileEntryId: mask.fileId, sourceId: jobHandle.id, role: 'mask' as const }] : [])
      ])
      return jobHandle
    })
  } catch (error) {
    // Setup failed before the job owns the payload — clean up what we created.
    await deleteImageInputEntries(createdEntryIds)
    throw error
  }

  // Reuse the existing IPC AbortController (ai.image.abort): when it fires,
  // cancel the job (which aborts the handler + remote task).
  const onAbort = () => void jobManager.cancel(handle.id, 'aborted by user').catch(() => {})
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })

  let snapshot: JobSnapshot
  try {
    snapshot = await handle.finished
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }

  if (snapshot.status === 'completed') {
    return imageGenerationJobOutputSchema.parse(snapshot.output)
  }
  if (snapshot.status === 'cancelled') {
    throw new DOMException('Image generation aborted', 'AbortError')
  }
  // Empty vendor error bodies still need a message the renderer can display.
  throw new Error(snapshot.error?.message || 'Image generation failed')
}
