import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { dialog } from 'electron'
import mime from 'mime'

import { uploadTransferLimits } from '@cherrystudio/remote-protocol'
import {
  type AgentParams,
  type AgentResult,
  type AgentProjection,
  type AgentPart,
  type AgentCheckpointPage,
  applyAgentEvents,
  installAgentCheckpoint
} from '@cherrystudio/remote-protocol/agent'

import type { RemoteSessionClient } from './remoteSessionClient'

const integrity = { sha256: (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex') }
export class RemoteAgentClient {
  private avatars = new Map<string, AgentResult<'agent.avatars.read'>>()
  constructor(readonly rpc: RemoteSessionClient) {}
  async avatar(params: AgentParams<'agent.avatars.read'>) {
    const cached = this.avatars.get(params.digest)
    if (cached) return cached
    const avatar = await this.rpc.request('agent.avatars.read', params)
    if (integrity.sha256(Buffer.from(avatar.dataBase64, 'base64')) !== params.digest) throw new Error('Avatar mismatch')
    if (this.avatars.size >= 64) this.avatars.delete(this.avatars.keys().next().value!)
    this.avatars.set(params.digest, avatar)
    return avatar
  }
  messages(params: AgentParams<'agent.messages.list'>) {
    return this.rpc.request('agent.messages.list', {
      ...params,
      partsMode: this.rpc.hello?.agentMessageSummariesVersion ? 'paged' : undefined
    })
  }
  async upload() {
    const { filePaths } = await dialog.showOpenDialog({ properties: ['openFile'] })
    if (!filePaths.length) return null
    const file = await open(filePaths[0], 'r')
    const uploadId = randomUUID()
    const filename = basename(filePaths[0])
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Error('Invalid file')
      const checksumAlgorithm = this.rpc.hello?.agentUploadChecksum
      const { writerEpoch } = await this.rpc.request('agent.uploads.prepare', {
        uploadId,
        filename,
        mediaType: mime.getType(filename) ?? 'application/octet-stream',
        byteLength: info.size,
        checksumAlgorithm
      })
      const hash = createHash('sha256')
      let offset = 0
      for await (const bytes of file.createReadStream({
        autoClose: false,
        highWaterMark: uploadTransferLimits.chunkBytes
      })) {
        hash.update(bytes)
        await this.rpc.chunk({
          kind: 'upload',
          uploadId,
          writerEpoch,
          requestId: randomUUID(),
          offset: String(offset),
          bytes
        })
        offset += bytes.length
      }
      let result = await this.rpc.request('agent.uploads.complete', {
        uploadId,
        writerEpoch,
        expectedSha256: checksumAlgorithm ? hash.digest('hex') : undefined
      })
      for (let i = 0; result.state === 'verifying' && i < 120; i++) {
        await delay(500)
        result = await this.rpc.request('agent.uploads.get', { uploadId })
      }
      if (result.state !== 'ready') throw new Error('Upload verification failed')
      return { uploadId, filename }
    } catch (error) {
      void this.rpc.request('agent.uploads.cancel', { uploadId }).catch(() => {})
      throw error
    } finally {
      await file.close()
    }
  }
  private async content(sessionId: string, parts: AgentPart[]) {
    const data: Record<string, Uint8Array> = {}
    for (const part of parts) {
      if (part.kind !== 'text' && part.kind !== 'reasoning' && part.kind !== 'tool-input') continue
      if (part.state !== 'streaming' || !('ref' in part.content)) continue
      const { contentId, revision, byteLength } = part.content.ref
      let offset = '0'
      const chunks: Buffer[] = []
      do {
        const page = await this.rpc.request('agent.content.read', {
          sessionId,
          contentId,
          revision,
          offset,
          maxBytes: 24576
        })
        if (BigInt(page.nextOffset) <= BigInt(offset) || BigInt(page.nextOffset) > BigInt(byteLength))
          throw new Error('Invalid offset')
        chunks.push(Buffer.from(page.dataBase64, 'base64'))
        offset = page.nextOffset
        if (page.eof) break
      } while (BigInt(offset) < BigInt(byteLength))
      data[contentId + ':' + revision] = Buffer.concat(chunks)
    }
    return data
  }
  async subscribe(
    sessionId: string,
    signal: AbortSignal,
    publish: (projection: AgentProjection, checkpoint?: boolean) => void
  ): Promise<void> {
    const rpc = this.rpc
    const sub = await rpc.request('agent.sessions.subscribe', { sessionId })
    const { subscriptionId } = sub
    const close = () => {
      signal.removeEventListener('abort', close)
      rpc.events.delete(subscriptionId)
      void rpc.request('agent.subscriptions.close', { subscriptionId }).catch(() => {})
    }
    signal.addEventListener('abort', close, { once: true })
    try {
      signal.throwIfAborted()
      if (sub.mode !== 'checkpoint') throw new Error('Checkpoint required')
      const pages: AgentCheckpointPage[] = []
      let pageCursor: string | undefined
      do {
        const page = await rpc.request('agent.checkpoints.read', {
          subscriptionId,
          checkpointId: sub.checkpoint.checkpointId,
          pageCursor
        })
        signal.throwIfAborted()
        pages.push(page)
        pageCursor = page.nextCursor ?? undefined
      } while (pageCursor && pages.length < sub.checkpoint.pageCount)
      const parts = pages.flatMap((page) => page.items.flatMap((item) => (item.kind === 'part' ? [item.value] : [])))
      const initial = installAgentCheckpoint(sub.checkpoint, pages, await this.content(sessionId, parts), integrity)
      signal.throwIfAborted()
      if (!initial.ok) throw new Error(initial.reason)
      let projection = initial.projection
      let queue = Promise.resolve()
      rpc.events.set(subscriptionId, (batch) => {
        queue = queue
          .then(async () => {
            if (signal.aborted || !rpc.events.has(subscriptionId)) return
            if (!batch) throw new Error('Reset required')
            const changed = batch.events.flatMap((event) =>
              event.kind === 'part.created' || event.kind === 'part.replaced' ? [event.payload.part] : []
            )
            const result = applyAgentEvents(projection, batch, await this.content(sessionId, changed), integrity)
            if (!result.ok) throw new Error(result.reason)
            if (signal.aborted) return
            projection = result.projection
            publish(projection)
            await rpc.request('agent.subscriptions.ack', { subscriptionId, cursor: result.cursor })
          })
          .catch(() => {
            if (signal.aborted || !rpc.events.has(subscriptionId)) return
            close()
            void this.subscribe(sessionId, signal, publish).catch(() => {
              if (!signal.aborted) rpc.close()
            })
          })
      })
      await rpc.request('agent.subscriptions.activate', { subscriptionId, appliedCursor: initial.cursor })
      if (!signal.aborted && rpc.events.has(subscriptionId)) publish(projection, true)
    } catch (error) {
      close()
      throw error
    }
  }
}
