import { v7 as uuidv7 } from 'uuid'

import type { CherryMessagePart } from '@shared/data/types/message'

import { LocalInvariantError } from './LocalInvariantError'

declare const MessagePartIdBrand: unique symbol
export declare const MessagePartBodyContractBrand: unique symbol

export type MessagePartId = string & { readonly [MessagePartIdBrand]: never }

export type PositionedMessagePart<TPart extends CherryMessagePart = CherryMessagePart> = {
  readonly payload: TPart
  readonly pos: number | null
}

export type MessagePartEntry<TPart extends CherryMessagePart = CherryMessagePart> = readonly [
  id: MessagePartId,
  part: PositionedMessagePart<TPart>
]

export type DuplicatePartIdPolicy = 'reject' | 'keep-first'

export interface MessagePartInvariantContext {
  readonly sessionId?: string
  readonly messageId?: string
  readonly partId?: string
}

function formatMessagePartError(headline: string, context: MessagePartInvariantContext): string {
  // Prose avoids `session:` / `session=` because `redactSecretText` scrubs key-value pairs to end-of-line.
  const location = [
    context.sessionId !== undefined ? `session "${context.sessionId}"` : undefined,
    context.messageId !== undefined ? `message "${context.messageId}"` : undefined,
    context.partId !== undefined ? `part "${context.partId}"` : undefined
  ].filter((part): part is string => part !== undefined)
  const suffix = location.length > 0 ? ` in ${location.join(', ')}` : ''
  return `${headline}${suffix}`
}

/**
 * Compile-time-enforced ordered collection of uniquely keyed message parts.
 * `ReadonlyMessagePartBody` exposes read/iteration capabilities;
 * runtime construction and invariant enforcement live in `MessagePartBody`.
 */
export interface ReadonlyMessagePartBody<TPart extends CherryMessagePart = CherryMessagePart> {
  readonly [MessagePartBodyContractBrand]: true
  readonly size: number
  has(id: MessagePartId): boolean
  get(id: MessagePartId): PositionedMessagePart<TPart> | undefined
  partIds(): readonly MessagePartId[]
  parts(): readonly TPart[]
  positions(): ReadonlyMap<MessagePartId, number>
  [Symbol.iterator](): IterableIterator<MessagePartEntry<TPart>>
}

export function asMessagePartId(id: string): MessagePartId {
  return id as MessagePartId
}

export function newMessagePartId(): MessagePartId {
  return asMessagePartId(uuidv7())
}

/**
 * Opaque ordered collection of uniquely keyed message parts.
 * Construction enforces part-ID uniqueness and `part ↔ position` alignment.
 */
export class MessagePartBody<
  TPart extends CherryMessagePart = CherryMessagePart
> implements ReadonlyMessagePartBody<TPart> {
  declare readonly [MessagePartBodyContractBrand]: true
  private static readonly EMPTY = new MessagePartBody(new Map())

  private constructor(private readonly entries: ReadonlyMap<MessagePartId, PositionedMessagePart<TPart>>) {}

  static empty<TPart extends CherryMessagePart = CherryMessagePart>(): MessagePartBody<TPart> {
    return MessagePartBody.EMPTY as unknown as MessagePartBody<TPart>
  }

  static fromFreshParts<TPart extends CherryMessagePart>(parts: readonly TPart[]): MessagePartBody<TPart> {
    const map = new Map<MessagePartId, PositionedMessagePart<TPart>>()
    for (const payload of parts) {
      map.set(newMessagePartId(), { payload, pos: null })
    }
    return new MessagePartBody(map)
  }

  static fromEntries<TPart extends CherryMessagePart>(
    items: Iterable<MessagePartEntry<TPart>>,
    options: { onDuplicate?: DuplicatePartIdPolicy; sessionId?: string; messageId?: string } = {}
  ): MessagePartBody<TPart> {
    const { onDuplicate = 'reject', sessionId, messageId } = options
    const map = new Map<MessagePartId, PositionedMessagePart<TPart>>()
    for (const [id, entry] of items) {
      if (map.has(id)) {
        if (onDuplicate === 'reject') {
          throw new LocalInvariantError(
            'duplicate-part-id',
            formatMessagePartError('Message part IDs must be unique', { sessionId, messageId, partId: id })
          )
        }
        continue
      }
      map.set(id, entry)
    }
    return new MessagePartBody(map)
  }

  static fromParallel<TPart extends CherryMessagePart>(
    parts: readonly TPart[],
    partIds?: readonly string[],
    positions?: ReadonlyMap<string, number>,
    context: { sessionId?: string; messageId?: string } = {}
  ): MessagePartBody<TPart> {
    if (!partIds) return MessagePartBody.fromFreshParts(parts)
    if (partIds.length !== parts.length) {
      throw new LocalInvariantError(
        'part-length-mismatch',
        formatMessagePartError('Message part IDs must parallel its parts', context)
      )
    }
    return MessagePartBody.fromEntries(
      partIds.map((id, index) => [asMessagePartId(id), { payload: parts[index], pos: positions?.get(id) ?? null }]),
      { onDuplicate: 'reject', ...context }
    )
  }

  static isInstance(value: unknown): value is MessagePartBody {
    return value instanceof MessagePartBody
  }

  get size(): number {
    return this.entries.size
  }

  has(id: MessagePartId): boolean {
    return this.entries.has(id)
  }

  get(id: MessagePartId): PositionedMessagePart<TPart> | undefined {
    return this.entries.get(id)
  }

  partIds(): readonly MessagePartId[] {
    return [...this.entries.keys()]
  }

  parts(): readonly TPart[] {
    return [...this.entries.values()].map((entry) => entry.payload)
  }

  positions(): ReadonlyMap<MessagePartId, number> {
    const map = new Map<MessagePartId, number>()
    for (const [id, entry] of this.entries) {
      if (entry.pos !== null) map.set(id, entry.pos)
    }
    return map
  }

  toPartsMap(): ReadonlyMap<MessagePartId, TPart> {
    const map = new Map<MessagePartId, TPart>()
    for (const [id, entry] of this.entries) {
      map.set(id, entry.payload)
    }
    return map
  }

  appendIfAbsent(items: Iterable<MessagePartEntry<TPart>>): MessagePartBody<TPart> {
    const next = new Map(this.entries)
    for (const [id, entry] of items) {
      if (!next.has(id)) next.set(id, entry)
    }
    return new MessagePartBody(next)
  }

  mapParts<TNext extends CherryMessagePart>(
    fn: (part: TPart, id: MessagePartId, index: number) => TNext
  ): MessagePartBody<TNext> {
    const next = new Map<MessagePartId, PositionedMessagePart<TNext>>()
    let index = 0
    for (const [id, entry] of this.entries) {
      next.set(id, { payload: fn(entry.payload, id, index), pos: entry.pos })
      index++
    }
    return new MessagePartBody(next)
  }

  [Symbol.iterator](): IterableIterator<MessagePartEntry<TPart>> {
    return this.entries.entries()
  }
}
