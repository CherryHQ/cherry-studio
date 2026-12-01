import { isDeepStrictEqual } from 'node:util'

import { omit } from 'es-toolkit'

import { cloneHistoryData } from '@cherrystudio/agent-runtime'
import { loggerService } from '@logger'
import type { PublishedPartPatch } from '@main/utils/messageOutputProjection'
import type {
  MessageViewPatch,
  MessageProjectionUpdate,
  MessageProjectionView,
  ProjectionState,
  PlacementFor
} from '@shared/ai/messageProjection'
import type { DeferredToolResultRef } from '@shared/ai/transport'
import type { CherryUIMessage } from '@shared/data/types/message'

const logger = loggerService.withContext('MessageProjection')

type ProjectionView<S extends ProjectionState> = S & { messages: readonly CherryUIMessage[] }

type ProjectionInput<S extends ProjectionState> = ProjectionView<S> | (() => ProjectionView<S>)

/** Publishes current views; native observation and persistence remain with the owner. */
export class MessageProjection<S extends ProjectionState> {
  private view: MessageProjectionView<S>
  private pending?: ProjectionInput<S>
  private pendingParts: PublishedPartPatch<PlacementFor<S>>[] = []
  private readonly changedResults = new Map<string, DeferredToolResultRef>()
  private timer?: ReturnType<typeof setTimeout>
  private readonly listeners = new Set<(update: MessageProjectionUpdate<S>) => void>()

  constructor(
    initial: S & { messages: readonly CherryUIMessage[] },
    private readonly readLiveRows?: (baseline: readonly CherryUIMessage[]) => readonly CherryUIMessage[]
  ) {
    this.view = { ...cloneHistoryData(initial), revision: 0 }
  }

  snapshot(): MessageProjectionView<S> {
    this.flush()
    this.captureLiveRows()
    return this.view
  }

  private captureLiveRows(): void {
    const messages = this.readLiveRows?.(this.view.messages)
    if (messages && messages !== this.view.messages) this.view = { ...this.view, messages }
  }

  subscribe(listener: (update: MessageProjectionUpdate<S>) => void): () => void {
    this.listeners.add(listener)

    return () => {
      this.listeners.delete(listener)
    }
  }

  get observed(): boolean {
    return this.listeners.size > 0
  }

  /** The owner must snapshot native values before accepting them and preserve untouched part identities. */
  updateAccepted(
    next: ProjectionInput<S>,
    immediate = false,
    changedResults: readonly DeferredToolResultRef[] = []
  ): void {
    this.pending = next
    this.invalidateToolResults(changedResults, immediate)
  }

  invalidateToolResults(refs: readonly DeferredToolResultRef[], immediate = false): void {
    for (const ref of refs)
      this.changedResults.set(JSON.stringify([ref.topicId, ref.partId ?? [ref.messageId, ref.toolCallId]]), { ...ref })
    if (immediate) this.flush()
    else this.schedule()
  }

  private schedule(): void {
    // Unobserved batches wait for snapshot(), which is how a new subscriber reads its baseline.
    if (this.observed) {
      this.timer ??= setTimeout(() => this.flush(), 80)
      this.timer.unref()
    }
  }

  private queuePart(change: PublishedPartPatch<PlacementFor<S>>): void {
    if (!this.observed) return
    const previous = this.pendingParts.at(-1)
    if (change.type === 'part-append' && previous?.type === 'part-append' && previous.partId === change.partId)
      this.pendingParts[this.pendingParts.length - 1] = { ...change, text: previous.text + change.text }
    else this.pendingParts.push(change)
    this.schedule()
  }

  publishParts(patches: readonly PublishedPartPatch<PlacementFor<S>>[]): void {
    for (const patch of patches) this.queuePart(patch)
  }

  protected relayAcceptedMessages(patches: MessageViewPatch[], order: string[] | undefined, state: S): void {
    this.flush()
    this.view = { ...this.view, ...state }
    if (!this.observed) return
    this.view = { ...this.view, revision: this.view.revision + 1 }
    this.emitState(patches, order)
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.pendingParts.length) {
      const patches = this.pendingParts
      this.pendingParts = []
      this.view = { ...this.view, revision: this.view.revision + 1 }
      this.emit({ type: 'parts', kind: this.view.kind, revision: this.view.revision, patches })
    }
    if (!this.pending) {
      if (this.changedResults.size) {
        const patches: MessageViewPatch[] = [...this.changedResults.values()].map((ref) => ({
          type: 'tool-result',
          ref
        }))
        this.changedResults.clear()
        this.view = { ...this.view, revision: this.view.revision + 1 }
        this.emitState(patches)
      }
      return
    }
    this.captureLiveRows()
    const pending = this.pending
    this.pending = undefined
    const next = pending ? (typeof pending === 'function' ? pending() : pending) : this.view
    const beforeState = omit(this.view, ['messages', 'revision'])
    const nextState = omit({ ...next, revision: this.view.revision }, ['messages', 'revision'])
    const orderChanged =
      next.messages.length !== this.view.messages.length ||
      next.messages.some((message, index) => message.id !== this.view.messages[index]?.id)
    const previous = new Map(this.view.messages.map((message) => [message.id, message]))
    const patches: MessageViewPatch[] = []
    for (const message of next.messages) {
      const before = previous.get(message.id)
      if (before === message) continue
      const appended: MessageViewPatch[] = []
      const appendOnly =
        before &&
        before.role === message.role &&
        before.parts.length === message.parts.length &&
        isDeepStrictEqual(before.partIds, message.partIds) &&
        isDeepStrictEqual(before.metadata, message.metadata) &&
        message.parts.every((part, index) => {
          const old = before.parts[index]
          if (old === part) return true
          if (
            (part.type !== 'text' && part.type !== 'reasoning') ||
            old.type !== part.type ||
            !('text' in old) ||
            !part.text.startsWith(old.text) ||
            !isDeepStrictEqual({ ...old, text: '' }, { ...part, text: '' })
          )
            return false
          if (part.text.length !== old.text.length)
            appended.push({
              type: 'append',
              messageId: message.id,
              part: index,
              text: part.text.slice(old.text.length)
            })
          return true
        })

      patches.push(...(appendOnly ? appended : [{ type: 'message' as const, message }]))
    }
    for (const ref of this.changedResults.values()) patches.push({ type: 'tool-result', ref })
    this.changedResults.clear()
    if (!patches.length && !orderChanged && isDeepStrictEqual(beforeState, nextState)) return
    this.view = { ...next, revision: this.view.revision + 1 }
    this.emitState(patches, orderChanged ? next.messages.map((message) => message.id) : undefined)
  }

  private emitState(patches: readonly MessageViewPatch[], order?: readonly string[]): void {
    // SAFETY: Topic and child state types exclude messages; omitting messages retains the state union and revision.
    const state = omit(this.view, ['messages']) as S & { revision: number }
    this.emit({ ...state, patches, ...(order && { order }) })
  }

  private emit(update: MessageProjectionUpdate<S>): void {
    for (const listener of this.listeners) {
      try {
        listener(update)
      } catch (error) {
        this.listeners.delete(listener)
        logger.warn('Projection subscriber detached', { error })
      }
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.pending = undefined
    this.pendingParts = []
    this.changedResults.clear()
    this.listeners.clear()
  }
}
