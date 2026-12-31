import * as z from 'zod'

import type { MessageData, MessageRole, MessageSnapshot, MessageStats, MessageStatus } from '@shared/data/types/message'

export const CreateTemporaryTopicSchema = z.strictObject({
  name: z.string().max(200).optional(),
  agentId: z.string().min(1).optional()
})

export type CreateTemporaryTopicInput = z.infer<typeof CreateTemporaryTopicSchema>

export const TemporaryTopicSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  agentId: z.string().min(1).optional(),
  createdAt: z.iso.datetime(),
  lastActivityAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
})

export type TemporaryTopic = z.infer<typeof TemporaryTopicSchema>

export interface AppendTemporaryMessageInput {
  role: MessageRole
  data: MessageData
  status?: MessageStatus
  modelId?: string | null
  messageSnapshot?: MessageSnapshot | null
}

export interface TemporaryMessage {
  id: string
  topicId: string
  role: MessageRole
  data: MessageData
  status: MessageStatus
  modelId: string | null
  messageSnapshot: MessageSnapshot | null
  stats: MessageStats | null
  createdAt: string
  updatedAt: string
}
