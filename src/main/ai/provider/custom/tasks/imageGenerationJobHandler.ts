import type { ImageModelV3File } from '@ai-sdk/provider'

import { application } from '@application'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { loggerService } from '@logger'
import type { VendorBag } from '@main/ai/utils/imageOptions'
import { assertImageRequestActive, discardImageResults, stageImageResults } from '@main/ai/utils/imageResults'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import type { JobHandler } from '@main/core/job/types'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { parseUniqueModelId } from '@shared/data/types/model'
import { getDefaultProviderBilling } from '@shared/utils/providerBillingDefaults'

import { resolveProviderAiSdkConfig } from '../../config'
import { resolveEffectiveEndpoint } from '../../endpoint'
import { imageConnectionKey, imageProtocolDescriptorForNativeTarget } from '../../imageConnection'
import { warnUnsupportedTransportInputs } from '../imageGenerationModel'
import type { ImageGenerationSubmitInput } from '../imageTransport'
import { bindNativeImageTarget, createNativeImageTransport } from '../imageTransportRegistry'
import { executeImageTransport } from '../imageTransportRuntime'
import type { ImageGenerationJobOutput, ImageGenerationJobPayload, ImageJobInput } from './jobTypes'

const logger = loggerService.withContext('ImageGenerationJobHandler')

/** Resolve the saved execution identity and inputs; the runtime owns remote task termination.
 *  Abandon on restart: the consumer is an in-process awaiter, not a durable delivery destination. */
export const imageGenerationJobHandler: JobHandler<ImageGenerationJobPayload> = {
  recovery: 'abandon',
  defaultQueue: (input) => `image-generation.${parseUniqueModelId(input.uniqueModelId).providerId}`,
  defaultConcurrency: 2,
  // Only query failures are retryable; retrying this handler could submit and bill twice.
  defaultRetryPolicy: { maxAttempts: 1, backoff: 'none', baseDelayMs: 0, maxDelayMs: 0 },
  defaultTimeoutMs: 30 * 60_000,
  async execute(ctx) {
    const input = ctx.input
    const { providerId, modelId } = parseUniqueModelId(input.uniqueModelId)
    const provider = providerService.getByProviderId(providerId)
    if (!provider) throw new Error(`Image generation job: provider '${providerId}' not found`)
    const model = modelService.getByKey(providerId, modelId)
    if (!model) throw new Error(`Image generation job: model '${modelId}' not found for provider '${providerId}'`)
    if (
      input.connectionKey !== imageConnectionKey(provider, model, imageProtocolDescriptorForNativeTarget(input.target))
    ) {
      throw new Error('Image generation connection changed while the job was queued; submit a new request')
    }

    const { config, credentialReceipt } = await resolveProviderAiSdkConfig(provider, model, {
      nativeImageTarget: input.target
    })
    // Attribution follows the credential selected for this invocation, not the enqueue-time rotation state.
    const captureContext = createAiUsageCaptureContext({
      providerId: provider.id,
      providerName: provider.name,
      modelId: input.modelId,
      modelName: model.name,
      pricing: model.pricing,
      billing:
        provider.settings.billing ??
        getDefaultProviderBilling(provider, model, resolveEffectiveEndpoint(provider, model).baseUrl),
      billingModelId: modelId,
      trustProviderReportedCost: provider.reportsActualCost,
      reportedCostCurrency: provider.reportedCostCurrency,
      credentialReceipt,
      source: input.source ?? null,
      messageRef: null
    })
    const usageStartedAt = Date.now()

    const transport = await createNativeImageTransport(bindNativeImageTarget(input.target, config))

    const submitInput = await buildSubmitInput(input, ctx.signal)
    warnUnsupportedTransportInputs(transport, submitInput, { jobId: ctx.jobId, uniqueModelId: input.uniqueModelId })
    const urls = await executeImageTransport({
      transport,
      input: submitInput,
      // The handler does not resume abandoned jobs, but persisting the id before
      // the first query still leaves an accurate audit trail for cancellation.
      onTaskSubmitted: (taskId) => ctx.patchMetadata({ taskId }),
      onProgress: (progress) => ctx.reportProgress(progress, { stage: 'polling' }),
      logContext: { jobId: ctx.jobId, uniqueModelId: input.uniqueModelId }
    })

    // Record before local download: the provider invocation completed even if file
    // persistence fails. Polling is part of this invocation, not another billable
    // call; a successful zero-image response is still an observable invocation.
    if (captureContext) {
      const completedAt = Date.now()
      aiUsageRecordService.recordInvocation({
        requestId: `custom-image:${ctx.jobId}`,
        context: captureContext,
        modality: 'image',
        imageCount: urls.length,
        metrics: { timeCompletionMs: Math.max(0, completedAt - usageStartedAt) },
        completedAt
      })
    }

    const files = await stageImageResults(urls, ctx.signal)
    try {
      assertImageRequestActive(ctx.signal)
      ctx.reportProgress(100, { stage: 'done' })
      return { files } satisfies ImageGenerationJobOutput
    } catch (error) {
      await discardImageResults(files)
      throw error
    }
  }
}

async function buildSubmitInput(
  input: ImageGenerationJobPayload,
  signal: AbortSignal
): Promise<ImageGenerationSubmitInput<VendorBag>> {
  const files = input.inputImages.length ? await Promise.all(input.inputImages.map(readImageInput)) : undefined
  const mask = input.mask ? await readImageInput(input.mask) : undefined
  return {
    modelId: input.modelId,
    prompt: input.prompt,
    files,
    mask,
    modelDescriptor: input.target.modelDescriptor,
    requestTimeoutMs: input.requestTimeoutMs,
    paramValues: input.paramValues,
    headers: {},
    signal
  }
}

async function readImageInput(input: ImageJobInput): Promise<ImageModelV3File> {
  if (input.type === 'url') return input
  const { content, mime } = await application.get('FileManager').read(input.fileId, { encoding: 'base64' })
  return { type: 'file', mediaType: mime, data: content }
}

/**
 * Best-effort delete of temp image-input `file_entry` copies. Called by AiService
 * to clean up inputs it created when the job enqueue fails before the job owns
 * them. Once a job is enqueued its inputs are held by `job_file_ref`, and the
 * cleanup pass reclaims them when the job row is pruned — there is no ad-hoc
 * post-job delete (file-entry-cleanup.md §4.1/§5.1). Idempotent and non-throwing.
 */
export async function deleteImageInputEntries(ids: ReadonlyArray<string | undefined>): Promise<void> {
  const present = ids.filter((id): id is string => Boolean(id))
  if (present.length === 0) return
  const fileManager = application.get('FileManager')
  await Promise.all(
    present.map((id) =>
      fileManager.permanentDelete(id).catch((error) => logger.warn('Failed to delete image input entry', { id, error }))
    )
  )
}
