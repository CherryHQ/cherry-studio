import path from 'node:path'

import { and, count, desc, eq, inArray, isNotNull, isNull, like, or, type SQL, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessagePartTable, agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { artifactTable } from '@data/db/schemas/artifact'
import { fileEntryTable } from '@data/db/schemas/file'
import type { DbOrTx } from '@data/db/types'
import { isOutsidePath } from '@main/utils/file'
import { REPORT_ARTIFACTS_TOOL_NAME, reportArtifactsInputSchema } from '@shared/ai/builtinTools'
import {
  ARTIFACT_LIST_LIMIT,
  type ArtifactKind,
  type ArtifactList,
  type ListArtifactsQuery
} from '@shared/data/api/schemas/artifacts'
import { FILE_TYPE } from '@shared/types/file'
import { fileTypeMap } from '@shared/utils/file'

import { timestampToISO } from './utils/rowMappers'

export interface ReportedAgentArtifact {
  /** Path relative to the session workspace. */
  path: string
  title: string
  /** Bytes, or null when the path is not a readable file. */
  size: number | null
}

export type ArtifactOwner = { agentId: string }

interface PastAgentReport extends ReportedAgentArtifact {
  sessionId: string
  reportedAt: number
}

const BACKFILL_KEY = 'artifact:past-outputs:v2'
const RELOCATED_PATH_PREFIX = 'artifact:past-outputs:relocated:'

function asPathList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((path): path is string => typeof path === 'string') : []
}

function workspaceRelativePath(workspacePath: string, filePath: string): string | undefined {
  const relativePath = path.relative(workspacePath, path.resolve(workspacePath, filePath))
  return relativePath && !isOutsidePath(relativePath) ? relativePath.split(path.sep).join('/') : undefined
}

const PAGE_EXTENSIONS = ['html', 'htm', 'md', 'markdown', 'mdx']
const MEDIA_TYPES = new Set<string>([FILE_TYPE.IMAGE, FILE_TYPE.AUDIO, FILE_TYPE.VIDEO])
const MEDIA_EXTENSIONS = [
  ...Object.entries(fileTypeMap)
    .filter(([, type]) => MEDIA_TYPES.has(type))
    .map(([extension]) => extension),
  'avif',
  'ico',
  'svg'
]

function getArtifactKind(fileName: SQL): SQL<ArtifactKind> {
  const lowerName = sql`lower(${fileName})`
  const matchesExtension = (extensions: readonly string[]) =>
    sql.join(
      extensions.map((extension) => sql`${lowerName} GLOB ${`*[^/\\].${extension}`}`),
      sql` OR `
    )
  return sql<ArtifactKind>`CASE
    WHEN ${matchesExtension(PAGE_EXTENSIONS)} THEN 'page'
    WHEN ${matchesExtension(MEDIA_EXTENSIONS)} THEN 'media'
    ELSE 'file'
  END`
}

export class ArtifactService {
  private get db() {
    return application.get('DbService').getDb()
  }

  /** Index what an Agent session reported; a path the session already reported is refreshed, not duplicated. */
  recordAgentArtifacts(agentId: string, sessionId: string, artifacts: readonly ReportedAgentArtifact[]): void {
    if (!artifacts.length) return
    const reportedAt = Date.now()
    const changed = application.get('DbService').withWriteTx((tx) => {
      const session = this.getArtifactSession(tx, sessionId)
      if (!session) throw new Error('Artifact session does not exist')
      if (session.agentId !== agentId) return false
      for (const artifact of artifacts) {
        this.upsertAgentArtifactTx(
          tx,
          { agentId, sessionId, workspacePath: session.workspacePath },
          artifact,
          reportedAt
        )
      }
      return true
    })
    if (changed)
      notifyDataApiDataChange([
        { endpoint: '/agents/:agentId/artifacts', kind: 'membership', routeParams: { agentId } }
      ])
  }

  /** Index files generated in an Agent session, owned by that session and agent. */
  recordSessionFiles(sessionId: string, fileEntryIds: readonly string[]): void {
    if (!fileEntryIds.length) return
    const reportedAt = Date.now()
    const agentId = application.get('DbService').withWriteTx((tx) => {
      const session = tx
        .select({ agentId: agentSessionTable.agentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, sessionId))
        .get()
      if (!session?.agentId) return null
      const files = tx
        .select({
          id: fileEntryTable.id,
          name: fileEntryTable.name,
          ext: fileEntryTable.ext,
          size: fileEntryTable.size
        })
        .from(fileEntryTable)
        .where(and(inArray(fileEntryTable.id, [...fileEntryIds]), isNull(fileEntryTable.deletedAt)))
        .all()
      if (!files.length) return null
      tx.insert(artifactTable)
        .values(
          files.map((file) => {
            const title = file.ext ? `${file.name}.${file.ext}` : file.name
            return { agentId: session.agentId!, sessionId, reportedAt, fileEntryId: file.id, title, size: file.size }
          })
        )
        .run()
      return session.agentId
    })
    if (agentId)
      notifyDataApiDataChange([
        { endpoint: '/agents/:agentId/artifacts', kind: 'membership', routeParams: { agentId } }
      ])
  }

  hasBackfilledPastOutputs(): boolean {
    return this.hasBackfilledPastOutputsTx(this.db)
  }

  private hasBackfilledPastOutputsTx(tx: DbOrTx): boolean {
    return Boolean(
      tx.select({ key: appStateTable.key }).from(appStateTable).where(eq(appStateTable.key, BACKFILL_KEY)).get()
    )
  }

  commitPastOutputs(reports: readonly PastAgentReport[]): void {
    const changed = application.get('DbService').withWriteTx((tx) => {
      if (this.hasBackfilledPastOutputsTx(tx)) return false
      for (const report of reports) {
        const session = this.getArtifactSession(tx, report.sessionId)
        if (!session?.agentId) continue
        this.upsertAgentArtifactTx(
          tx,
          { agentId: session.agentId, sessionId: report.sessionId, workspacePath: session.workspacePath },
          report,
          report.reportedAt
        )
      }
      tx.delete(appStateTable)
        .where(like(appStateTable.key, `${RELOCATED_PATH_PREFIX}%`))
        .run()
      tx.insert(appStateTable)
        .values({ key: BACKFILL_KEY, value: { completedAt: Date.now() } })
        .run()
      return true
    })
    if (changed) {
      notifyDataApiDataChange([{ endpoint: '/agents/:agentId/artifacts', kind: 'membership' }])
    }
  }

  private getArtifactSession(tx: DbOrTx, sessionId: string) {
    return tx
      .select({ agentId: agentSessionTable.agentId, workspacePath: agentWorkspaceTable.path })
      .from(agentSessionTable)
      .innerJoin(agentWorkspaceTable, eq(agentWorkspaceTable.id, agentSessionTable.workspaceId))
      .where(eq(agentSessionTable.id, sessionId))
      .get()
  }

  private upsertAgentArtifactTx(
    tx: DbOrTx,
    owner: { agentId: string; sessionId: string; workspacePath: string },
    artifact: ReportedAgentArtifact,
    reportedAt: number
  ): void {
    const relativePath = workspaceRelativePath(owner.workspacePath, artifact.path)
    if (!relativePath) return
    const { agentId, sessionId, workspacePath } = owner
    const values = {
      agentId,
      title: artifact.title,
      size: artifact.size,
      reportedAt
    }
    this.rebaseLegacyArtifactTx(tx, sessionId, path.resolve(workspacePath, relativePath), relativePath)
    tx.insert(artifactTable)
      .values({ sessionId, path: relativePath, ...values })
      .onConflictDoUpdate({
        target: [artifactTable.sessionId, artifactTable.path],
        set: values,
        setWhere: sql`excluded.reported_at >= ${artifactTable.reportedAt}`
      })
      .run()
  }

  /** Convert legacy absolute rows before changing their workspace's base directory. */
  rebaseWorkspaceArtifactsTx(tx: DbOrTx, workspaceId: string, oldPath: string): void {
    const rows = tx
      .select({ sessionId: agentSessionTable.id, path: artifactTable.path })
      .from(artifactTable)
      .innerJoin(agentSessionTable, eq(agentSessionTable.id, artifactTable.sessionId))
      .where(eq(agentSessionTable.workspaceId, workspaceId))
      .all()
    for (const row of rows) {
      if (!row.path || !path.isAbsolute(row.path)) continue
      const relativePath = workspaceRelativePath(oldPath, row.path)
      if (relativePath) this.rebaseLegacyArtifactTx(tx, row.sessionId, row.path, relativePath)
    }
    if (this.hasBackfilledPastOutputsTx(tx)) return
    const key = RELOCATED_PATH_PREFIX + workspaceId
    const prior = tx.select({ value: appStateTable.value }).from(appStateTable).where(eq(appStateTable.key, key)).get()
    const value = [...new Set([...asPathList(prior?.value), oldPath])]
    if (prior) tx.update(appStateTable).set({ value }).where(eq(appStateTable.key, key)).run()
    else tx.insert(appStateTable).values({ key, value }).run()
  }

  private rebaseLegacyArtifactTx(tx: DbOrTx, sessionId: string, absolutePath: string, relativePath: string): void {
    const rows = tx
      .select()
      .from(artifactTable)
      .where(and(eq(artifactTable.sessionId, sessionId), inArray(artifactTable.path, [absolutePath, relativePath])))
      .all()
    const legacy = rows.find((row) => row.path === absolutePath)
    if (!legacy) return
    const relative = rows.find((row) => row.path === relativePath)
    if (relative && relative.reportedAt >= legacy.reportedAt) {
      tx.delete(artifactTable).where(eq(artifactTable.id, legacy.id)).run()
      return
    }
    if (relative) tx.delete(artifactTable).where(eq(artifactTable.id, relative.id)).run()
    tx.update(artifactTable).set({ path: relativePath }).where(eq(artifactTable.id, legacy.id)).run()
  }

  /** Include trashed sources. The list applies visibility so restored sessions retain their outputs. */
  readPastAgentReports(): PastAgentReport[] {
    const relocated = new Map(
      this.db
        .select({ key: appStateTable.key, value: appStateTable.value })
        .from(appStateTable)
        .where(like(appStateTable.key, `${RELOCATED_PATH_PREFIX}%`))
        .all()
        .map(({ key, value }) => [key.slice(RELOCATED_PATH_PREFIX.length), asPathList(value)])
    )
    const part = agentSessionMessagePartTable
    const toolName = sql`CASE WHEN ${part.type} = 'dynamic-tool' THEN ${part.payload} ->> '$.toolName'
      WHEN ${part.type} GLOB 'tool-*' THEN substr(${part.type}, 6) END`
    const calls = this.db
      .select({
        sessionId: agentSessionTable.id,
        workspaceId: agentWorkspaceTable.id,
        workspacePath: agentWorkspaceTable.path,
        input: sql`${part.payload} -> '$.input'`.mapWith((value: string): unknown => JSON.parse(value)),
        createdAt: agentSessionMessageTable.createdAt
      })
      .from(part)
      .innerJoin(agentSessionMessageTable, eq(agentSessionMessageTable.id, part.messageId))
      .innerJoin(agentSessionTable, eq(agentSessionTable.id, agentSessionMessageTable.sessionId))
      .innerJoin(agentWorkspaceTable, eq(agentWorkspaceTable.id, agentSessionTable.workspaceId))
      .where(
        and(
          isNotNull(agentSessionTable.agentId),
          or(eq(toolName, REPORT_ARTIFACTS_TOOL_NAME), sql`${toolName} GLOB ${`*__${REPORT_ARTIFACTS_TOOL_NAME}`}`),
          sql`${part.payload} ->> '$.state' = 'output-available'`
        )
      )
      .all()

    const reports = new Map<string, PastAgentReport>()
    for (const call of calls) {
      const input = reportArtifactsInputSchema.safeParse(call.input)
      if (!input.success) continue
      for (const artifact of input.data.artifacts) {
        const relativePath =
          workspaceRelativePath(call.workspacePath, artifact.path) ??
          relocated
            .get(call.workspaceId)
            ?.map((root) => workspaceRelativePath(root, artifact.path))
            .find(Boolean)
        if (!relativePath) continue
        const key = `${call.sessionId}\n${relativePath}`
        if ((reports.get(key)?.reportedAt ?? -1) > call.createdAt) continue
        reports.set(key, {
          sessionId: call.sessionId,
          path: relativePath,
          title: artifact.description ?? path.posix.basename(relativePath),
          size: null,
          reportedAt: call.createdAt
        })
      }
    }
    return [...reports.values()]
  }

  /** Outputs from the owner's live sessions, newest first, with the totals of every kind. */
  list(owner: ArtifactOwner, query: ListArtifactsQuery = {}): ArtifactList {
    const fileJoin = and(eq(fileEntryTable.id, artifactTable.fileEntryId), eq(fileEntryTable.origin, 'internal'))
    const owned = and(eq(artifactTable.agentId, owner.agentId), eq(agentSessionTable.agentId, owner.agentId))
    // Drop generated-file outputs whose managed file is gone (no FK), while retaining workspace paths.
    const live = and(
      isNull(agentSessionTable.deletedAt),
      or(isNotNull(artifactTable.path), and(isNotNull(fileEntryTable.id), isNull(fileEntryTable.deletedAt)))
    )
    const where = (...extra: (SQL | undefined)[]) => and(owned, live, ...extra)
    const kind = getArtifactKind(
      sql`coalesce(${artifactTable.path}, ${fileEntryTable.name} || '.' || nullif(${fileEntryTable.ext}, ''), ${fileEntryTable.name})`
    )

    const rows = this.db
      .select({
        artifact: artifactTable,
        kind,
        sourceId: agentSessionTable.id,
        sourceName: agentSessionTable.name,
        workspacePath: sql<
          string | null
        >`(SELECT ${agentWorkspaceTable.path} FROM ${agentWorkspaceTable} WHERE ${agentWorkspaceTable.id} = ${agentSessionTable.workspaceId})`
      })
      .from(artifactTable)
      .innerJoin(agentSessionTable, eq(agentSessionTable.id, artifactTable.sessionId))
      .leftJoin(fileEntryTable, fileJoin)
      .where(where(query.kind ? eq(kind, query.kind) : undefined))
      .orderBy(desc(artifactTable.reportedAt), desc(sql`${artifactTable}.rowid`))
      .limit(ARTIFACT_LIST_LIMIT)
      .all()
    const totals = this.db
      .select({ kind, count: count() })
      .from(artifactTable)
      .innerJoin(agentSessionTable, eq(agentSessionTable.id, artifactTable.sessionId))
      .leftJoin(fileEntryTable, fileJoin)
      .where(where())
      .groupBy(kind)
      .all()

    const counts = { all: 0, page: 0, media: 0, file: 0 }
    for (const total of totals) {
      counts[total.kind] = total.count
      counts.all += total.count
    }
    return {
      items: rows.map(({ artifact, kind, sourceId, sourceName, workspacePath }) => ({
        id: artifact.id,
        sourceId,
        sourceName,
        path:
          artifact.path && workspacePath && workspaceRelativePath(workspacePath, artifact.path)
            ? path.resolve(workspacePath, artifact.path)
            : undefined,
        fileEntryId: artifact.fileEntryId ?? undefined,
        title: artifact.title,
        kind,
        size: artifact.size ?? undefined,
        reportedAt: timestampToISO(artifact.reportedAt)
      })),
      counts
    }
  }
}

export const artifactService = new ArtifactService()
