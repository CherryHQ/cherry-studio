import type { McpServerFactory } from '@modelcontextprotocol/server'
import { ORPCError } from '@orpc/client'
import {
  type AnyContractProcedure,
  type AnyContractRouter,
  type InferSchemaOutput,
  eventIterator,
  isContractProcedure,
  oc,
  type as rpcType
} from '@orpc/contract'
import { type AnyRouter, call, implement, isProcedure, os } from '@orpc/server'
import type { QueryClient } from '@tanstack/query-core'

import type { EntityType } from '@cherrystudio/protocol/domain/entity'

import type { ServerPluginApi } from '../api'
import {
  defineEvent,
  defineEvents,
  defineProvider,
  type Disposable,
  type HookOnErrorMode,
  type ExecutionProfile,
  DisposableStore,
  PluginError,
  PluginErrorCode,
  type PluginEventEmitOptions,
  type PluginEventMeta,
  type PluginEventSource,
  type PluginEventToken,
  type PluginRpcCallResponse,
  type ProviderToken
} from '../shared'
import type { PluginCache } from './cache'
import type { SurfaceProvider } from './surfaces'

export { call, defineEvent, defineEvents, defineProvider, eventIterator, implement, oc, rpcType, ORPCError, os }
export type {
  AnyContractRouter,
  AnyRouter,
  PluginEventEmitOptions,
  PluginEventMeta,
  PluginEventSource,
  PluginEventToken,
  ProviderToken
}
export { CancelledError, type QueryClient, QueryObserver } from '@tanstack/query-core'
export type { PluginCache, PluginCacheNamespace, PluginCacheNamespaceOptions } from './cache'
export type {
  SurfaceAction,
  SurfaceBinding,
  SurfaceChannel,
  SurfaceCommand,
  SurfaceCommandResult,
  SurfaceContributionKind,
  SurfaceContributionSnapshotData,
  SurfaceHostAction,
  SurfaceIcon,
  SurfacePlacement,
  SurfacePlacementContribution,
  SurfaceSlot,
  SurfaceSlotReader,
  SurfaceValues,
  SurfaceDeclaration,
  SurfaceEventTarget,
  PageWindowAction,
  SurfacePageAction,
  SurfacePageRequest,
  SurfacePageTab,
  SurfaceProvider,
  SurfaceReader,
  SurfaceRowData,
  SurfaceRowMenu,
  SurfaceRowMenuItem,
  SurfaceRowTrailingItem,
  SurfaceRowTrailingTone,
  SurfaceScope,
  SurfaceSnapshot,
  SurfaceWorkspaceChoice,
  SurfaceWorkspaceSource,
  WorkspaceProgress
} from './surfaces'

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

export interface ServerPluginLogger {
  debug(msg: string, meta?: Record<string, unknown>): void
  info(msg: string, meta?: Record<string, unknown>): void
  warn(msg: string, meta?: Record<string, unknown>): void
  error(msg: string, err?: unknown, meta?: Record<string, unknown>): void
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

export interface PluginGeneratedImage {
  readonly mimeType: string
  readonly base64: string
}

export interface ServerPluginContext {
  readonly api: ServerPluginApi
  readonly pluginId: string
  readonly version: string
  readonly logger: ServerPluginLogger
  /** Share current reads from local or remote sources within this activation. Observe live views and invalidate after writes. */
  readonly query: QueryClient
  readonly model: {
    /** Requires model.generate. Quick uses default chat when the user has not set a quick model. */
    generateText(input: {
      model: 'default' | 'quick'
      prompt: string
      system?: string
      signal?: AbortSignal
    }): Promise<string>
    /** Requires model.image.generate. The host returns generated image bytes without file paths or credentials. */
    generateImage(input: { prompt: string; signal?: AbortSignal }): Promise<readonly PluginGeneratedImage[]>
  }
  /** Explicit disposable values such as turn snapshots. Use query for loads, storage for durable state and secrets for credentials. */
  readonly cache: PluginCache
  readonly storage: PluginStorageHandle
  readonly secrets: PluginSecretsHandle
  readonly paths: {
    /** Plugin-private disposable cache/scratch directory; purged by Clear Cache and Clear Data. */
    readonly cache: string
    /** Plugin-private durable data directory; purged by Clear Data and Uninstall. */
    readonly data: string
    /** Directory for user-owned files/checkouts managed via explicit domain release flows; never auto-purged. */
    readonly userAssets: string
    /** Shared checkout root when the host has assigned this provider responsibility for repository clones. */
    readonly repositories?: string
    /** Earlier worktree root for managing existing environments only. */
    readonly legacyWorktrees?: string
  }
  readonly system: {
    /** The user's login-shell environment, with Cherry-bundled tool directories appended to `PATH`. */
    shellEnv(signal?: AbortSignal): Promise<Readonly<Record<string, string>>>
    /** Absolute path of an executable on that `PATH` (or a Windows common install location), or `null`. */
    findExecutable(name: string, signal?: AbortSignal): Promise<string | null>
  }
  readonly events: {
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
  readonly hooks: {
    tap<TInput, TOutput, TMode extends HookMode>(
      token: HookToken<TInput, TOutput, TMode>,
      handler: HookHandler<TInput, TOutput>,
      options?: { readonly onError?: HookOnErrorMode }
    ): Disposable
  }
  /** Register during official package setup. The key preserves mounts across releases. */
  registerMcpServer(key: string, factory: McpServerFactory): Disposable
  registerSurfaces(provider: SurfaceProvider): void
  registerRpcRouter(router: AnyRouter): Disposable
  registerProvider<TProvider>(token: ProviderToken<TProvider>, provider: TProvider): Disposable
  getProviders<TProvider>(token: ProviderToken<TProvider>): readonly TProvider[]
  onDispose(cleanup: () => void | Promise<void>): Disposable
}

export interface ServerPluginModule {
  readonly execution?: ExecutionProfile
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

function resolveMember(router: unknown, path: readonly string[]) {
  if (path.length === 0) return undefined
  let current: unknown = router
  for (const segment of path) {
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') return undefined
    if (typeof current !== 'object' || current === null || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

export function resolveRouterProcedure(router: unknown, path: readonly string[]) {
  const current = resolveMember(router, path)
  return isProcedure(current) ? current : undefined
}

/** A method and its validated input stay correlated when narrowing by method. */
export type PageCall<C extends AnyContractRouter, Prefix extends string = ''> = {
  [K in keyof C & string]: C[K] extends AnyContractProcedure
    ? { method: `${Prefix}${K}`; input: InferSchemaOutput<C[K]['~orpc']['inputSchema']> }
    : C[K] extends AnyContractRouter
      ? PageCall<C[K], `${Prefix}${K}.`>
      : never
}[keyof C & string]

/** Validate before preparing a preview. A page is allowed to ask only for procedures in its own contract. */
export async function parsePageCall<C extends AnyContractRouter>(contract: C, request: unknown): Promise<PageCall<C>> {
  if (
    !request ||
    typeof request !== 'object' ||
    !('method' in request) ||
    typeof request.method !== 'string' ||
    !('input' in request) ||
    Object.keys(request).length !== 2
  )
    throw new Error('Invalid page request')
  const procedure = resolveMember(contract, request.method.split('.'))
  if (!isContractProcedure(procedure) || !procedure['~orpc'].inputSchema) throw new Error('Unknown page method')
  const result = await procedure['~orpc'].inputSchema['~standard'].validate(request.input)
  if (result.issues) throw new Error('Invalid page input')
  return { method: request.method, input: result.value } as PageCall<C>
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

export async function invokePluginRpc(
  router: AnyRouter,
  path: readonly string[],
  input: unknown,
  context: CallContext
): Promise<PluginRpcCallResponse> {
  const procedure = resolveRouterProcedure(router, path)
  if (!procedure) {
    return {
      ok: false,
      error: new PluginError(
        PluginErrorCode.NOT_FOUND,
        `RPC method "${path.join('.')}" not found on "${context.pluginId}"`,
        {
          outcome: 'not-dispatched'
        }
      ).toJSON()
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
    const data = await call(procedure, input, {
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

export { DisposableStore }
