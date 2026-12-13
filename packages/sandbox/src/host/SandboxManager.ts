import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'

import { resolveBackend } from '../backends/resolveBackend.js'
import type { SandboxBackend } from '../backends/types.js'
import { createRpcPeer, resolveRpcLimits } from '../rpc/peer.js'
import type {
  HostRpcBinding,
  RawSandboxInstance,
  RpcPeer,
  RpcSandboxInstance,
  SandboxCompletion,
  SandboxHostSupport,
  SandboxInstance,
  SandboxProbe,
  SandboxSpec
} from '../types.js'
import { createInstance, rejectedInstance } from './instance.js'
import { SandboxError } from './SandboxError.js'
import { validateSpec } from './validateSpec.js'

function rejectedRpc(error: unknown): RpcPeer {
  return {
    request: async () => {
      throw error
    },
    handle: () => {
      throw error
    },
    notify: async () => {
      throw error
    },
    on: () => {
      throw error
    },
    requestStream: () => {
      const done = Promise.reject(error)
      void done.catch(() => undefined)
      return {
        id: 'rejected',
        done,
        cancel() {},
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.reject(error)
          }
        }
      }
    },
    handleStream: () => {
      throw error
    }
  }
}

export class SandboxManager {
  private readonly instances = new Map<string, SandboxInstance>()
  private backend?: SandboxBackend
  private disposed = false

  private getBackend(): SandboxBackend {
    return (this.backend ??= resolveBackend())
  }

  getHostSupport(): SandboxHostSupport {
    return this.getBackend().getHostSupport()
  }

  async probe(spec: SandboxSpec): Promise<SandboxProbe> {
    const frozen = validateSpec(spec)
    return this.getBackend().probe(frozen)
  }

  start(spec: SandboxSpec & { channel: 'none' }, options?: { signal?: AbortSignal; rpc?: never }): RawSandboxInstance
  start(
    spec: SandboxSpec & { channel: 'stdio' },
    options: { signal?: AbortSignal; rpc: HostRpcBinding }
  ): RpcSandboxInstance
  start(spec: SandboxSpec, options?: { signal?: AbortSignal; rpc?: HostRpcBinding }): SandboxInstance {
    const id = randomUUID()
    let instance: SandboxInstance
    try {
      if (this.disposed) throw new SandboxError('CANCELLED', 'Manager is disposed')
      const frozen = validateSpec(spec)
      if (
        (frozen.channel === 'none' && options?.rpc !== undefined) ||
        (frozen.channel === 'stdio' &&
          (typeof options?.rpc?.authorize !== 'function' || typeof options.rpc.configure !== 'function'))
      )
        throw new SandboxError('INVALID_SPEC', 'stdio requires an RPC binding; none must not have one')
      if (options?.signal?.aborted) throw new SandboxError('CANCELLED', 'Cancelled before launch')
      let rpcLimits
      if (frozen.channel === 'stdio') {
        try {
          rpcLimits = resolveRpcLimits(options!.rpc!.limits)
        } catch (error) {
          throw new SandboxError('INVALID_SPEC', error instanceof Error ? error.message : 'Invalid RPC limits')
        }
      }
      const backend = this.getBackend()
      const lease = backend.launch(id, frozen, rpcLimits ? { rpcBufferBytes: rpcLimits.maxBufferedBytes } : undefined)
      if (frozen.channel === 'none') {
        instance = createInstance(id, frozen, lease, backend.id, options?.signal)
      } else {
        const input = Readable.from(lease.stdout, { objectMode: false })
        const output = new Writable({
          write(chunk, _encoding, callback) {
            lease.stdin.write(chunk).then(() => callback(), callback)
          }
        })
        const stopRef: { current?: () => void } = {}
        const peer = createRpcPeer(input, output, {
          role: 'host',
          handshake: 'required',
          limits: rpcLimits,
          authorize: (method, params, kind) =>
            options!.rpc!.authorize({ instanceId: id, ownerId: frozen.ownerId, kind, method, params }),
          onError: () => {
            stopRef.current?.()
          }
        })
        const raw = createInstance(id, frozen, lease, backend.id, options?.signal, {
          waitReady: () => peer.ready,
          onBeforeTerminate: () => peer.sendShutdown()
        })
        stopRef.current = () => {
          void raw.stop()
        }
        const close = () => {
          peer.dispose()
          input.destroy()
          output.destroy()
        }
        void raw.completion.then(close)
        const rpc: RpcPeer = {
          handle: peer.handle,
          handleStream: peer.handleStream,
          request: peer.request,
          notify: peer.notify,
          on: peer.on,
          requestStream: peer.requestStream
        }
        try {
          const configured = options!.rpc!.configure(rpc)
          if (configured !== undefined) {
            void Promise.resolve(configured).catch(() => undefined)
            throw new SandboxError('INVALID_SPEC', 'RPC configure must return undefined synchronously')
          }
        } catch (error) {
          close()
          void raw.stop()
          this.instances.set(id + ':setup', raw)
          void raw.completion.then(() => {
            if (raw.snapshot().state === 'stopped') this.instances.delete(id + ':setup')
          })
          throw error
        }
        instance = { ...raw, channel: 'stdio', stdin: null, stdout: null, rpc }
      }
    } catch (error) {
      instance = rejectedInstance(id, spec?.ownerId ?? '', error)
      if (spec?.channel === 'stdio')
        instance = {
          ...instance,
          channel: 'stdio',
          stdin: null,
          stdout: null,
          rpc: rejectedRpc(error)
        }
    }
    this.instances.set(id, instance)
    void instance.completion.then(() => {
      if (instance.snapshot().state === 'stopped') this.instances.delete(id)
    })
    return instance
  }

  /** Stops all owned instances; incomplete cleanup remains owned and can be retried. */
  async dispose(): Promise<SandboxCompletion[]> {
    this.disposed = true
    const results = await Promise.all(
      [...this.instances.entries()].map(async ([key, instance]) => {
        const result = await instance.stop()
        if (instance.snapshot().state === 'stopped') this.instances.delete(key)
        return result
      })
    )
    return results
  }
}
