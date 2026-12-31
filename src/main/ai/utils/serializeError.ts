import { serializeError as serializePortableError } from '@cherrystudio/model-runtime/errors'
import type { SerializedError } from '@shared/types/error'

import { getAttachedErrorAttribution } from './errorAttribution'

/** Serialize any Error to a plain object safe for IPC / JSON. */
export function serializeError(error: unknown): SerializedError {
  return serializePortableError(error, getAttachedErrorAttribution)
}
