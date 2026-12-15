import { ORPCError } from '@orpc/client'
import { type AnyContractRouter, eventIterator, oc } from '@orpc/contract'
import { type AnyRouter, call, implement, isProcedure, os } from '@orpc/server'

import type { EntityType } from '@cherrystudio/protocol/domain/entity'

import {
  defineProvider,
  type Disposable,
  type HookOnErrorMode,
  type ExecutionProfile,
  DisposableStore,
  PluginError,
  PluginErrorCode,
  type PluginRpcCallResponse,
  type ProviderToken,
  toDisposable
} from '../shared'

export { defineProvider, eventIterator, implement, oc, ORPCError, os }
export type { AnyContractRouter, AnyRouter, ProviderToken }

/**
 * Host-verified per-call control metadata. Business targets belong in typed
 * method inputs rather than optional ambient fields on `CallContext`.
 */
export interface CallContext {
  readonly signal: AbortSignal
  readonly pluginId: string
  readonly generation: number
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export type HookMode = 'observe' | 'transform' | 'collect' | 'policy'

export type PolicyHookDecision<TPatch = Record<string, unknown>> =
  | undefined
  | { readonly action: 'allow' }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'modify'; readonly patch: TPatch; readonly reason?: string }

export interface HookToken<TInput, TOutput, TMode extends HookMode = HookMode> {
  readonly id: string
  readonly mode: TMode
  readonly __types?: {
    readonly input: TInput
    readonly output: TOutput
  }
}

export function defineObserverHook<TInput>(id: string): HookToken<TInput, void, 'observe'> {
  return { id, mode: 'observe' }
}

export function defineTransformHook<TInput, TOutput>(id: string): HookToken<TInput, TOutput | void, 'transform'> {
  return { id, mode: 'transform' }
}

export function defineCollectorHook<TInput, TItem>(id: string): HookToken<TInput, TItem | null, 'collect'> {
  return { id, mode: 'collect' }
}

export function definePolicyHook<TInput, TPatch = Record<string, unknown>>(
  id: string
): HookToken<TInput, PolicyHookDecision<TPatch>, 'policy'> {
  return { id, mode: 'policy' }
}

export type HookHandler<TInput, TOutput> = (input: TInput, ctx: CallContext) => Promise<TOutput>

interface RegisteredHookEntry {
  readonly onError: HookOnErrorMode
  readonly pluginId: string
  readonly generation: number
  readonly handler: HookHandler<any, any>
}

/**
 * Host-owned registry for domain-typed Hook Tokens. Execution semantics
 * (`observe`, `transform`, `collect`, `policy`) are encoded on the token itself
 * so domains stay decoupled from core plugin-sdk files.
 */
export class HookRegistry {
  private handleFailure(entry: RegisteredHookEntry, cause: unknown): void {
    if (entry.onError === 'deny')
      throw new PluginError(
        PluginErrorCode.PERMISSION_DENIED,
        `Plugin "${entry.pluginId}" denied the hook after an error`,
        { cause }
      )
  }

  private readonly handlers = new Map<string, RegisteredHookEntry[]>()

  tap<TInput, TOutput, TMode extends HookMode>(
    pluginId: string,
    generation: number,
    token: HookToken<TInput, TOutput, TMode>,
    handler: HookHandler<TInput, TOutput>,
    onError: HookOnErrorMode = token.mode === 'policy' || token.mode === 'transform' ? 'deny' : 'pass'
  ): Disposable {
    const entry: RegisteredHookEntry = { pluginId, generation, handler, onError }
    const list = this.handlers.get(token.id) ?? []
    list.push(entry)
    this.handlers.set(token.id, list)

    return toDisposable(() => {
      const current = this.handlers.get(token.id)
      if (!current) return
      const next = current.filter((item) => item !== entry)
      if (next.length > 0) this.handlers.set(token.id, next)
      else this.handlers.delete(token.id)
    })
  }

  async runObserver<TInput>(
    token: HookToken<TInput, void, 'observe'>,
    input: TInput,
    makeContext: (pluginId: string, generation: number) => CallContext,
    onError?: (pluginId: string, err: unknown) => void
  ): Promise<void> {
    const entries = [...(this.handlers.get(token.id) ?? [])]
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await entry.handler(input, makeContext(entry.pluginId, entry.generation))
        } catch (err) {
          this.handleFailure(entry, err)
          onError?.(entry.pluginId, err)
        }
      })
    )
  }

  async runTransform<TInput, TOutput>(
    token: HookToken<TInput, TOutput | void, 'transform'>,
    input: TInput,
    applyPatch: (current: TInput, patch: TOutput) => TInput,
    makeContext: (pluginId: string, generation: number) => CallContext
  ): Promise<TInput> {
    const entries = [...(this.handlers.get(token.id) ?? [])]
    let current = input
    for (const entry of entries) {
      try {
        const patch = (await entry.handler(current, makeContext(entry.pluginId, entry.generation))) as TOutput | void
        if (patch !== undefined) current = applyPatch(current, patch)
      } catch (error) {
        this.handleFailure(entry, error)
      }
    }
    return current
  }

  async runCollector<TInput, TItem>(
    token: HookToken<TInput, TItem | null, 'collect'>,
    input: TInput,
    makeContext: (pluginId: string, generation: number, signal?: AbortSignal) => CallContext,
    onError?: (pluginId: string, err: unknown) => void,
    options?: { readonly timeoutMs?: number; readonly onTimeout?: (pluginId: string) => void }
  ): Promise<TItem[]> {
    const entries = [...(this.handlers.get(token.id) ?? [])]
    const results: TItem[] = []
    await Promise.all(
      entries.map(async (entry) => {
        const timeoutMs = options?.timeoutMs
        const controller = timeoutMs !== undefined ? new AbortController() : undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        let timedOut = false
        try {
          const invocation = Promise.resolve(
            entry.handler(input, makeContext(entry.pluginId, entry.generation, controller?.signal))
          )
          const item =
            timeoutMs !== undefined && controller
              ? await Promise.race([
                  invocation,
                  new Promise<null>((resolve) => {
                    timer = setTimeout(() => {
                      timedOut = true
                      // Settle the race before aborting so sync abort rejections cannot win.
                      resolve(null)
                      controller.abort()
                    }, timeoutMs)
                  })
                ])
              : await invocation
          if (!timedOut && item !== null && item !== undefined) results.push(item as TItem)
        } catch (err) {
          this.handleFailure(entry, err)
          if (!timedOut) onError?.(entry.pluginId, err)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        if (timedOut) {
          options?.onTimeout?.(entry.pluginId)
          this.handleFailure(entry, new Error('Hook timed out'))
        }
      })
    )
    return results
  }

  async runPolicy<TInput, TPatch>(
    token: HookToken<TInput, PolicyHookDecision<TPatch>, 'policy'>,
    input: TInput,
    makeContext: (pluginId: string, generation: number) => CallContext
  ): Promise<PolicyHookDecision<TPatch>> {
    const entries = [...(this.handlers.get(token.id) ?? [])]
    let lastDecision: PolicyHookDecision<TPatch>
    for (const entry of entries) {
      try {
        const decision = (await entry.handler(
          input,
          makeContext(entry.pluginId, entry.generation)
        )) as PolicyHookDecision<TPatch>
        if (!decision) continue
        if (decision.action === 'deny') return decision
        lastDecision = decision
      } catch {
        if (entry.onError === 'deny')
          return { action: 'deny', reason: `Plugin "${entry.pluginId}" denied the hook after an error` }
      }
    }
    return lastDecision
  }
}

export interface ServerPluginLogger {
  debug(msg: string, meta?: Record<string, unknown>): void
  info(msg: string, meta?: Record<string, unknown>): void
  warn(msg: string, meta?: Record<string, unknown>): void
  error(msg: string, err?: unknown, meta?: Record<string, unknown>): void
}

export interface PluginCacheHandle {
  get<T>(key: string): T | undefined
  set<T>(key: string, value: T, opts?: { ttlMs?: number }): void
  delete(key: string): void
  clear(): void
}

/**
 * Host entity kinds that plugins can attach durable state to.
 * Derived directly from `@cherrystudio/protocol/domain/entity` so SDK and host cannot drift.
 */
export type PluginEntityType = EntityType

export interface PluginStoredRecord<T = unknown> {
  readonly value: T
  readonly revision: number
  readonly updatedAt: number
}

export type PluginStorageBatchOp =
  | { readonly op: 'assertKvRevision'; readonly key: string; readonly expectedRevision: number | null }
  | { readonly op: 'setKv'; readonly key: string; readonly value: unknown }
  | { readonly op: 'deleteKv'; readonly key: string }
  | {
      readonly op: 'assertEntityRevision'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly expectedRevision: number | null
    }
  | {
      readonly op: 'setEntity'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly value: unknown
    }
  | {
      readonly op: 'deleteEntity'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
    }

export interface PluginStorageHandle {
  readonly kv: {
    get<T = unknown>(key: string): Promise<PluginStoredRecord<T> | undefined>
    set<T>(key: string, value: T): Promise<{ readonly revision: number }>
    delete(key: string): Promise<void>
    list(prefix?: string): Promise<readonly { readonly key: string; readonly record: PluginStoredRecord }[]>
  }
  readonly entity: {
    get<T = unknown>(
      entityType: PluginEntityType,
      entityId: string,
      namespace: string,
      key: string
    ): Promise<PluginStoredRecord<T> | undefined>
    set<T>(
      entityType: PluginEntityType,
      entityId: string,
      namespace: string,
      key: string,
      value: T
    ): Promise<{ readonly revision: number }>
    delete(entityType: PluginEntityType, entityId: string, namespace: string, key: string): Promise<void>
    listByEntity(
      entityType: PluginEntityType,
      entityId: string,
      namespace?: string
    ): Promise<readonly { readonly namespace: string; readonly key: string; readonly record: PluginStoredRecord }[]>
    listByEntities(
      entityType: PluginEntityType,
      entityIds: readonly string[],
      namespace: string,
      key?: string
    ): Promise<Readonly<Record<string, readonly { readonly key: string; readonly record: PluginStoredRecord }[]>>>
  }
  batch(ops: readonly PluginStorageBatchOp[]): Promise<void>
}

export interface PluginSecretsHandle {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  has(key: string): Promise<boolean>
  listKeys(): Promise<readonly string[]>
}

export interface PluginEntityWriteIntent {
  readonly target: 'created-session' | 'created-workspace' | 'created-environment'
  readonly namespace: string
  readonly key: string
  readonly value: unknown
}

export interface ServerPluginContext {
  readonly pluginId: string
  readonly version: string
  readonly logger: ServerPluginLogger
  readonly memoryCache: PluginCacheHandle
  readonly persistCache: PluginCacheHandle
  readonly storage: PluginStorageHandle
  readonly secrets: PluginSecretsHandle
  readonly paths: {
    /** Plugin-private disposable cache/scratch directory; purged by Clear Cache and Clear Data. */
    readonly cache: string
    /** Plugin-private durable data directory; purged by Clear Data and Uninstall. */
    readonly data: string
    /** Directory for user-owned files/checkouts managed via explicit domain release flows; never auto-purged. */
    readonly userAssets: string
    /** User-facing application home directory (e.g. ~/.cherrystudio) for shared user-visible directories. */
    readonly home?: string
  }
  readonly system: {
    /** The user's login-shell environment, with Cherry-bundled tool directories appended to `PATH`. */
    shellEnv(signal?: AbortSignal): Promise<Readonly<Record<string, string>>>
    /** Absolute path of an executable on that `PATH` (or a Windows common install location), or `null`. */
    findExecutable(name: string, signal?: AbortSignal): Promise<string | null>
  }
  readonly events: {
    emit<TPayload>(event: string, payload: TPayload, scope?: Readonly<Record<string, string>>): void
  }
  readonly hooks: {
    tap<TInput, TOutput, TMode extends HookMode>(
      token: HookToken<TInput, TOutput, TMode>,
      handler: HookHandler<TInput, TOutput>
    ): Disposable
  }
  registerRpcRouter(router: AnyRouter): Disposable
  registerProvider<TProvider>(token: ProviderToken<TProvider>, provider: TProvider): Disposable
  getProviders<TProvider>(token: ProviderToken<TProvider>): readonly TProvider[]
  onDispose(cleanup: () => void | Promise<void>): Disposable
}

export interface ServerPluginModule {
  readonly execution?: ExecutionProfile
  readonly hooks?: readonly { readonly id: string; readonly onError: HookOnErrorMode }[]
  readonly id: string
  readonly version?: string
  readonly setup?: (
    ctx: ServerPluginContext
  ) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>
}

const approvedModules = new WeakSet<ServerPluginModule>()
export function isDefinedServerPlugin(mod: ServerPluginModule): boolean {
  return approvedModules.has(mod)
}
export function defineServerPlugin(mod: ServerPluginModule): ServerPluginModule {
  const approved = Object.freeze({ ...mod, execution: mod.execution ?? 'trusted-worker' })
  approvedModules.add(approved)
  return approved
}

function resolveRouterProcedure(router: AnyRouter, path: readonly string[]): unknown {
  if (path.length === 0) return undefined
  let current: unknown = router
  for (const segment of path) {
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') return undefined
    if (typeof current !== 'object' || current === null || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return isProcedure(current) ? current : undefined
}

function normalizeServerError(err: unknown, signal: AbortSignal): PluginError {
  if (err instanceof PluginError) return err
  if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
    return new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC call was cancelled', {
      outcome: 'unknown'
    })
  }
  if (err instanceof ORPCError) {
    const code =
      err.code === 'BAD_REQUEST' || err.code === 'INPUT_VALIDATION_FAILED' ? PluginErrorCode.INVALID_ARGUMENT : err.code
    return new PluginError(code, err.message, {
      outcome: 'response-received',
      data: err.data
    })
  }
  if (err instanceof Error) {
    return new PluginError(PluginErrorCode.INTERNAL, err.message, {
      outcome: 'response-received'
    })
  }
  return new PluginError(PluginErrorCode.INTERNAL, String(err), {
    outcome: 'response-received'
  })
}

/**
 * Routes `plugin.rpc.call` invocations to oRPC routers registered by plugins
 * while enforcing per-plugin `generation` fencing and `AbortSignal` propagation.
 */
export class PluginRpcRouterRegistry {
  private readonly routers = new Map<string, { generation: number; router: AnyRouter }>()

  register(pluginId: string, generation: number, router: AnyRouter): Disposable {
    this.routers.set(pluginId, { generation, router })
    return toDisposable(() => {
      const current = this.routers.get(pluginId)
      if (current && current.generation === generation && current.router === router) {
        this.routers.delete(pluginId)
      }
    })
  }

  async invoke(
    pluginId: string,
    path: readonly string[],
    input: unknown,
    context: CallContext
  ): Promise<PluginRpcCallResponse> {
    const entry = this.routers.get(pluginId)
    if (!entry) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.NOT_FOUND, `Plugin "${pluginId}" has no registered RPC router`, {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    if (entry.generation !== context.generation) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" generation mismatch`, {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    const procedure = resolveRouterProcedure(entry.router, path)
    if (!procedure) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.NOT_FOUND, `RPC method "${path.join('.')}" not found on "${pluginId}"`, {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    if (context.signal.aborted) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC call was cancelled before dispatch', {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    try {
      const data = await call(procedure as Parameters<typeof call>[0], input, {
        context,
        signal: context.signal
      })
      return { ok: true, data }
    } catch (err) {
      return {
        ok: false,
        error: normalizeServerError(err, context.signal).toJSON()
      }
    }
  }
}

export { DisposableStore }
