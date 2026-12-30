import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type {
  HostApiContract,
  HostApiTransport,
  HostCallOptions,
  HostOperationAt,
  HostOperationCallArgs,
  HostOperationOutput,
  HostOperationPath
} from '@cherrystudio/plugin-sdk/api'
import { ipcApi } from '@renderer/ipc'
import type { PluginHostCaller } from '@shared/ipc/schemas/plugin'

export function createIpcHostApiTransport(caller: PluginHostCaller): HostApiTransport<HostApiContract> {
  async function callIpc<P extends HostOperationPath<HostApiContract>>(
    ...args: HostOperationCallArgs<HostApiContract, P>
  ): Promise<HostOperationOutput<HostOperationAt<HostApiContract, P>>> {
    const [path, input, options] = args as readonly [readonly string[], unknown, HostCallOptions<unknown>?]
    const signal = options?.signal
    if (signal?.aborted) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Host API call was aborted before dispatch', {
        outcome: 'not-dispatched'
      })
    }
    const callId = crypto.randomUUID()
    let finished = false
    const offProgress = options?.onProgress
      ? ipcApi.on('plugin.host.progress', (event) => {
          if (!finished && event.callId === callId) options.onProgress?.(event.progress)
        })
      : undefined
    const detachProgress = () => {
      if (finished) return
      finished = true
      offProgress?.()
    }
    const onAbort = () => {
      if (finished) return
      detachProgress()
      void ipcApi.request('plugin.host.cancel', { callId }).catch(() => {})
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const response = await ipcApi.request('plugin.host.call', {
        caller,
        path: [...path],
        input,
        callId
      })
      if (response.ok) return response.data as HostOperationOutput<HostOperationAt<HostApiContract, P>>
      throw PluginError.fromJSON(response.error)
    } finally {
      detachProgress()
      signal?.removeEventListener('abort', onAbort)
    }
  }

  return { call: callIpc }
}
