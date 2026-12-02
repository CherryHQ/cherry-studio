import type { CherryMessagePart } from './message'

declare const MessagePartIdBrand: unique symbol
declare const AgentReplyIdBrand: unique symbol
declare const NativeSourceIdBrand: unique symbol
declare const ToolCallIdBrand: unique symbol
export declare const MessagePartBodyContractBrand: unique symbol

export type MessagePartId = string & { readonly [MessagePartIdBrand]: never }
export type AgentReplyId = string & { readonly [AgentReplyIdBrand]: never }
export type NativeSourceId = string & { readonly [NativeSourceIdBrand]: never }
export type ToolCallId = string & { readonly [ToolCallIdBrand]: never }

export type PositionedMessagePart<TPart extends CherryMessagePart = CherryMessagePart> = {
  readonly payload: TPart
  readonly pos: number | null
}

export type MessagePartEntry<TPart extends CherryMessagePart = CherryMessagePart> = readonly [
  id: MessagePartId,
  part: PositionedMessagePart<TPart>
]

export type DuplicatePartIdPolicy = 'reject' | 'keep-first'

/**
 * Compile-time-enforced ordered collection of uniquely keyed message parts.
 * `ReadonlyMessagePartBody` exposes only read/iteration capabilities across processes;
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
