import { APICallError } from '@ai-sdk/provider'
import {
  createJsonResponseHandler,
  type FetchFunction,
  postJsonToApi,
  withoutTrailingSlash
} from '@ai-sdk/provider-utils'
import * as z from 'zod'

import { resolveImageRequestSize } from '@main/ai/utils/aiSdkNativeBindings'
import type { VendorBag } from '@main/ai/utils/imageOptions'

import { completedImageTransportSubmission, type ImmediateImageGenerationTransport } from '../imageTransport'
import { combineImageTransportHeaders, createImageTransportErrorResponseHandler } from '../imageTransportHttp'
import { fileToDataUrl } from '../transportUtils'

type MinimaxParams = Pick<VendorBag, 'addWatermark' | 'promptEnhancement' | 'outputFormat'>

const responseSchema = z
  .object({
    base_resp: z.object({ status_code: z.number().int(), status_msg: z.string().nullish() }).passthrough(),
    data: z
      .object({
        image_urls: z.array(z.string().min(1)).nullish(),
        image_base64: z.array(z.string().min(1)).nullish()
      })
      .passthrough()
      .nullish()
  })
  .passthrough()

export function createMinimaxImageTransport(settings: {
  baseURL: string
  apiKey: string
  headers: Record<string, string> | undefined
  fetch: FetchFunction | undefined
}): ImmediateImageGenerationTransport<MinimaxParams> {
  return {
    task: { kind: 'unsupported' },
    supportsInput: () => ({ files: true, mask: false }),
    async submit(input) {
      const params = input.paramValues
      const size = resolveImageRequestSize(params.size)
      const dimensions = size?.match(/^(\d+)x(\d+)$/)
      if (size !== undefined && !dimensions) throw new Error('MiniMax size requires width x height')
      const body = {
        model: input.modelId,
        prompt: input.prompt ?? '',
        n: params.numImages ?? 1,
        ...(dimensions && { width: Number(dimensions[1]), height: Number(dimensions[2]) }),
        ...(params.aspectRatio !== undefined && params.aspectRatio !== 'auto' && { aspect_ratio: params.aspectRatio }),
        ...(params.seed !== undefined && { seed: params.seed }),
        ...(params.addWatermark !== undefined && { aigc_watermark: params.addWatermark }),
        ...(params.promptEnhancement !== undefined && { prompt_optimizer: params.promptEnhancement }),
        ...(params.outputFormat !== undefined && { response_format: params.outputFormat }),
        ...(input.files?.length && {
          subject_reference: input.files.map((file) => ({ type: 'character', image_file: fileToDataUrl(file) }))
        })
      }
      const url = `${withoutTrailingSlash(settings.baseURL)}/image_generation`
      const { value, responseHeaders } = await postJsonToApi({
        url,
        body,
        headers: combineImageTransportHeaders(
          { Authorization: `Bearer ${settings.apiKey}` },
          settings.headers,
          input.headers
        ),
        abortSignal: input.signal,
        fetch: settings.fetch,
        failedResponseHandler: createImageTransportErrorResponseHandler(),
        successfulResponseHandler: createJsonResponseHandler(responseSchema)
      })
      if (value.base_resp.status_code !== 0) {
        throw new APICallError({
          message: value.base_resp.status_msg || `MiniMax error ${value.base_resp.status_code}`,
          url,
          requestBodyValues: body,
          statusCode: 200,
          responseHeaders,
          responseBody: JSON.stringify(value),
          isRetryable: false
        })
      }
      return completedImageTransportSubmission(
        [...(value.data?.image_urls ?? []), ...(value.data?.image_base64 ?? [])],
        'MiniMax image'
      )
    }
  }
}
