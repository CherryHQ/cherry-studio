import type { MessagePort } from 'node:worker_threads'

import type {
  PluginErrorCode,
  PluginRpcCallResponse,
  RpcOutcome,
  SerializedPluginError
} from '@cherrystudio/plugin-sdk'

export const STDIO_RPC_METHODS = {
  // Main -> Supervisor
  PLUGIN_ACTIVATE: 'plugin.activate',
  PLUGIN_DEACTIVATE: 'plugin.deactivate',
  PLUGIN_RPC_CALL: 'plugin.rpc.call',
  PLUGIN_RPC_STREAM: 'plugin.rpc.stream',
  PLUGIN_HOOK_INVOKE: 'plugin.hook.invoke',

  // Supervisor -> Main
  CAP_PREFIX: 'cap.',
  CAP_CACHE_GET: 'cap.cache.get',
  CAP_CACHE_SET: 'cap.cache.set',
  CAP_CACHE_DELETE: 'cap.cache.delete',
  CAP_CACHE_CLEAR: 'cap.cache.clear',
  CAP_STORAGE_KV_GET: 'cap.storage.kv.get',
  CAP_STORAGE_KV_SET: 'cap.storage.kv.set',
  CAP_STORAGE_KV_DELETE: 'cap.storage.kv.delete',
  CAP_STORAGE_KV_LIST: 'cap.storage.kv.list',
  CAP_STORAGE_ENTITY_GET: 'cap.storage.entity.get',
  CAP_STORAGE_ENTITY_SET: 'cap.storage.entity.set',
  CAP_STORAGE_ENTITY_DELETE: 'cap.storage.entity.delete',
  CAP_STORAGE_ENTITY_LIST_BY_ENTITY: 'cap.storage.entity.listByEntity',
  CAP_STORAGE_ENTITY_LIST_BY_ENTITIES: 'cap.storage.entity.listByEntities',
  CAP_STORAGE_BATCH: 'cap.storage.batch',
  CAP_NETWORK_FETCH: 'cap.network.fetch',
  CAP_NETWORK_STREAM: 'cap.network.stream',
  PLUGIN_LOG: 'plugin.log',
  PLUGIN_EVENT: 'plugin.event',
  PLUGIN_CRASHED: 'plugin.crashed'
} as const

export const WORKER_RPC_METHODS = {
  ACTIVATE: 'worker.activate',
  DISPOSE: 'worker.dispose',
  RPC_CALL: 'worker.rpc.call',
  RPC_STREAM: 'worker.rpc.stream',
  HOOK_INVOKE: 'worker.hook.invoke'
} as const

export interface CallerIdentity {
  readonly pluginId: string
  readonly generation: number
}

export interface WorkerResourceLimits {
  readonly maxOldGenerationSizeMb?: number
  readonly maxYoungGenerationSizeMb?: number
  readonly codeRangeSizeMb?: number
  readonly stackSizeMb?: number
}

export interface WorkerBootstrapData {
  readonly pluginId: string
  readonly generation: number
  readonly version: string
  readonly pluginRoot: string
  readonly entryPath: string
  readonly port: MessagePort
}

export interface PluginActivateParams {
  readonly pluginId: string
  readonly generation: number
  readonly version?: string
  readonly entryPath: string
  readonly pluginRoot?: string
  readonly resourceLimits?: WorkerResourceLimits
}

export interface RegisteredHookTap {
  readonly tapId: string
  readonly tokenId: string
}

export interface PluginActivateResult {
  readonly hookTokenIds: readonly string[]
  readonly hookTaps?: readonly RegisteredHookTap[]
}

export interface CapabilitySuccessEnvelope {
  readonly __capEnvelope: true
  readonly ok: true
  readonly data: unknown
}

export interface CapabilityErrorEnvelope {
  readonly __capEnvelope: true
  readonly ok: false
  readonly error: SerializedPluginError
}

export type CapabilityResponseEnvelope = CapabilitySuccessEnvelope | CapabilityErrorEnvelope

export interface StreamErrorFrame {
  readonly type: 'error'
  readonly error: SerializedPluginError
}

export interface RpcStreamDataFrame {
  readonly __streamFrame: true
  readonly type: 'data'
  readonly data: unknown
}

export interface RpcStreamErrorFrame {
  readonly __streamFrame: true
  readonly type: 'error'
  readonly error: SerializedPluginError
}

export type RpcStreamFrame = RpcStreamDataFrame | RpcStreamErrorFrame

export function isCapabilityEnvelope(value: unknown): value is CapabilityResponseEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return rec.__capEnvelope === true && typeof rec.ok === 'boolean'
}

export function isStreamErrorFrame(value: unknown): value is StreamErrorFrame {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return rec.type === 'error' && typeof rec.error === 'object' && rec.error !== null && !Array.isArray(rec.error)
}

export function isRpcStreamFrame(value: unknown): value is RpcStreamFrame {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (rec.__streamFrame !== true) return false
  if (rec.type === 'data') return 'data' in rec
  if (rec.type === 'error') {
    return typeof rec.error === 'object' && rec.error !== null && !Array.isArray(rec.error)
  }
  return false
}

export type PluginDeactivateReason = 'disable' | 'update' | 'uninstall' | 'reclaim' | 'shutdown'

export interface PluginDeactivateParams {
  readonly pluginId: string
  readonly generation: number
  readonly reason?: PluginDeactivateReason
  readonly graceMs?: number
}

export interface PluginDeactivateResult {
  readonly ok: boolean
}

export interface PluginRpcCallParams {
  readonly pluginId: string
  readonly generation: number
  readonly path: readonly string[]
  readonly input: unknown
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export interface PluginRpcStreamParams {
  readonly pluginId: string
  readonly generation: number
  readonly path: readonly string[]
  readonly input: unknown
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export interface PluginHookInvokeParams {
  readonly pluginId: string
  readonly generation: number
  readonly tokenId: string
  readonly tapId?: string
  readonly input?: unknown
  readonly requestId?: string
}

export type PluginHookInvokeResponse =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: SerializedPluginError }

export interface PluginLogNotification {
  readonly __caller?: CallerIdentity
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly message: string
  readonly error?: { readonly name: string; readonly message: string; readonly stack?: string }
  readonly meta?: Record<string, unknown>
}

export interface PluginEventNotification {
  readonly __caller?: CallerIdentity
  readonly event: string
  readonly payload: unknown
  readonly scope?: Readonly<Record<string, string>>
}

export interface PluginCrashedNotification {
  readonly pluginId: string
  readonly generation: number
  readonly message: string
  readonly exitCode?: number
}

export interface SerializedPortError {
  readonly code: PluginErrorCode | number
  readonly message: string
  readonly outcome?: RpcOutcome
  readonly data?: unknown
}

export type PortFrame =
  | { readonly type: 'req'; readonly id: number; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly type: 'res'; readonly id: number; readonly result: unknown }
  | { readonly type: 'err'; readonly id: number; readonly error: SerializedPortError }
  | { readonly type: 'notify'; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly type: 'cancel'; readonly id: number }
  | {
      readonly type: 'stream.open'
      readonly streamId: string
      readonly method: string
      readonly params: Record<string, unknown>
      readonly credits: number
    }
  | { readonly type: 'stream.chunk'; readonly streamId: string; readonly seq: number; readonly data: unknown }
  | { readonly type: 'stream.credit'; readonly streamId: string; readonly credits: number }
  | { readonly type: 'stream.end'; readonly streamId: string; readonly result?: unknown }
  | { readonly type: 'stream.err'; readonly streamId: string; readonly error: SerializedPortError }
  | { readonly type: 'stream.cancel'; readonly streamId: string }

export type { PluginRpcCallResponse }
