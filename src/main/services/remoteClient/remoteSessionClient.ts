import { randomUUID } from 'node:crypto'

import type * as z from 'zod'

import {
  connectionMethods,
  connectionNotificationSchema,
  jsonRpcResponseSchema,
  pairingMethods,
  remoteAuthorizationSchema,
  remoteFailureSchema,
  remoteLimits,
  uploadAckSchema,
  type UploadChunk
} from '@cherrystudio/remote-protocol'
import { agentMethods, agentNotificationSchema, type AgentEventBatch } from '@cherrystudio/remote-protocol/agent'
import type { SecureChannel } from '@cherrystudio/remote-transport'

const methods = {
  ...connectionMethods(remoteAuthorizationSchema),
  ...pairingMethods(remoteAuthorizationSchema),
  ...agentMethods
}
type Method = keyof typeof methods
type Result<M extends Method> = z.infer<(typeof methods)[M]['result']>
export class RemoteSessionClient {
  private pending = new Map<string, (data: unknown, error?: Error) => void>()
  private heartbeat?: NodeJS.Timeout
  hello?: Result<'connection.hello'>
  closed = false
  events = new Map<string, (batch?: AgentEventBatch) => void>()
  constructor(
    private channel: SecureChannel,
    private lost: (error: Error) => void
  ) {
    void this.receive().catch(() => this.close())
  }
  async start() {
    this.hello = await this.request('connection.hello', { protocolVersions: [1] })
    if (this.closed || this.hello.protocolVersion !== 1) throw new Error('Handshake failed')
    this.heartbeat = setInterval(
      () => void this.request('connection.ping', { nonce: randomUUID() }).catch(() => this.close()),
      Math.max(1000, Math.min(remoteLimits.heartbeatMs, this.hello.heartbeatMs))
    )
  }
  async request<M extends Method>(method: M, params: z.infer<(typeof methods)[M]['params']>): Promise<Result<M>> {
    if (method.startsWith('agent.') && this.hello?.agentFailureVersion !== 1)
      throw new Error('Incompatible desktop: agentFailureVersion 1 required')
    const id = randomUUID()
    const result = await this.exchange(id, { jsonrpc: '2.0', method, id, params: methods[method].params.parse(params) })
    const parsed = methods[method].result.safeParse(result)
    if (!parsed.success) throw new Error('Invalid desktop response')
    return parsed.data as Result<M>
  }
  async chunk(chunk: UploadChunk) {
    const response = await this.exchange(chunk.requestId, chunk)
    const ack = uploadAckSchema.shape.params.parse(response)
    if (
      !ack.ok ||
      ack.uploadId !== chunk.uploadId ||
      ack.writerEpoch !== chunk.writerEpoch ||
      BigInt(ack.committedOffset) !== BigInt(chunk.offset) + BigInt(chunk.bytes.length)
    )
      throw new Error('Invalid upload acknowledgement')
  }
  private exchange(id: string, value: unknown) {
    return new Promise<unknown>((resolve, reject) => {
      if (this.closed || this.pending.size >= remoteLimits.inFlightRequests)
        return reject(new Error('Desktop unavailable'))
      const timeout = setTimeout(() => this.close(), 30000)
      this.pending.set(id, (data, error) => {
        clearTimeout(timeout)
        this.pending.delete(id)
        if (error) reject(error)
        else resolve(data)
      })
      void this.channel.write(value).catch(() => this.close())
    })
  }
  private async receive() {
    while (!this.closed) {
      const data = await this.channel.read()
      const response = jsonRpcResponseSchema.safeParse(data)
      if (response.success) {
        const rpc = response.data
        const finish = this.pending.get(String(rpc.id))
        if ('result' in rpc) finish?.(rpc.result)
        else finish?.(undefined, new Error(remoteFailureSchema.safeParse(rpc.error.data).data?.reason ?? 'RPC failed'))
        continue
      }
      const ack = uploadAckSchema.safeParse(data).data?.params
      if (ack) {
        this.pending.get(ack.requestId)?.(ack, ack.ok ? undefined : new Error('Upload failed'))
        continue
      }
      const closed = connectionNotificationSchema.safeParse(data)
      if (closed.success) return this.close(new Error(closed.data.params.reason))
      const event = agentNotificationSchema.safeParse(data).data
      if (event)
        this.events.get(event.params.subscriptionId)?.(event.method === 'agent.events' ? event.params : undefined)
    }
  }
  close(error = new Error('Disconnected')) {
    if (this.closed) return
    this.closed = true
    clearInterval(this.heartbeat)
    this.events.clear()
    for (const finish of this.pending.values()) finish(undefined, error)
    this.channel.abort(error)
    this.lost(error)
  }
}
