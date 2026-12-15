import type { Disposable, PluginCapabilityMethod, PluginRpcCallResponse, ProviderToken } from '@cherrystudio/plugin-sdk'
import type {
  CallContext,
  HookRegistry,
  PluginCacheHandle,
  PluginRpcRouterRegistry,
  PluginSecretsHandle,
  PluginStorageHandle,
  ServerPluginContext,
  ServerPluginModule
} from '@cherrystudio/plugin-sdk/server'
import type { SandboxLimits } from '@cherrystudio/sandbox/types'

import type { RegisteredHookTap, WorkerResourceLimits } from '../sandboxEntries/protocol'
import type { NetworkDestinationGrant } from './pure/networkPolicy'

export type CapabilityGrant = PluginCapabilityMethod | `cap.${string}`

declare const VERIFIED_CALLER_BRAND: unique symbol

export interface VerifiedCaller {
  readonly [VERIFIED_CALLER_BRAND]: true
  readonly pluginId: string
  readonly generation: number
  readonly instanceId: string
  readonly ownerId: string
}

/** Mints an opaque verified caller identity exclusively inside host trust boundaries. */
export function mintVerifiedCaller(identity: {
  readonly pluginId: string
  readonly generation: number
  readonly instanceId: string
  readonly ownerId: string
}): VerifiedCaller {
  return identity as VerifiedCaller
}

export interface PluginPolicySnapshot {
  readonly capabilityGrants: ReadonlySet<CapabilityGrant> | readonly CapabilityGrant[]
  readonly networkGrants: readonly NetworkDestinationGrant[]
  readonly allowedEntityScopes?: Readonly<Record<string, readonly string[]>>
  readonly maxConcurrentCapabilities?: number
  readonly maxAuditEntries?: number
}

export type PluginDeactivateReason = 'disable' | 'update' | 'uninstall' | 'reclaim' | 'shutdown'

export interface ActivatedPluginHandle {
  readonly pluginId: string
  readonly generation: number
  readonly hookTokenIds: readonly string[]
  readonly hookTaps?: readonly RegisteredHookTap[]

  invokeRpc(path: readonly string[], input: unknown, ctx: CallContext): Promise<PluginRpcCallResponse>
  invokeRpcStream(path: readonly string[], input: unknown, ctx: CallContext): AsyncIterable<unknown>
  invokeHook(tokenId: string, input: unknown, ctx: CallContext, tapId?: string): Promise<unknown>
  retireHooks?(): void
  deactivate(opts: { readonly reason: PluginDeactivateReason; readonly graceMs: number }): Promise<void>
}

export type PluginActivationTarget =
  | {
      readonly mode: 'in-process'
      readonly pluginId: string
      readonly version: string
      readonly module: ServerPluginModule
    }
  | {
      readonly mode: 'sandbox-bucket-1'
      readonly pluginId: string
      readonly version: string
      readonly entryPath: string
      readonly pluginRoot?: string
      readonly revisionId?: string
      readonly resourceLimits?: WorkerResourceLimits
      readonly policy?: PluginPolicySnapshot
    }
  | {
      readonly mode: 'sandbox-dedicated'
      readonly pluginId: string
      readonly version: string
      readonly entryPath?: string
      readonly pluginRoot: string
      readonly revisionId?: string
      readonly executable?: string
      readonly args?: readonly string[]
      readonly cwd?: string
      readonly env?: Readonly<Record<string, string>>
      readonly read?: readonly string[]
      readonly write?: readonly string[]
      readonly denyRead?: readonly string[]
      readonly denyWrite?: readonly string[]
      readonly network?:
        | { readonly mode: 'deny' }
        | { readonly mode: 'proxy'; readonly targets: readonly { readonly host: string; readonly port: number }[] }
      readonly limits?: Partial<SandboxLimits>
      readonly resourceLimits?: WorkerResourceLimits
      readonly policy?: PluginPolicySnapshot
      readonly channel?: 'stdio' | 'none'
    }

export interface HostActivationContext {
  readonly pluginId: string
  readonly generation: number
  readonly version: string
  readonly hooks: HookRegistry
  readonly rpcRouters: PluginRpcRouterRegistry
  readonly activationAbortSignal?: AbortSignal
  isStale(): boolean
  createMemoryCacheHandle(pluginId: string, isStale: () => boolean): PluginCacheHandle
  createPersistCacheHandle(pluginId: string, isStale: () => boolean): PluginCacheHandle
  createStorageHandle(pluginId: string, isStale: () => boolean): PluginStorageHandle
  createSecretsHandle(pluginId: string, isStale: () => boolean): PluginSecretsHandle
  getPluginPaths(pluginId: string): ServerPluginContext['paths']
  emitEvent(pluginId: string, event: string, payload: unknown, scope?: Readonly<Record<string, string>>): void
  registerProvider<TProvider>(pluginId: string, token: ProviderToken<TProvider>, provider: TProvider): Disposable
  getProviders<TProvider>(token: ProviderToken<TProvider>): readonly TProvider[]
}

export interface PluginExecutionRuntime {
  activate(target: PluginActivationTarget, hostCtx: HostActivationContext): Promise<ActivatedPluginHandle>
  dispose(): Promise<void>
}
