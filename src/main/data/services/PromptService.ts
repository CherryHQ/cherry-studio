/**
 * Prompt Service - handles global prompt snippet CRUD and ordering.
 *
 * Callers never touch `orderKey` directly.
 */

import { asc, eq, inArray, or, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { promptTable } from '@data/db/schemas/prompt'
import type { DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { CreatePromptDto, ListPromptsQuery, UpdatePromptDto } from '@shared/data/api/schemas/prompts'
import type { Prompt } from '@shared/data/types/prompt'
import { PromptContentSchema, PromptTitleSchema } from '@shared/data/types/prompt'

import { applyMoves, insertManyWithOrderKey, insertWithOrderKey } from './utils/orderKey'
import { nullsToUndefined, timestampToISO } from './utils/rowMappers'

const logger = loggerService.withContext('DataApi:PromptService')

function rowToPrompt(row: typeof promptTable.$inferSelect): Prompt {
  const clean = nullsToUndefined(row)
  return {
    ...clean,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

/**
 * Extract any `before`/`after` id referenced by a set of anchors. Reorder
 * callers feed these into the existence pre-check so that a missing anchor
 * surfaces as `NOT_FOUND` from the handler, not a 500 from `applyMoves`.
 */
function collectAnchorIds(anchors: OrderRequest[]): string[] {
  const ids: string[] = []
  for (const anchor of anchors) {
    if ('before' in anchor) ids.push(anchor.before)
    if ('after' in anchor) ids.push(anchor.after)
  }
  return ids
}

export class PromptService {
  private get db() {
    return application.get('DbService').getDb()
  }

  list(query: ListPromptsQuery = {}): Prompt[] {
    // Canonical API order follows the persisted fractional order keys.
    const whereClause = query.search
      ? (() => {
          const pattern = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`
          const titleMatch = sql`${promptTable.title} LIKE ${pattern} ESCAPE '\\'`
          const contentMatch = sql`${promptTable.content} LIKE ${pattern} ESCAPE '\\'`
          return or(titleMatch, contentMatch)
        })()
      : undefined
    const rows = this.db.select().from(promptTable).where(whereClause).orderBy(asc(promptTable.orderKey)).all()
    return rows.map(rowToPrompt)
  }

  getById(id: string): Prompt {
    const [row] = this.db.select().from(promptTable).where(eq(promptTable.id, id)).limit(1).all()
    if (!row) {
      throw DataApiErrorFactory.notFound('Prompt', id)
    }
    return rowToPrompt(row)
  }

  create(dto: CreatePromptDto): Prompt {
    const prompt = application.get('DbService').withWriteTx((tx) => {
      const inserted = insertWithOrderKey(
        tx,
        promptTable,
        {
          title: dto.title,
          content: dto.content
        },
        { pkColumn: promptTable.id }
      )
      const row = inserted as typeof promptTable.$inferSelect
      logger.info('Created prompt', { id: row.id })
      return rowToPrompt(row)
    })
    notifyDataApiDataChange([
      { endpoint: '/prompts', kind: 'membership', entityIds: [prompt.id] },
      { endpoint: '/prompts/:id', entityIds: [prompt.id] }
    ])
    return prompt
  }

  createManyTx(
    tx: Pick<DbType, 'insert' | 'select'>,
    phrases: ReadonlyArray<{ title: string; content: string }>
  ): string[] {
    if (phrases.length === 0) return []
    const promptValues = phrases.map((phrase) => ({
      title: PromptTitleSchema.parse(phrase.title),
      content: PromptContentSchema.parse(phrase.content)
    }))
    const prompts = insertManyWithOrderKey(tx, promptTable, promptValues, { pkColumn: promptTable.id }) as Array<
      typeof promptTable.$inferSelect
    >
    return prompts.map((prompt) => prompt.id)
  }

  notifyCreated(promptIds: readonly string[]): void {
    if (promptIds.length === 0) return
    notifyDataApiDataChange([{ endpoint: '/prompts', kind: 'membership', entityIds: [...promptIds] }])
  }

  update(id: string, dto: UpdatePromptDto): Prompt {
    const prompt = application.get('DbService').withWriteTx((tx) => {
      const updates: Partial<typeof promptTable.$inferInsert> = {}
      if (dto.title !== undefined) updates.title = dto.title
      if (dto.content !== undefined) updates.content = dto.content

      const [row] = tx.update(promptTable).set(updates).where(eq(promptTable.id, id)).returning().all()
      if (!row) {
        throw DataApiErrorFactory.notFound('Prompt', id)
      }

      logger.info('Updated prompt', { id, changes: Object.keys(dto) })
      return rowToPrompt(row)
    })
    notifyDataApiDataChange([
      { endpoint: '/prompts', kind: 'projection', entityIds: [id] },
      { endpoint: '/prompts', kind: 'membership', entityIds: [id] },
      { endpoint: '/prompts/:id', entityIds: [id] }
    ])
    return prompt
  }

  /** Move a single prompt relative to an anchor. */
  reorder(id: string, anchor: OrderRequest): void {
    application.get('DbService').withWriteTx((tx) => {
      this.assertPromptsExistTx(tx, [id, ...collectAnchorIds([anchor])])
      applyMoves(tx, promptTable, [{ id, anchor }], { pkColumn: promptTable.id })
    })
    notifyDataApiDataChange([{ endpoint: '/prompts', kind: 'order', dimension: 'orderKey', entityIds: [id] }])
  }

  /** Apply a batch of moves atomically. */
  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    application.get('DbService').withWriteTx((tx) => {
      this.assertPromptsExistTx(tx, [...moves.map((m) => m.id), ...collectAnchorIds(moves.map((m) => m.anchor))])
      applyMoves(tx, promptTable, moves, { pkColumn: promptTable.id })
    })
    notifyDataApiDataChange([
      { endpoint: '/prompts', kind: 'order', dimension: 'orderKey', entityIds: moves.map((move) => move.id) }
    ])
  }

  /** Pre-check that every id in a reorder exists; convert to NOT_FOUND otherwise. */
  private assertPromptsExistTx(tx: Pick<DbType, 'select'>, ids: string[]): void {
    const uniqueIds = Array.from(new Set(ids))
    const rows = tx
      .select({ id: promptTable.id })
      .from(promptTable)
      .where(inArray(promptTable.id, uniqueIds))
      .all() as Array<{ id: string }>
    if (rows.length === uniqueIds.length) return
    const found = new Set(rows.map((r) => r.id))
    const missing = uniqueIds.find((id) => !found.has(id)) ?? uniqueIds[0]
    throw DataApiErrorFactory.notFound('Prompt', missing)
  }

  delete(id: string): void {
    const result = this.db.delete(promptTable).where(eq(promptTable.id, id)).run()
    if (result.changes === 0) {
      throw DataApiErrorFactory.notFound('Prompt', id)
    }
    logger.info('Deleted prompt', { id })
    notifyDataApiDataChange([
      { endpoint: '/prompts', kind: 'membership', entityIds: [id] },
      { endpoint: '/prompts/:id', entityIds: [id] }
    ])
  }
}

export const promptService = new PromptService()
