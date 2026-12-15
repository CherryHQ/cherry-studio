import { DisposableStore, PluginError, PluginErrorCode, type PluginRpcCallResponse } from '@cherrystudio/plugin-sdk'
import type { CallContext, HookToken } from '@cherrystudio/plugin-sdk/server'

import type { PluginHostService } from './PluginHostService'
import { toSanitizedPluginError } from './pure/errorMapping'
import type {
  ActivatedPluginHandle,
  HostActivationContext,
  PluginActivationTarget,
  PluginDeactivateReason,
  PluginExecutionRuntime
} from './types'

function isPluginRpcCallResponse(value: unknown): value is PluginRpcCallResponse {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  if (rec.ok === true) return true
  if (rec.ok === false && typeof rec.error === 'object' && rec.error !== null) return true
  return false
}

function validateRemoteHookResult(tokenId: string, value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (tokenId === 'agent.context.provide') {
    if (
      typeof value !== 'object' ||
      Array.isArray(value) ||
      typeof (value as { id?: unknown }).id !== 'string' ||
      (value as { id: string }).id.trim().length === 0 ||
      typeof (value as { content?: unknown }).content !== 'string'
    ) {
      throw new PluginError(PluginErrorCode.INTERNAL, 'Malformed remote hook result for "agent.context.provide"', {
        outcome: 'response-received'
      })
    }
  }
  return value
}

/**
 * Bucket 1 / Bucket 2..k runtime backed by `PluginHostService`.
 * Bridges Main's `HookRegistry`, `invokeRpc`, `invokeRpcStream`, and `deactivate`
 * over `@cherrystudio/sandbox` stdio JSON-RPC while preserving `PluginError` + `RpcOutcome`.
 */
export class SandboxedPluginRuntime implements PluginExecutionRuntime {
  private readonly activeHandles = new Set<ActivatedPluginHandle>()

  constructor(private readonly hostService: PluginHostService) {}

  registerProvider(): never {
    throw new PluginError(
      PluginErrorCode.UNAVAILABLE,
      'registerProvider is not supported in Phase 1 sandboxed plugins',
      { outcome: 'not-dispatched' }
    )
  }

  async activate(target: PluginActivationTarget, hostCtx: HostActivationContext): Promise<ActivatedPluginHandle> {
    if (target.mode === 'in-process') {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        'SandboxedPluginRuntime cannot activate in-process targets',
        { outcome: 'not-dispatched' }
      )
    }

    const { pluginId, generation } = hostCtx
    const store = new DisposableStore()
    const hookStore = new DisposableStore()
    let disposed = false
    let hooksRetired = false

    const activation = await this.hostService.activatePlugin(target, generation, hostCtx.activationAbortSignal)
    const hookTokenIds = activation.hookTokenIds
    const hookTaps = activation.hookTaps

    const deactivate = async (opts: {
      readonly reason: PluginDeactivateReason
      readonly graceMs: number
    }): Promise<void> => {
      if (disposed) return
      disposed = true
      hooksRetired = true
      this.activeHandles.delete(handle)
      hookStore.dispose()
      store.dispose()
      await this.hostService.deactivatePlugin(pluginId, generation, opts)
    }

    const invokeHook = async (tokenId: string, input: unknown, ctx: CallContext, tapId?: string): Promise<unknown> => {
      if (disposed) {
        throw new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is disposed`, {
          outcome: 'not-dispatched'
        })
      }
      try {
        const raw = await this.hostService.invokeHook({
          pluginId,
          generation,
          tokenId,
          ...(tapId !== undefined ? { tapId } : {}),
          input,
          signal: ctx.signal,
          requestId: ctx.requestId
        })
        if (isPluginRpcCallResponse(raw)) {
          if (!raw.ok) {
            throw toSanitizedPluginError(PluginError.fromJSON(raw.error), ctx.signal)
          }
          return raw.data
        }
        return raw
      } catch (err) {
        throw toSanitizedPluginError(err, ctx.signal)
      }
    }

    const handle: ActivatedPluginHandle = {
      pluginId,
      generation,
      hookTokenIds,
      hookTaps,
      retireHooks: () => {
        if (hooksRetired) return
        hooksRetired = true
        hookStore.dispose()
      },
      invokeRpc: async (rpcPath, input, ctx): Promise<PluginRpcCallResponse> => {
        if (disposed) {
          return {
            ok: false,
            error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is disposed`, {
              outcome: 'not-dispatched'
            }).toJSON()
          }
        }
        if (ctx.signal.aborted) {
          return {
            ok: false,
            error: new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC call was cancelled before dispatch', {
              outcome: 'not-dispatched'
            }).toJSON()
          }
        }
        try {
          const raw = await this.hostService.invokeRpc({
            pluginId,
            generation,
            path: rpcPath,
            input,
            signal: ctx.signal,
            requestId: ctx.requestId,
            idempotencyKey: ctx.idempotencyKey
          })
          if (isPluginRpcCallResponse(raw)) {
            if (!raw.ok) {
              return {
                ok: false,
                error: toSanitizedPluginError(PluginError.fromJSON(raw.error), ctx.signal).toJSON()
              }
            }
            return raw
          }
          return { ok: true, data: raw }
        } catch (err) {
          return {
            ok: false,
            error: toSanitizedPluginError(err, ctx.signal).toJSON()
          }
        }
      },
      invokeRpcStream: async function* (rpcPath, input, ctx): AsyncIterable<unknown> {
        if (disposed) {
          throw new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" is disposed`, {
            outcome: 'not-dispatched'
          })
        }
        if (ctx.signal.aborted) {
          throw new PluginError(PluginErrorCode.CANCELLED, 'Plugin RPC stream was cancelled before dispatch', {
            outcome: 'not-dispatched'
          })
        }
        try {
          for await (const chunk of invokeHostStream({
            pluginId,
            generation,
            path: rpcPath,
            input,
            signal: ctx.signal,
            requestId: ctx.requestId,
            idempotencyKey: ctx.idempotencyKey
          })) {
            yield chunk
          }
        } catch (err) {
          throw toSanitizedPluginError(err, ctx.signal)
        }
      },
      invokeHook,
      deactivate
    }

    const invokeHostStream = (params: {
      readonly pluginId: string
      readonly generation: number
      readonly path: readonly string[]
      readonly input: unknown
      readonly signal?: AbortSignal
      readonly requestId?: string
      readonly idempotencyKey?: string
    }) => this.hostService.invokeRpcStream(params)

    if (hostCtx.isStale()) {
      await deactivate({ reason: 'disable', graceMs: 2000 })
      return handle
    }

    for (const tap of hookTaps) {
      const proxyToken = { id: tap.tokenId, mode: 'observe' } as HookToken<unknown, unknown>
      hookStore.add(
        hostCtx.hooks.tap(pluginId, generation, proxyToken, async (input, callCtx) => {
          return validateRemoteHookResult(tap.tokenId, await invokeHook(tap.tokenId, input, callCtx, tap.tapId))
        })
      )
    }

    this.activeHandles.add(handle)
    return handle
  }

  async dispose(): Promise<void> {
    const handles = [...this.activeHandles]
    this.activeHandles.clear()
    await Promise.allSettled(handles.map((handle) => handle.deactivate({ reason: 'shutdown', graceMs: 2000 })))
  }
}
