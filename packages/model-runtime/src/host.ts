import type { FetchFunction } from '@ai-sdk/provider-utils'

export interface RuntimeLogger {
  debug(message: string, meta?: unknown): void
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

export const noopLogger: RuntimeLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {}
}

/** Injectable platform capabilities supplied by Desktop (Node/Electron) or Mobile (React Native/Expo). */
export interface ModelRuntimeHost {
  readonly fetch?: FetchFunction
  readonly logger?: RuntimeLogger
  readonly randomUUID?: () => string
  readonly now?: () => number
  readonly perfNow?: () => number
  readonly defaultHeaders?: Record<string, string>
}
