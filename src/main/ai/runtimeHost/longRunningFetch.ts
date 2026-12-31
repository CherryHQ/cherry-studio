import type { FetchFunction } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

const LONG_RUNNING_DISPATCHER_TIMEOUT_MS = 15 * 60 * 1000
const longRunningDispatcher = new Agent({
  headersTimeout: LONG_RUNNING_DISPATCHER_TIMEOUT_MS,
  bodyTimeout: LONG_RUNNING_DISPATCHER_TIMEOUT_MS
})

/**
 * Shared Desktop long-timeout fetch backed by `undici`'s 15-minute Agent.
 * Used when `RequestMeta.longRunning === true` (image/video generation, cold local model loads).
 */
export const desktopLongRunningFetch: FetchFunction = (input, init) =>
  globalThis.fetch(input, { ...init, dispatcher: longRunningDispatcher } as RequestInit)
