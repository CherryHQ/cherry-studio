import { eq, inArray, sql } from 'drizzle-orm'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderBindingTable, agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { assistantTable } from '@data/db/schemas/assistant'
import { fileEntryTable } from '@data/db/schemas/file'
import { paintingTable } from '@data/db/schemas/painting'
import { topicTable } from '@data/db/schemas/topic'
import { resolveLocalAgentDisplayName } from '@shared/ai/localAgent'
import type { ArchiveDomain, ArchiveEntry } from '@shared/data/api/schemas/archives'
import type { CursorPaginationResponse } from '@shared/data/api/types'

import { asNumericKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'

type ArchiveRow = Omit<ArchiveEntry, 'parentName'>

export function listArchives(query: {
  domain?: ArchiveDomain
  cursor?: string
  limit: number
}): CursorPaginationResponse<ArchiveEntry> {
  const db = application.get('DbService').getDb()
  const cursor = decodeListCursor(query.cursor, asNumericKey, 'archives')
  const ordering = keysetOrdering(sql`"deletedAt"`, sql`"id"`, { major: 'desc', tie: 'asc' })
  const arms: Record<ArchiveDomain, ReturnType<typeof sql>> = {
    topics: sql`
      SELECT 'topics:' || id AS id, id AS entityId, 'topics' AS domain, name, deleted_at AS deletedAt
      FROM ${topicTable} WHERE deleted_at IS NOT NULL
    `,
    assistants: sql`
      SELECT 'assistants:' || id AS id, id AS entityId, 'assistants' AS domain, name, deleted_at AS deletedAt
      FROM ${assistantTable} WHERE deleted_at IS NOT NULL
    `,
    agents: sql`
      SELECT 'agents:' || id AS id, id AS entityId, 'agents' AS domain, name, deleted_at AS deletedAt
      FROM ${agentTable} WHERE deleted_at IS NOT NULL
    `,
    sessions: sql`
      SELECT 'sessions:' || id AS id, id AS entityId, 'sessions' AS domain, name, deleted_at AS deletedAt
      FROM ${agentSessionTable} WHERE deleted_at IS NOT NULL AND type = 'conversation'
    `,
    paintings: sql`
      SELECT 'paintings:' || id AS id, id AS entityId, 'paintings' AS domain, prompt AS name, deleted_at AS deletedAt
      FROM ${paintingTable} WHERE deleted_at IS NOT NULL
    `,
    files: sql`
      SELECT 'files:' || id AS id, id AS entityId, 'files' AS domain, CASE WHEN ext IS NOT NULL AND ext != '' THEN name || '.' || ext ELSE name END AS name, deleted_at AS deletedAt
      FROM ${fileEntryTable} WHERE deleted_at IS NOT NULL AND origin = 'internal'
    `
  }
  const sourceQuery = query.domain ? arms[query.domain] : sql.join(Object.values(arms), sql` UNION ALL `)
  const rows = db.all<ArchiveRow>(sql`
    SELECT * FROM (
      ${sourceQuery}
    ) WHERE ${cursor ? sql`(${ordering.where(cursor)})` : sql`1 = 1`}
    ORDER BY ${sql.join(ordering.orderBy, sql`, `)} LIMIT ${query.limit + 1}
  `)
  const page = rows.slice(0, query.limit)
  const parentNames = fetchParentNames(page)
  const agentPresetIds = fetchAgentPresetIds(page)
  const items: ArchiveEntry[] = page.map((row) => ({
    ...row,
    name: row.domain === 'agents' ? resolveLocalAgentDisplayName(agentPresetIds.get(row.entityId), row.name) : row.name,
    parentName: parentNames.get(row.id) ?? null
  }))
  const last = items.at(-1)
  return {
    items,
    nextCursor: rows.length > query.limit && last ? encodeCursor(last.deletedAt, last.id) : undefined
  }
}

function fetchAgentPresetIds(rows: ArchiveRow[]): Map<string, string | undefined> {
  const agentIds = rows.filter((row) => row.domain === 'agents').map((row) => row.entityId)
  if (!agentIds.length) return new Map()

  const db = application.get('DbService').getDb()
  const bindings = db
    .select({ agentId: agentProviderBindingTable.agentId, presetId: agentProviderTable.presetId })
    .from(agentProviderBindingTable)
    .innerJoin(agentProviderTable, eq(agentProviderBindingTable.providerId, agentProviderTable.id))
    .where(inArray(agentProviderBindingTable.agentId, agentIds))
    .all()
  return new Map(bindings.map(({ agentId, presetId }) => [agentId, presetId ?? undefined]))
}

/** Resolve owning assistant/agent names for a page of entries; a purged owner yields null. */
function fetchParentNames(rows: ArchiveRow[]): Map<string, string | null> {
  const db = application.get('DbService').getDb()
  const parentNames = new Map<string, string | null>()
  const sessionIds = rows.filter((row) => row.domain === 'sessions').map((row) => row.entityId)
  const topicIds = rows.filter((row) => row.domain === 'topics').map((row) => row.entityId)

  if (sessionIds.length > 0) {
    const sessionRows = db
      .select({ id: agentSessionTable.id, parentName: agentTable.name })
      .from(agentSessionTable)
      .leftJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
      .where(inArray(agentSessionTable.id, sessionIds))
      .all()
    for (const row of sessionRows) {
      parentNames.set(`sessions:${row.id}`, row.parentName)
    }
  }

  if (topicIds.length > 0) {
    const topicRows = db
      .select({ id: topicTable.id, parentName: assistantTable.name })
      .from(topicTable)
      .leftJoin(assistantTable, eq(assistantTable.id, topicTable.assistantId))
      .where(inArray(topicTable.id, topicIds))
      .all()
    for (const row of topicRows) {
      parentNames.set(`topics:${row.id}`, row.parentName)
    }
  }

  return parentNames
}
