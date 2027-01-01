/**
 * Group API Handlers
 *
 * Implements all group-related API endpoints:
 * - Group CRUD operations
 * - Scoped reorder endpoints (single + batch)
 *
 * All input validation happens here at the system boundary — handlers do not
 * perform row lookups or scope inference, those responsibilities belong to
 * `GroupService`.
 */

import { groupService } from '@data/services/GroupService'
import { OrderBatchRequestSchema, OrderRequestSchema } from '@shared/data/api/schemas/_endpointHelpers'
import type { GroupSchemas } from '@shared/data/api/schemas/groups'
import {
  CreateGroupSchema,
  GroupIdSchema,
  ListGroupsQuerySchema,
  RestoreGroupSchema,
  UpdateGroupSchema
} from '@shared/data/api/schemas/groups'
import type { HandlersFor } from '@shared/data/api/types'

export const groupHandlers: HandlersFor<GroupSchemas> = {
  '/groups': {
    GET: async ({ query }) => {
      const parsed = ListGroupsQuerySchema.parse(query)
      return groupService.listByEntityType(parsed.entityType)
    },

    POST: async ({ body }) => {
      const parsed = CreateGroupSchema.parse(body)
      return groupService.create(parsed)
    }
  },

  '/groups/:id': {
    GET: async ({ params }) => {
      const id = GroupIdSchema.parse(params.id)
      return groupService.getById(id)
    },

    PATCH: async ({ params, body }) => {
      const id = GroupIdSchema.parse(params.id)
      const parsed = UpdateGroupSchema.parse(body)
      return groupService.update(id, parsed)
    },

    DELETE: async ({ params }) => {
      const id = GroupIdSchema.parse(params.id)
      groupService.delete(id)
      return undefined
    }
  },

  '/groups/recovery': {
    GET: async () => groupService.listGroupRecoveries()
  },

  '/groups/:id/recovery': {
    GET: async ({ params }) => groupService.getGroupRecovery(GroupIdSchema.parse(params.id)),
    POST: async ({ params, body }) => {
      groupService.restoreGroup(GroupIdSchema.parse(params.id), RestoreGroupSchema.parse(body))
    }
  },

  '/groups/:id/order': {
    PATCH: async ({ params, body }) => {
      const id = GroupIdSchema.parse(params.id)
      const anchor = OrderRequestSchema.parse(body)
      groupService.reorder(id, anchor)
      return undefined
    }
  },

  '/groups/order:batch': {
    PATCH: async ({ body }) => {
      const parsed = OrderBatchRequestSchema.parse(body)
      groupService.reorderBatch(parsed.moves)
      return undefined
    }
  }
}
