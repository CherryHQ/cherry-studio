import type { StandardJSONSchemaV1, StandardSchemaV1 } from '@standard-schema/spec'

import type { PluginEventMeta, PluginEventSource } from '@cherrystudio/protocol/domain/plugin-event'

export type {
  McpServer,
  McpServerType,
  McpServerInstallSource,
  McpServerOrigin,
  McpSessionOwner,
  McpServerInstructions,
  McpServerLogEntry,
  McpProgressEvent,
  McpTool,
  McpPrompt,
  McpPromptArguments,
  McpResource,
  McpResourceTemplate,
  McpSkill,
  McpSkillEntry,
  McpEventDescriptor,
  McpEventDeliveryMode,
  McpEventSubscriptionScope,
  McpEventSubscriptionLifecycle,
  McpEventPermissionProfile,
  McpEventSubscriptionStatus,
  McpEventSubscriptionReasonCode,
  McpEventCatalogItem,
  McpEventSubscriptionSummary,
  McpTaskStatus,
  McpTaskSummary,
  McpTaskDetail
} from '@cherrystudio/protocol/domain/mcp'

export type { PluginEventMeta, PluginEventSource, StandardJSONSchemaV1, StandardSchemaV1 }

export interface SettingsFieldSchema {
  readonly key: string
  readonly type: 'boolean' | 'string' | 'number' | 'select'
  readonly labelKey: string
  readonly descriptionKey?: string
  readonly placeholderKey?: string
  readonly sectionKey?: string
  readonly inputKind?: 'text' | 'code' | 'path' | 'directory'
  readonly defaultValue: unknown
  readonly options?: readonly { readonly value: string; readonly labelKey: string }[]
}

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
const EVENT_SCHEMAS = new WeakMap<object, StandardSchemaV1<unknown, unknown>>()

let eventIdSeq = 0

export type PluginEventVisibility = 'private' | 'public'

export interface PluginEventEmitOptions extends PluginEventMeta {
  readonly scope?: Readonly<Record<string, string>>
}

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
  options?: { readonly visibility?: PluginEventVisibility; readonly schema?: StandardSchemaV1<TPayload, TPayload> }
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
  if (options?.schema) EVENT_SCHEMAS.set(token, options.schema)
  return token
}

const MAX_CLONEABLE_DEPTH = 32

function isInstanceOfGlobal(value: object, globalName: string): boolean {
  const ctor = (globalThis as Record<string, unknown>)[globalName]
  return typeof ctor === 'function' && value instanceof (ctor as new (...args: unknown[]) => object)
}

function isCloneableLeafObject(value: object): boolean {
  if (value instanceof Date || value instanceof RegExp) return true
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true
  return false
}

function isUncloneableObject(value: object): boolean {
  // Match Electron 45 V8 ValueSerializer + contextBridge lossless subset:
  // Electron IPC rejects Blob/File/URL host wrappers and contextBridge strips Error.cause.
  if (value instanceof Promise || value instanceof WeakMap || value instanceof WeakSet || value instanceof Error) {
    return true
  }
  if (
    isInstanceOfGlobal(value, 'Blob') ||
    isInstanceOfGlobal(value, 'File') ||
    isInstanceOfGlobal(value, 'URL') ||
    isInstanceOfGlobal(value, 'WeakRef') ||
    isInstanceOfGlobal(value, 'FinalizationRegistry') ||
    isInstanceOfGlobal(value, 'Node')
  ) {
    return true
  }
  return false
}

function visitCloneableValue(
  value: unknown,
  visiting: WeakSet<object>,
  visited: WeakSet<object>,
  depth: number,
  maxDepth: number,
  label: string
): void {
  if (value === null || value === undefined) return
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint') return
  if (type === 'function' || type === 'symbol') {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${label} contains non-serializable ${type}`, {
      outcome: 'not-dispatched'
    })
  }
  if (depth > maxDepth) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${label} exceeds max nesting depth (${maxDepth})`, {
      outcome: 'not-dispatched'
    })
  }
  if (type !== 'object') return
  const obj = value
  if (isUncloneableObject(obj)) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `${label} contains non-cloneable ${obj.constructor?.name ?? 'object'}`,
      { outcome: 'not-dispatched' }
    )
  }
  if (isCloneableLeafObject(obj)) return
  if (visiting.has(obj)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${label} contains a circular reference`, {
      outcome: 'not-dispatched'
    })
  }
  // Memoize completed nodes so shared DAG subgraphs verify in O(N) instead of O(2^depth).
  if (visited.has(obj)) return

  visiting.add(obj)
  if (Array.isArray(obj)) {
    for (const item of obj) {
      visitCloneableValue(item, visiting, visited, depth + 1, maxDepth, label)
    }
  } else if (obj instanceof Map) {
    for (const [entryKey, entryVal] of obj.entries()) {
      visitCloneableValue(entryKey, visiting, visited, depth + 1, maxDepth, label)
      visitCloneableValue(entryVal, visiting, visited, depth + 1, maxDepth, label)
    }
  } else if (obj instanceof Set) {
    for (const item of obj.values()) {
      visitCloneableValue(item, visiting, visited, depth + 1, maxDepth, label)
    }
  } else {
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${label} contains non-serializable symbol keys`, {
        outcome: 'not-dispatched'
      })
    }
    for (const item of Object.values(obj as Record<string, unknown>)) {
      visitCloneableValue(item, visiting, visited, depth + 1, maxDepth, label)
    }
  }
  visiting.delete(obj)
  visited.add(obj)
}

/**
 * Validates that a value can cross Electron structured-clone IPC boundaries in O(N) time,
 * rejecting functions, symbols, Promises, WeakMap/WeakSet, Proxies, uncloneable Error causes,
 * DOM nodes, cycles, and deep graphs while preserving structured-clone types such as BigInt.
 */
export function assertPluginValueCloneable(
  value: unknown,
  label = 'Plugin value',
  maxDepth = MAX_CLONEABLE_DEPTH
): void {
  visitCloneableValue(value, new WeakSet(), new WeakSet(), 0, maxDepth, label)
  if (value !== null && typeof value === 'object') {
    // oxlint-disable-next-line no-restricted-properties -- transport cloneability probe (rejects Proxy/host objects before IPC)
    const clone = (globalThis as { readonly structuredClone?: (input: unknown) => unknown }).structuredClone
    if (typeof clone === 'function') {
      try {
        clone(value)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `${label} is not structured-cloneable: ${detail}`, {
          outcome: 'not-dispatched'
        })
      }
    }
  }
}

export function isDefinedPluginEvent(value: unknown): value is PluginEventToken<unknown> {
  return typeof value === 'object' && value !== null && REGISTERED_EVENTS.has(value)
}

export function hasPluginEventSchema(token: PluginEventToken<unknown>): boolean {
  return EVENT_SCHEMAS.has(token)
}

/** Idempotent synchronous wire-contract schema definition for a typed plugin event. */
export interface PluginEventDefinition<TPayload = unknown> {
  readonly visibility?: PluginEventVisibility
  readonly schema: StandardSchemaV1<TPayload, TPayload>
}

export type PluginEventDefinitions = Record<string, PluginEventDefinition<any>>

export type PluginEventPayload<D> = D extends PluginEventDefinition<infer TPayload> ? TPayload : never

export interface PluginEventEmitter {
  emit<TPayload>(
    event: PluginEventToken<TPayload>,
    payload: NoInfer<TPayload>,
    scope?: Readonly<Record<string, string>>,
    options?: PluginEventEmitOptions
  ): void
  emit<TPayload = unknown>(
    event: string,
    payload: TPayload,
    scope?: Readonly<Record<string, string>>,
    options?: PluginEventEmitOptions
  ): void
}

export interface PluginEvents<TDefs extends PluginEventDefinitions> {
  readonly pluginId: string
  readonly tokens: { readonly [K in keyof TDefs & string]: PluginEventToken<PluginEventPayload<TDefs[K]>> }
  token<K extends keyof TDefs & string>(name: K): PluginEventToken<PluginEventPayload<TDefs[K]>>
  parse<K extends keyof TDefs & string>(name: K, payload: unknown): PluginEventPayload<TDefs[K]>
  /** Typed emission wrapper; delegates single-pass validation to the host emitter. */
  emit<K extends keyof TDefs & string>(
    emitter: PluginEventEmitter,
    name: K,
    payload: NoInfer<PluginEventPayload<TDefs[K]>>,
    options?: PluginEventEmitOptions
  ): void
}

/**
 * Validates an event payload against the token's registered idempotent wire schema (sync only)
 * and verifies that the post-schema output is IPC structured-cloneable in O(N) time.
 */
export function validatePluginEventPayload<TPayload>(token: PluginEventToken<TPayload>, payload: unknown): TPayload {
  const schema = EVENT_SCHEMAS.get(token)
  let output: unknown = payload
  if (schema) {
    const result = schema['~standard'].validate(payload)
    if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
      // Attach a noop rejection handler so rejecting async schemas never leak unhandled rejections.
      void Promise.resolve(result).catch(() => {})
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Async plugin event schemas are not supported', {
        outcome: 'not-dispatched'
      })
    }
    const resolved = result as { readonly value?: unknown; readonly issues?: readonly { readonly message?: string }[] }
    if (resolved.issues && resolved.issues.length > 0) {
      const message = resolved.issues
        .map((issue) => issue.message)
        .filter(Boolean)
        .join('; ')
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        `Invalid plugin event payload: ${message || 'schema validation failed'}`,
        { outcome: 'not-dispatched' }
      )
    }
    if (!('value' in resolved)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Plugin event schema returned no value', {
        outcome: 'not-dispatched'
      })
    }
    output = resolved.value
  }
  assertPluginValueCloneable(output, 'Plugin event payload')
  return output as TPayload
}

export function createPluginEventMeta(options?: PluginEventEmitOptions): PluginEventMeta {
  return {
    eventId: options?.eventId ?? `evt-${++eventIdSeq}-${Date.now()}`,
    occurredAt: options?.occurredAt ?? Date.now(),
    source: options?.source ?? 'mutation',
    ...(options?.version !== undefined ? { version: options.version } : {})
  }
}

/** Defines a typed, schema-validated plugin event map with unforgeable frozen tokens. */
export function defineEvents<const TDefs extends PluginEventDefinitions>(
  pluginId: string,
  definitions: TDefs
): PluginEvents<TDefs> {
  assertValidPluginId(pluginId)
  const tokens = {} as Record<string, PluginEventToken>
  for (const [name, definition] of Object.entries(definitions)) {
    tokens[name] = defineEvent(pluginId, name, {
      visibility: definition.visibility,
      schema: definition.schema
    })
  }
  const frozenTokens = Object.freeze(tokens) as PluginEvents<TDefs>['tokens']
  const getToken = <K extends keyof TDefs & string>(name: K): PluginEventToken<PluginEventPayload<TDefs[K]>> => {
    if (!Object.hasOwn(frozenTokens, name)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Unknown plugin event "${name}"`, {
        outcome: 'not-dispatched'
      })
    }
    return frozenTokens[name]
  }
  return Object.freeze({
    pluginId,
    tokens: frozenTokens,
    token: getToken,
    parse<K extends keyof TDefs & string>(name: K, payload: unknown): PluginEventPayload<TDefs[K]> {
      return validatePluginEventPayload(getToken(name), payload)
    },
    emit<K extends keyof TDefs & string>(
      emitter: PluginEventEmitter,
      name: K,
      payload: NoInfer<PluginEventPayload<TDefs[K]>>,
      options?: PluginEventEmitOptions
    ): void {
      const token = getToken(name)
      emitter.emit(token, payload, options?.scope, options)
    }
  })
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
  /** Authoritative Main-process cache epoch mirrored by renderers to fence shared-cache commits. */
  readonly cacheEpoch?: number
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

export type { VersionControlContract } from './versionControl'
export type {
  VersionControlOperations,
  BranchPage,
  VcsRef,
  VcsScope,
  VcsBaseSelection,
  VcsActionStatus,
  VcsActionResult
} from '@cherrystudio/protocol/domain/version-control'
