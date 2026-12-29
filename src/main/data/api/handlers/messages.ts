/**
 * Message API Handlers
 *
 * Implements all message-related API endpoints including:
 * - Tree visualization queries
 * - Branch message queries with pagination
 * - Message CRUD operations
 */

import { application } from '@application'
import { messageService } from '@data/services/MessageService'
import { projectMessagePartsForRenderer } from '@main/utils/messageOutputProjection'
import {
  BranchMessagesQuerySchema,
  CreateMessageSchema,
  DeleteBranchQuerySchema,
  DeleteMessageQuerySchema,
  type MessageSchemas,
  PathThroughQuerySchema,
  ReserveBranchSchema,
  UpdateMessageSchema
} from '@shared/data/api/schemas/messages'
import type { HandlersFor } from '@shared/data/api/types'
import { type Message, MessageDataSchema } from '@shared/data/types/message'

function projectChatMessageForRenderer(message: Message): Message {
  const parts = message.data.parts
  if (!parts?.length) return message
  const projected = projectMessagePartsForRenderer(parts, message.topicId, message.id)
  return projected === parts ? message : { ...message, data: { ...message.data, parts: projected } }
}

export const messageHandlers: HandlersFor<MessageSchemas> = {
  '/messages/:id/branch': {
    DELETE: async ({ params, query }) => {
      const q = DeleteBranchQuerySchema.parse(query ?? {})
      return messageService.deleteBranch(params.id, q.topicId)
    }
  },

  '/messages/:id/reply-group': {
    DELETE: async ({ params }) => {
      return messageService.deleteReplyGroup(params.id)
    }
  },

  '/topics/:topicId/tree': {
    GET: async ({ params }) => {
      return messageService.getTree(params.topicId)
    }
  },

  '/topics/:topicId/messages': {
    GET: async ({ params, query }) => {
      const q = BranchMessagesQuerySchema.parse(query ?? {})
      const response = messageService.getBranchMessages(params.topicId, {
        nodeId: q.nodeId,
        cursor: q.cursor,
        limit: q.limit,
        includeSiblings: q.includeSiblings
      })
      return {
        ...response,
        items: response.items.map((item) => ({
          message: projectChatMessageForRenderer(item.message),
          ...(item.siblingsGroup ? { siblingsGroup: item.siblingsGroup.map(projectChatMessageForRenderer) } : {})
        }))
      }
    },

    POST: async ({ params, body }) => {
      const parsed = CreateMessageSchema.parse(body)
      return messageService.create(params.topicId, parsed)
    },

    DELETE: async ({ params }) => {
      const streamManager = application.getExisting('AiStreamManager')
      if (!streamManager) return messageService.clearTopicMessages(params.topicId)
      return streamManager.abortAndClearTopic(params.topicId, () => messageService.clearTopicMessages(params.topicId))
    }
  },

  '/topics/:topicId/path': {
    GET: async ({ params, query }) => {
      const q = PathThroughQuerySchema.parse(query ?? {})
      return messageService.getPathThrough(params.topicId, q.nodeId).map(projectChatMessageForRenderer)
    }
  },

  '/messages/:id': {
    GET: async ({ params }) => {
      return projectChatMessageForRenderer(messageService.getById(params.id))
    },

    PATCH: async ({ params, body }) => {
      const parsed = UpdateMessageSchema.parse(body)
      return projectChatMessageForRenderer(messageService.update(params.id, parsed))
    },

    DELETE: async ({ params, query }) => {
      const q = DeleteMessageQuerySchema.parse(query ?? {})
      const cascade = q.cascade ?? false
      const activeNodeStrategy = q.activeNodeStrategy ?? 'parent'
      return messageService.delete(params.id, cascade, activeNodeStrategy, q.awaitingInputOnly ?? false)
    }
  },

  '/messages/:id/siblings': {
    POST: async ({ params, body }) => {
      const parsed = MessageDataSchema.parse(body)
      return messageService.createSibling(params.id, parsed)
    }
  },

  '/messages/:id/branches': {
    POST: async ({ params, body }) => {
      const parsed = ReserveBranchSchema.parse(body)
      return messageService.reserveBranch(params.id, parsed.activate ?? true)
    }
  }
}
