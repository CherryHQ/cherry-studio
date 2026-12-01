import { createJsonResponseHandler, type FetchFunction, getFromApi, postJsonToApi } from '@ai-sdk/provider-utils'
import * as z from 'zod'

import type { VendorBag } from '@main/ai/utils/imageOptions'

import {
  AIHUBMIX_FLUX_POLL_POLICY,
  completedImageTransportTask,
  type ImageGenerationSubmitInput,
  type ImageTransportTaskContext,
  type ImageTransportTaskState,
  submittedImageTransportSubmission,
  type TaskImageGenerationTransport
} from '../imageTransport'
import { combineImageTransportHeaders, createImageTransportErrorResponseHandler } from '../imageTransportHttp'
import { fileToDataUrl } from '../transportUtils'

/**
 * AiHubMix BFL async FLUX transport.
 *
 * Backs `flux-2-flex` / `flux-2-pro` / `flux-kontext-max` — three BFL
 * models that aihubmix exposes as task-based async endpoints (the
 * remaining FLUX variants — `FLUX-1.1-pro`, `FLUX.1-Kontext-pro` — are
 * synchronous and stay on the OpenAI-compat default branch).
 *
 * Wire shape (per https://docs.aihubmix.com/cn/api/Image-Gen):
 *   submit : POST `${apiRoot}/v1/models/bfl/<modelId>/predictions`
 *            body  `{ input: { prompt, aspect_ratio?, safety_tolerance?,
 *                              input_image?, seed? } }`
 *            resp  `{ output: [{ taskId, polling_url }] }`
 *   poll   : GET  `${apiRoot}/v1/tasks/<taskId>`
 *            resp  `{ status: 'Pending'|'Ready'|'Error'|…,
 *                     result: { sample: 'https://...' } }`
 *
 * Parameter values arrive in canonical form; only this endpoint encodes vendor field names.
 */
export interface AihubmixFluxTransportSettings {
  apiRoot: string
  apiKey: string
  headers?: Record<string, string | undefined>
  fetch?: FetchFunction
}

/** The one vendor knob BFL takes beyond the native params. */
export type AihubmixFluxBag = Pick<VendorBag, 'safetyTolerance'>

const aihubmixFluxSubmitSchema = z
  .object({ output: z.array(z.object({ taskId: z.string().min(1) }).passthrough()).min(1) })
  .passthrough()
const aihubmixFluxQuerySchema = z
  .object({
    status: z.enum(['Pending', 'Ready', 'Error', 'Request Moderated', 'Content Moderated', 'Task not found']),
    result: z
      .object({ sample: z.string().min(1).optional(), samples: z.array(z.string().min(1)).min(1).optional() })
      .passthrough()
      .optional(),
    detail: z.string().optional()
  })
  .passthrough()

class AihubmixFluxTransport implements TaskImageGenerationTransport<AihubmixFluxBag> {
  private readonly settings: AihubmixFluxTransportSettings

  readonly task: TaskImageGenerationTransport<AihubmixFluxBag>['task'] = {
    kind: 'supported' as const,
    pollPolicy: AIHUBMIX_FLUX_POLL_POLICY,
    query: (taskId: string, context: Parameters<AihubmixFluxTransport['query']>[1]) => this.query(taskId, context),
    cancel: { kind: 'unsupported' as const }
  }

  constructor(settings: AihubmixFluxTransportSettings) {
    this.settings = settings
  }

  supportsInput() {
    return { files: true, mask: false }
  }

  async submit(input: ImageGenerationSubmitInput<AihubmixFluxBag>) {
    const aspectRatio = input.paramValues.aspectRatio === 'auto' ? undefined : input.paramValues.aspectRatio
    const inputBody: Record<string, unknown> = {}
    if (input.prompt) inputBody.prompt = input.prompt

    if (aspectRatio) inputBody.aspect_ratio = aspectRatio
    if (input.paramValues.seed !== undefined) inputBody.seed = input.paramValues.seed
    if (input.paramValues.safetyTolerance !== undefined) {
      inputBody.safety_tolerance = input.paramValues.safetyTolerance
    }

    const firstFile = input.files?.[0]
    if (firstFile) inputBody.input_image = fileToDataUrl(firstFile)

    const url = `${this.settings.apiRoot}/v1/models/bfl/${input.modelId}/predictions`
    const response = await postJsonToApi({
      url,
      headers: combineImageTransportHeaders(
        { Authorization: `Bearer ${this.settings.apiKey}` },
        this.settings.headers,
        input.headers
      ),
      body: { input: inputBody },
      abortSignal: input.signal,
      fetch: this.settings.fetch,
      failedResponseHandler: createImageTransportErrorResponseHandler(),
      successfulResponseHandler: createJsonResponseHandler(aihubmixFluxSubmitSchema)
    })
    return submittedImageTransportSubmission(response.value.output[0].taskId, 'AiHubMix FLUX')
  }

  private async query(
    taskId: string,
    context: ImageTransportTaskContext<AihubmixFluxBag, AbortSignal>
  ): Promise<ImageTransportTaskState> {
    const url = `${this.settings.apiRoot}/v1/tasks/${encodeURIComponent(taskId)}`
    const response = await getFromApi({
      url,
      headers: combineImageTransportHeaders(
        { Authorization: `Bearer ${this.settings.apiKey}` },
        this.settings.headers,
        context.headers
      ),
      abortSignal: context.signal,
      fetch: this.settings.fetch,
      failedResponseHandler: createImageTransportErrorResponseHandler(),
      successfulResponseHandler: createJsonResponseHandler(aihubmixFluxQuerySchema)
    })
    if (response.value.status === 'Ready') {
      const urls = response.value.result?.sample
        ? [response.value.result.sample]
        : (response.value.result?.samples ?? [])
      return completedImageTransportTask(urls, 'AiHubMix FLUX task')
    }
    if (response.value.status !== 'Pending') {
      return {
        kind: 'failed',
        message: response.value.detail || response.value.status
      }
    }
    return { kind: 'pending' }
  }
}

export function createAihubmixFluxTransport(settings: AihubmixFluxTransportSettings): AihubmixFluxTransport {
  return new AihubmixFluxTransport(settings)
}

export type { AihubmixFluxTransport }
