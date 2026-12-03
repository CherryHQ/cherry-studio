import { ORPCError } from '@orpc/client'
import { type AnyContractRouter, eventIterator, oc } from '@orpc/contract'
import { type AnyRouter, call, implement, isProcedure, os } from '@orpc/server'

import {
  type Disposable,
  DisposableStore,
  PluginError,
  PluginErrorCode,
  type PluginRpcCallResponse,
  toDisposable
} from '../shared'

export { eventIterator, implement, oc, ORPCError, os }
export type { AnyContractRouter, AnyRouter }

/**
 * Host-verified per-call control metadata. Business targets (such as
 * `sessionId`, `workspacePath`, or `repoKey`) belong in typed method inputs
 * rather than optional ambient fields on `CallContext`.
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
  private readonly handlers = new Map<string, RegisteredHookEntry[]>()

  tap<TInput, TOutput, TMode extends HookMode>(
    pluginId: string,
    generation: number,
    token: HookToken<TInput, TOutput, TMode>,
    handler: HookHandler<TInput, TOutput>
  ): Disposable {
    const entry: RegisteredHookEntry = { pluginId, generation, handler }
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
      const patch = (await entry.handler(current, makeContext(entry.pluginId, entry.generation))) as TOutput | void
      if (patch !== undefined) {
        current = applyPatch(current, patch)
      }
    }
    return current
  }

  async runCollector<TInput, TItem>(
    token: HookToken<TInput, TItem | null, 'collect'>,
    input: TInput,
    makeContext: (pluginId: string, generation: number) => CallContext,
    onError?: (pluginId: string, err: unknown) => void
  ): Promise<TItem[]> {
    const entries = [...(this.handlers.get(token.id) ?? [])]
    const results: TItem[] = []
    await Promise.all(
      entries.map(async (entry) => {
        try {
          const item = (await entry.handler(input, makeContext(entry.pluginId, entry.generation))) as TItem | null
          if (item !== null && item !== undefined) results.push(item)
        } catch (err) {
          onError?.(entry.pluginId, err)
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
      const decision = (await entry.handler(
        input,
        makeContext(entry.pluginId, entry.generation)
      )) as PolicyHookDecision<TPatch>
      if (!decision) continue
      if (decision.action === 'deny') return decision
      lastDecision = decision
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
 * Open map augmented by domain subpaths (`/server/vcs`, `/server/code-hosting`,
 * etc.) so core `/server` stays free of domain-specific provider types.
 */
export interface ServerProviderMap {}

export type ServerProviderKind = keyof ServerProviderMap

export interface ServerPluginContext {
  readonly pluginId: string
  readonly version: string
  readonly logger: ServerPluginLogger
  readonly memoryCache: PluginCacheHandle
  readonly persistCache: PluginCacheHandle
  readonly events: {
    emit<TPayload>(event: string, payload: TPayload, target?: { sessionId?: string }): void
  }
  readonly hooks: {
    tap<TInput, TOutput, TMode extends HookMode>(
      token: HookToken<TInput, TOutput, TMode>,
      handler: HookHandler<TInput, TOutput>
    ): Disposable
  }
  registerRpcRouter(router: AnyRouter): Disposable
  registerProvider<K extends ServerProviderKind>(kind: K, provider: ServerProviderMap[K]): Disposable
  onDispose(cleanup: () => void | Promise<void>): Disposable
}

export interface ServerPluginModule {
  readonly id: string
  readonly version?: string
  setup(ctx: ServerPluginContext): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>
}

export function defineServerPlugin(mod: ServerPluginModule): ServerPluginModule {
  return mod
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
