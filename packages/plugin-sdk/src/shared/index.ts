import type { StandardJSONSchemaV1, StandardSchemaV1 } from '@standard-schema/spec'

export type { StandardJSONSchemaV1, StandardSchemaV1 }

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/
export const MAX_PLUGIN_STORAGE_KEY_LENGTH = 512
export const PLUGIN_SETTINGS_KEY_PREFIX = 'settings.'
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
  readonly lastError?: string
}

export interface PluginRpcCallRequest {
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

/**
 * Single zero-dependency source of truth for plugin runtime capability gates.
 *
 * - `none`: non-sensitive runtime telemetry (`plugin.log`, `plugin.event`), allowed whenever active.
 * - `grant`: capability leaf declarable in `plugin.json` and revocable by the host user.
 */
export const PLUGIN_CAPABILITY_METHODS = {
  'plugin.log': { gate: 'none' },
  'plugin.event': { gate: 'none' },
  'cap.cache.get': { gate: 'grant' },
  'cap.cache.set': { gate: 'grant' },
  'cap.cache.delete': { gate: 'grant' },
  'cap.cache.clear': { gate: 'grant' },
  'cap.storage.kv.get': { gate: 'grant' },
  'cap.storage.kv.set': { gate: 'grant' },
  'cap.storage.kv.delete': { gate: 'grant' },
  'cap.storage.kv.list': { gate: 'grant' },
  'cap.storage.entity.get': { gate: 'grant' },
  'cap.storage.entity.set': { gate: 'grant' },
  'cap.storage.entity.delete': { gate: 'grant' },
  'cap.storage.entity.listByEntity': { gate: 'grant' },
  'cap.storage.entity.listByEntities': { gate: 'grant' },
  'cap.storage.batch': { gate: 'grant' },
  'cap.network.fetch': { gate: 'grant' },
  'cap.network.stream': { gate: 'grant' }
} as const satisfies Record<string, { readonly gate: 'none' | 'grant' }>

export type PluginCapabilityMethod = keyof typeof PLUGIN_CAPABILITY_METHODS

export type PluginGrantPermission = {
  [K in PluginCapabilityMethod]: (typeof PLUGIN_CAPABILITY_METHODS)[K]['gate'] extends 'grant' ? K : never
}[PluginCapabilityMethod]

export const PLUGIN_UNGATED_CAPABILITIES = Object.entries(PLUGIN_CAPABILITY_METHODS)
  .filter(([, meta]) => meta.gate === 'none')
  .map(([method]) => method) as readonly PluginCapabilityMethod[]

export const PLUGIN_GRANT_PERMISSIONS = Object.entries(PLUGIN_CAPABILITY_METHODS)
  .filter(([, meta]) => meta.gate === 'grant')
  .map(([method]) => method) as unknown as readonly [PluginGrantPermission, ...PluginGrantPermission[]]

export const PLUGIN_NON_NETWORK_GRANT_PERMISSIONS = PLUGIN_GRANT_PERMISSIONS.filter(
  (perm) => perm !== 'cap.network.fetch' && perm !== 'cap.network.stream'
) as readonly PluginGrantPermission[]

const UNGATED_CAPABILITY_SET = new Set<string>(PLUGIN_UNGATED_CAPABILITIES)
const GRANT_PERMISSION_SET = new Set<string>(PLUGIN_GRANT_PERMISSIONS)

export function isPluginGrantPermission(value: string): value is PluginGrantPermission {
  return GRANT_PERMISSION_SET.has(value)
}

/**
 * Expands manifest permission declarations (`cap.storage.*` shorthand or exact leaf names)
 * into concrete `PluginGrantPermission` leaves. Wildcards never survive past install preview.
 */
export function expandPluginPermissionDeclarations(declared: readonly string[]): {
  readonly permissions: PluginGrantPermission[]
  readonly unknown: string[]
} {
  const expanded = new Set<PluginGrantPermission>()
  const unknown: string[] = []

  for (const rawEntry of declared) {
    const entry = typeof rawEntry === 'string' ? rawEntry.trim() : ''
    if (!entry) continue
    if (isPluginGrantPermission(entry)) {
      expanded.add(entry)
      continue
    }
    if (UNGATED_CAPABILITY_SET.has(entry)) {
      continue
    }
    // Only domain-scoped wildcards (e.g. `cap.storage.*`, not bare `cap.*`) expand to grant leaves.
    if (entry.endsWith('.*') && entry.split('.').length >= 3) {
      const prefix = entry.slice(0, -1)
      let matchedAny = false
      for (const perm of PLUGIN_GRANT_PERMISSIONS) {
        if (perm.startsWith(prefix)) {
          expanded.add(perm)
          matchedAny = true
        }
      }
      if (matchedAny) continue
    }
    if (!unknown.includes(entry)) {
      unknown.push(entry)
    }
  }

  return {
    permissions: [...expanded].sort(),
    unknown
  }
}

export interface PluginGrantsSnapshot {
  readonly schemaVersion: 1
  readonly permissions: readonly PluginGrantPermission[]
  readonly networkHosts: readonly string[]
  readonly grantedVersion: string
}
