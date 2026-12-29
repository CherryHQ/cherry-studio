import type { TopicSettings } from '@shared/data/types/topic'

import type { Message } from './newMessage'

export enum TopicType {
  Chat = 'chat',
  Session = 'session'
}

export type Topic = {
  id: string
  type?: TopicType
  /**
   * Last-used assistant id. `undefined` means the topic has no associated
   * assistant (e.g. a first-launch temp topic, or a topic created before any
   * assistant was selected). Renderer code must NOT substitute a sentinel —
   * callers should branch on `undefined` and fall back to UI defaults.
   */
  assistantId: string | undefined
  groupId?: string
  name: string
  lastActivityAt: string
  createdAt: string
  updatedAt: string
  /**
   * Active node id in the message tree. `undefined` means no conversation has
   * started (only the virtual root exists) — the authoritative "empty topic"
   * signal. The first real message points this at a node; the virtual root can
   * never be the active node.
   */
  activeNodeId?: string
  orderKey?: string
  traceId?: string
  messages: Message[]
  pinned?: boolean
  settings?: TopicSettings
  isNameManuallyEdited?: boolean
}
