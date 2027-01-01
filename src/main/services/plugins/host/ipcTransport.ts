import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { HostOperationTree } from '@cherrystudio/plugin-sdk/api'
import type { InputFor, WindowId } from '@shared/ipc/types'

import type { HostApiCallResponse, HostApiRuntime, HostCallerIdentity } from './runtime'

export type HostApiIpcRequest = InputFor<'plugin.host.call'>

export type ResolvedPluginCaller =
  | {
      readonly ok: true
      readonly caller: Extract<HostCallerIdentity, { kind: 'plugin' }>
      readonly lifetime: AbortSignal
    }
  | { readonly ok: false; readonly error: PluginError }

export interface HostApiIpcCaller {
  readonly senderId: WindowId
  readonly signal: AbortSignal
  readonly resolvePluginCaller: (pluginId: string, generation: number) => ResolvedPluginCaller
  readonly sendProgress: (callId: string, progress: unknown) => void
}

export interface HostApiIpcDispatcher {
  dispatch(request: HostApiIpcRequest, caller: HostApiIpcCaller): Promise<HostApiCallResponse>
  cancel(senderId: WindowId, callId: string): boolean
  dispose(): void
}

/**
 * Domain-agnostic IPC host dispatcher. Binds request identity, plugin activation
 * lifetime, window lifetime, per-call cancellation, and sender-scoped progress.
 */
export function createHostApiIpcDispatcher<TContract extends HostOperationTree>(
  runtime: HostApiRuntime<TContract>
): HostApiIpcDispatcher {
  const activeCalls = new Map<string, AbortController>()
  let disposed = false

  async function dispatch(request: HostApiIpcRequest, ipcCaller: HostApiIpcCaller): Promise<HostApiCallResponse> {
    if (disposed) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.UNAVAILABLE, 'Host API dispatcher has been disposed', {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    if (ipcCaller.signal.aborted) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.CANCELLED, 'Host API call cancelled before dispatch', {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }

    let caller: HostCallerIdentity = { kind: 'host' }
    let pluginLifetime: AbortSignal | undefined
    if (request.caller.kind === 'plugin') {
      const resolved = ipcCaller.resolvePluginCaller(request.caller.pluginId, request.caller.generation)
      if (!resolved.ok) {
        return { ok: false, error: resolved.error.toJSON() }
      }
      caller = resolved.caller
      pluginLifetime = resolved.lifetime
    }

    const key = JSON.stringify([ipcCaller.senderId, request.callId])
    if (activeCalls.has(key)) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.CONFLICT, 'Duplicate active Host API call', {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }

    const controller = new AbortController()
    const signals = [controller.signal, ipcCaller.signal]
    if (pluginLifetime) signals.push(pluginLifetime)
    const signal = AbortSignal.any(signals)
    activeCalls.set(key, controller)

    try {
      return await runtime.invokeWire({
        path: request.path,
        input: request.input,
        caller,
        interaction: { kind: 'window', windowId: ipcCaller.senderId },
        signal,
        requestId: request.callId,
        onProgress: (progress) => {
          if (!signal.aborted) ipcCaller.sendProgress(request.callId, progress)
        }
      })
    } finally {
      if (activeCalls.get(key) === controller) activeCalls.delete(key)
    }
  }

  function cancel(senderId: WindowId, callId: string): boolean {
    const key = JSON.stringify([senderId, callId])
    const active = activeCalls.get(key)
    if (!active) return false
    active.abort()
    return true
  }

  function dispose(): void {
    disposed = true
    for (const controller of activeCalls.values()) controller.abort()
    activeCalls.clear()
  }

  return { dispatch, cancel, dispose }
}
