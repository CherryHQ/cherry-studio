import type { StandardJSONSchemaV1, StandardSchemaV1 } from '@standard-schema/spec'

export type { StandardJSONSchemaV1, StandardSchemaV1 }

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/
export const MAX_PLUGIN_STORAGE_KEY_LENGTH = 512
export const PLUGIN_SETTINGS_KEY_PREFIX = 'settings.'
export const COMMAND_REPLACEMENT_SETTING = 'allowCommandReplacement'
export const MAX_PLUGIN_SETTING_KEY_LENGTH = MAX_PLUGIN_STORAGE_KEY_LENGTH - PLUGIN_SETTINGS_KEY_PREFIX.length
export const RESERVED_PLUGIN_SETTING_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

export function isValidPluginSettingKey(key: string): boolean {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= MAX_PLUGIN_SETTING_KEY_LENGTH &&
    !RESERVED_PLUGIN_SETTING_KEYS.has(key)
  )
}

/** Validates that a plugin setting key fits prefixed storage bounds and is not a reserved property name. */
export function assertValidPluginSettingKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin setting key must be a non-empty string', {
      outcome: 'not-dispatched'
    })
  }
  if (key.length > MAX_PLUGIN_SETTING_KEY_LENGTH) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Plugin setting key exceeds max length of ${MAX_PLUGIN_SETTING_KEY_LENGTH} characters`,
      { outcome: 'not-dispatched' }
    )
  }
  if (RESERVED_PLUGIN_SETTING_KEYS.has(key)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Plugin setting key "${key}" is reserved`, {
      outcome: 'not-dispatched'
    })
  }
}

/** Validates that `pluginId` uses safe lowercase dotted/hyphenated segments without path traversal. */
export function assertValidPluginId(pluginId: string): void {
  if (!PLUGIN_ID_PATTERN.test(pluginId) || pluginId.includes('..')) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Invalid plugin ID "${pluginId}". Expected lowercase alphanumeric segments separated by ".", "-", or "_".`
    )
  }
}

/**
 * Known framework error codes for plugin calls. The type stays open with
 * `| (string & {})` so plugins can surface domain error codes across process
 * boundaries, matching Cherry Studio's `IpcErrorCode` convention.
 */
export const PluginErrorCode = {
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  RATE_LIMITED: 'RATE_LIMITED',
  UNAVAILABLE: 'UNAVAILABLE',
  CANCELLED: 'CANCELLED',
  TIMEOUT: 'TIMEOUT',
  INTERNAL: 'INTERNAL'
} as const

export type PluginErrorCode = (typeof PluginErrorCode)[keyof typeof PluginErrorCode] | (string & {})

export type RpcOutcome = 'not-dispatched' | 'unknown' | 'response-received'

export interface SerializedPluginError {
  readonly code: PluginErrorCode
  readonly message: string
  readonly outcome?: RpcOutcome
  readonly data?: unknown
}

export class PluginError extends Error {
  readonly code: PluginErrorCode
  readonly outcome?: RpcOutcome
  readonly data?: unknown

  constructor(
    code: PluginErrorCode,
    message: string = code,
    options?: { outcome?: RpcOutcome; data?: unknown; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'PluginError'
    this.code = code
    if (options?.outcome !== undefined) this.outcome = options.outcome
    if (options?.data !== undefined) this.data = options.data
  }

  toJSON(): SerializedPluginError {
    return {
      code: this.code,
      message: this.message,
      ...(this.outcome !== undefined ? { outcome: this.outcome } : {}),
      ...(this.data !== undefined ? { data: this.data } : {})
    }
  }

  static fromJSON(json: SerializedPluginError): PluginError {
    return new PluginError(json.code, json.message, {
      outcome: json.outcome,
      data: json.data
    })
  }
}

export interface Disposable {
  dispose(): void
}

export function toDisposable(cleanup: () => void): Disposable {
  let disposed = false
  return {
    dispose() {
      if (disposed) return
      disposed = true
      cleanup()
    }
  }
}

/**
 * LIFO disposal container owned by a plugin instance or host scope.
 * Disposing the store runs cleanups in reverse registration order and tolerates
 * throwing cleanups so every resource still releases.
 */
export class DisposableStore implements Disposable {
  private readonly items: Disposable[] = []
  private disposed = false

  get isDisposed(): boolean {
    return this.disposed
  }

  add<T extends Disposable>(item: T): T {
    if (this.disposed) {
      item.dispose()
      return item
    }
    this.items.push(item)
    return item
  }

  addCleanup(cleanup: () => void): Disposable {
    return this.add(toDisposable(cleanup))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const errors: unknown[] = []
    for (let i = this.items.length - 1; i >= 0; i--) {
      try {
        this.items[i].dispose()
      } catch (err) {
        errors.push(err)
      }
    }
    this.items.length = 0
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Multiple errors occurred while disposing resources')
  }
}

export interface AbortSignalLike {
  readonly aborted: boolean
  readonly reason?: unknown
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

export interface CallOptions {
  readonly signal?: AbortSignalLike
  readonly timeoutMs?: number
}

/**
 * Runtime-neutral typed Provider Token so domain plugins can export pure
 * `./contract` subpaths without pulling Node, React, or oRPC runtimes.
 */
export interface ProviderToken<TProvider> {
  readonly id: string
  readonly __provider?: TProvider
}

export function defineProvider<TProvider>(id: string): ProviderToken<TProvider> {
  return { id }
}

const REGISTERED_EVENTS = new WeakSet<object>()

export type PluginEventVisibility = 'private' | 'public'

export interface PluginEventToken<TPayload = unknown> {
  readonly pluginId: string
  readonly event: string
  readonly visibility: PluginEventVisibility
  readonly __payload?: TPayload
}

/** Creates an unforgeable event token scoped to `pluginId` for emission and subscription checks. */
export function defineEvent<TPayload = unknown>(
  pluginId: string,
  event: string,
  options?: { readonly visibility?: PluginEventVisibility }
): PluginEventToken<TPayload> {
  assertValidPluginId(pluginId)
  if (typeof event !== 'string' || event.trim().length === 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin event name must be a non-empty string', {
      outcome: 'not-dispatched'
    })
  }
  const visibility: PluginEventVisibility = options?.visibility === 'public' ? 'public' : 'private'
  const token: PluginEventToken<TPayload> = Object.freeze({ pluginId, event, visibility })
  REGISTERED_EVENTS.add(token)
  return token
}

export function isDefinedPluginEvent(value: unknown): value is PluginEventToken<unknown> {
  return typeof value === 'object' && value !== null && REGISTERED_EVENTS.has(value)
}

export type PluginInstallState =
  | 'installed-enabled'
  | 'installed-disabled'
  | 'updating'
  | 'uninstalling'
  | 'uninstalled'

export type PluginRuntimeState = 'dormant' | 'activating' | 'active' | 'draining' | 'faulted' | 'disposed'

export interface PluginDescriptorSummary {
  readonly id: string
  readonly version: string
  readonly builtin: boolean
  readonly installState: PluginInstallState
  readonly runtimeState: PluginRuntimeState
  readonly generation: number
  /** Main-process catalog order, independent of the lifetime of any one activation. */
  readonly revision?: number
  readonly lastError?: string
}

export interface PluginRpcCallRequest {
  readonly generation?: number
  readonly pluginId: string
  readonly path: readonly string[]
  readonly input: unknown
  readonly callId?: string
}

export type PluginRpcCallResponse =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: SerializedPluginError }

export interface PluginEventEnvelope {
  readonly pluginId: string
  readonly event: string
  readonly payload: unknown
  readonly scope?: Readonly<Record<string, string>>
}

export type ExecutionProfile = 'data' | 'declarative' | 'sandboxed-ui' | 'trusted-worker'
export type HookOnErrorMode = 'pass' | 'deny'
