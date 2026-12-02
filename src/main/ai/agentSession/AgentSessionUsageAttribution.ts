import { application } from '@application'
import { aiUsageRecordService, type RecordAiInvocationInput } from '@data/services/AiUsageRecordService'
import type { UpstreamRequestIdSink } from '@main/ai/hooks/upstreamRequestId'
import { upstreamRequestIdCacheKey } from '@shared/ai/upstreamRequestId'

type RequestIdEntry = { arrivalSeq: number; value: string | null }

/** Joins a gateway response with native output without delaying delivery of that response. */
export class AgentSessionUsageAttribution {
  private readonly owners = new Map<string, { messageId: string; ready: () => boolean }>()
  private readonly pending = new Map<string, Set<string>>()
  private closed = false
  private nextArrivalSeq = 0
  private readonly responseArrivalSeqs = new Map<string, { localSeq: number; arrivalSeq: number }>()
  private readonly pendingRequestIds = new Map<string, RequestIdEntry>()
  private readonly lastPublishedRequestIdByMessage = new Map<string, RequestIdEntry>()

  capture(responseId: string): (input: RecordAiInvocationInput) => void {
    return (input) => {
      const owner = this.owners.get(responseId)
      const ready = owner?.ready() === true
      this.write(input, ready ? owner : undefined)
      if (!ready && !this.closed) {
        const requests = this.pending.get(responseId) ?? new Set<string>()
        requests.add(input.requestId)
        this.pending.set(responseId, requests)
      }
    }
  }

  captureRequestId(responseId: string): UpstreamRequestIdSink {
    const observe = (localSeq: number, value: string | null) => {
      if (this.closed) return
      const previous = this.responseArrivalSeqs.get(responseId)
      if (previous && localSeq < previous.localSeq) return
      const arrivalSeq = previous?.localSeq === localSeq ? previous.arrivalSeq : ++this.nextArrivalSeq
      this.responseArrivalSeqs.set(responseId, { localSeq, arrivalSeq })

      const pending = this.pendingRequestIds.get(responseId)
      if (pending?.arrivalSeq === arrivalSeq && pending.value !== null && value === null) return
      const entry = { arrivalSeq, value }
      const owner = this.owners.get(responseId)
      if (owner?.ready()) {
        this.pendingRequestIds.delete(responseId)
        this.publishRequestId(owner.messageId, entry)
      } else {
        this.pendingRequestIds.set(responseId, entry)
      }
    }
    return { set: (id, seq) => observe(seq, id), clear: (seq) => observe(seq, null) }
  }

  bind(responseId: string, messageId: string, ready = () => true): void {
    const previous = this.owners.get(responseId)
    if (previous && previous.messageId !== messageId)
      throw new Error('Native response already belongs to another message')
    this.owners.set(responseId, { messageId, ready })
    this.flush(messageId)
  }

  flush(messageId: string): void {
    for (const [responseId, requests] of this.pending) {
      const owner = this.owners.get(responseId)
      if (owner?.messageId !== messageId || !owner.ready()) continue
      for (const requestId of requests) aiUsageRecordService.associateInvocation(requestId, messageId)
      this.pending.delete(responseId)
    }
    if (this.closed) return
    let latest: RequestIdEntry | undefined
    for (const [responseId, entry] of this.pendingRequestIds) {
      const owner = this.owners.get(responseId)
      if (owner?.messageId !== messageId || !owner.ready()) continue
      this.pendingRequestIds.delete(responseId)
      if (!latest || entry.arrivalSeq > latest.arrivalSeq) latest = entry
    }
    if (latest) this.publishRequestId(messageId, latest)
  }

  close(): void {
    this.closed = true
    this.pending.clear()
    this.pendingRequestIds.clear()
  }

  private publishRequestId(messageId: string, entry: RequestIdEntry): void {
    if (this.closed) return
    const current = this.lastPublishedRequestIdByMessage.get(messageId)
    if (
      current &&
      (entry.arrivalSeq < current.arrivalSeq ||
        (entry.arrivalSeq === current.arrivalSeq && entry.value === null && current.value !== null))
    )
      return
    this.lastPublishedRequestIdByMessage.set(messageId, entry)
    try {
      const key = upstreamRequestIdCacheKey('agent-session', messageId)
      const cache = application.get('CacheService')
      if (entry.value === null) cache.deleteShared(key)
      else cache.setShared(key, entry.value)
    } catch {
      // Cache failures must not affect the gateway response.
    }
  }

  private write(input: RecordAiInvocationInput, owner?: { messageId: string }): void {
    aiUsageRecordService.recordInvocation({
      ...input,
      context: {
        ...input.context,
        messageRef: owner ? { kind: 'agent-session', id: owner.messageId } : null
      }
    })
  }
}
