import type { ImageModelV3File } from '@ai-sdk/provider'
import * as z from 'zod'

import type { ParamValues } from '@cherrystudio/provider-registry'
import type { SourceSnapshot } from '@data/services/AiUsageRecordService'
import { FileEntrySchema, type FileEntry } from '@shared/data/types/file'
import type { UniqueModelId } from '@shared/data/types/model'

import type { NativeImageTarget } from '../imageTransportRegistry'

export type ImageJobInput = Extract<ImageModelV3File, { type: 'url' }> | { type: 'file'; fileId: FileEntry['id'] }

/** Prepared protocol and canonical parameters, without credentials or inline image bytes.
 *  URL inputs keep their protocol representation; local copies are held by job_file_ref. */
export interface ImageGenerationJobPayload {
  uniqueModelId: UniqueModelId
  modelId: string
  connectionKey: string
  prompt: string
  paramValues: ParamValues
  inputImages: ImageJobInput[]
  mask: ImageJobInput | undefined
  /** Per-model transport routing, derived in main from the registry — persisted
   *  here so the handler reaches the right endpoint / response family without
   *  re-resolving the registry. */
  target: NativeImageTarget
  /** Per-attempt submit timeout (ms); omitted uses the transport default. */
  requestTimeoutMs?: number
  /** Non-secret request source captured when the job is enqueued. */
  source?: SourceSnapshot
}

/** Job output — the persisted result FileEntries the IPC layer returns verbatim. */
export const imageGenerationJobOutputSchema = z.object({ files: z.array(FileEntrySchema).min(1) })
export type ImageGenerationJobOutput = z.infer<typeof imageGenerationJobOutputSchema>

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'image-generation.generate': ImageGenerationJobPayload
  }
}
