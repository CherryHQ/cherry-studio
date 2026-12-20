/**
 * Knowledge API Handlers
 *
 * Implements the SQLite-backed knowledge endpoints:
 * - Knowledge base list/detail reads
 * - Knowledge base metadata/config updates
 * - Knowledge item reads within a base or by item id
 *
 * DataApi only exposes operations that are satisfied by the database layer.
 * Runtime/index mutations that create, delete, restore, or reindex vector-store
 * artifacts are coordinated by `KnowledgeService` instead.
 */

import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { SUPPORTED_LANGUAGES, t } from '@main/i18n'
import type { KnowledgeSchemas } from '@shared/data/api/schemas/knowledges'
import {
  ListKnowledgeBasesQuerySchema,
  ListKnowledgeItemsQuerySchema,
  ReorderKnowledgeBaseSchema,
  UpdateKnowledgeBaseSchema
} from '@shared/data/api/schemas/knowledges'
import type { HandlersFor } from '@shared/data/api/types'
import type { KnowledgeItem } from '@shared/data/types/knowledge'

// Stored conflict messages end with the target path in every shipped locale.
const knowledgeFileConflictPrefixes = SUPPORTED_LANGUAGES.map((language) =>
  t('knowledge.file.already_exists', { path: '' }, language)
)

function localizeKnowledgeFileConflict(item: KnowledgeItem): KnowledgeItem {
  const { status, error } = item
  if (status !== 'failed' || !error) return item

  const prefix = knowledgeFileConflictPrefixes.find((prefix) => error.startsWith(prefix))
  if (!prefix || error.length === prefix.length) return item

  return { ...item, error: t('knowledge.file.already_exists', { path: error.slice(prefix.length) }) }
}

export const knowledgeHandlers: HandlersFor<KnowledgeSchemas> = {
  '/knowledge-bases': {
    GET: async ({ query }) => {
      const parsed = ListKnowledgeBasesQuerySchema.parse(query ?? {})
      return knowledgeBaseService.listCursor(parsed)
    }
  },

  '/knowledge-bases/:id': {
    GET: async ({ params }) => {
      return knowledgeBaseService.getById(params.id)
    },
    PATCH: async ({ params, body }) => {
      const parsed = UpdateKnowledgeBaseSchema.parse(body)
      return knowledgeBaseService.update(params.id, parsed)
    }
  },

  '/knowledge-bases/:id/order': {
    PATCH: async ({ params, body }) => {
      knowledgeBaseService.reorder(params.id, ReorderKnowledgeBaseSchema.parse(body))
    }
  },

  '/knowledge-bases/:id/items': {
    GET: async ({ params, query }) => {
      const parsed = ListKnowledgeItemsQuerySchema.parse(query ?? {})
      const result = knowledgeItemService.list(params.id, parsed)
      return { ...result, items: result.items.map(localizeKnowledgeFileConflict) }
    }
  },

  '/knowledge-items/:id': {
    GET: async ({ params }) => {
      return localizeKnowledgeFileConflict(knowledgeItemService.getById(params.id))
    }
  }
}
