import { and, asc, eq } from 'drizzle-orm'

import { application } from '@application'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import {
  type PluginComponentKind,
  type PluginComponentRow,
  pluginComponentTable
} from '@data/db/schemas/pluginComponent'
import type { DbOrTx } from '@data/db/types'

export interface UpsertPluginComponentInput {
  readonly pluginId: string
  readonly kind: PluginComponentKind
  readonly componentKey: string
  readonly targetId: string
  readonly relativePath?: string | null
}

/**
 * Normalize and contain a plugin-relative POSIX path (`'.'`, `'skills/review'`, `'server'`).
 * Returns `null` when absent and throws if the value is empty, absolute, or traverses upward.
 */
export function normalizeComponentRelativePath(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (!trimmed || pathIsAbsoluteLike(trimmed)) {
    throw new Error(`Invalid plugin component relative path: ${raw}`)
  }
  let stripped = trimmed
  while (stripped.startsWith('./')) {
    stripped = stripped.slice(2)
  }
  const normalized = normalizePosix(stripped || '.')
  if (!normalized || pathIsAbsoluteLike(normalized) || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Plugin component path escapes package root: ${raw}`)
  }
  return normalized
}

function pathIsAbsoluteLike(value: string): boolean {
  return value.startsWith('/') || /^[a-zA-Z]:/.test(value)
}

function normalizePosix(input: string): string {
  const parts: string[] = []
  for (const segment of input.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0 || parts[parts.length - 1] === '..') {
        parts.push('..')
      } else {
        parts.pop()
      }
      continue
    }
    parts.push(segment)
  }
  return parts.length === 0 ? '.' : parts.join('/')
}

/**
 * Pure synchronous SQLite CRUD for `plugin_component`.
 *
 * Maintains the single polymorphic anchor mapping `(plugin_id, kind, component_key)` to
 * domain target rows (`skill`, `mcp`, `mini_app`) inside caller-owned write transactions.
 */
export class PluginComponentService {
  private get db() {
    return application.get('DbService').getDb()
  }

  getByPluginAndKey(pluginId: string, kind: PluginComponentKind, componentKey: string): PluginComponentRow | null {
    return this.getByPluginAndKeyTx(this.db, pluginId, kind, componentKey)
  }

  getByPluginAndKeyTx(
    tx: DbOrTx,
    pluginId: string,
    kind: PluginComponentKind,
    componentKey: string
  ): PluginComponentRow | null {
    const [row] = tx
      .select()
      .from(pluginComponentTable)
      .where(
        and(
          eq(pluginComponentTable.pluginId, pluginId),
          eq(pluginComponentTable.kind, kind),
          eq(pluginComponentTable.componentKey, componentKey)
        )
      )
      .limit(1)
      .all()
    return row ?? null
  }

  getByTarget(kind: PluginComponentKind, targetId: string): PluginComponentRow | null {
    return this.getByTargetTx(this.db, kind, targetId)
  }

  getByTargetTx(tx: DbOrTx, kind: PluginComponentKind, targetId: string): PluginComponentRow | null {
    const [row] = tx
      .select()
      .from(pluginComponentTable)
      .where(and(eq(pluginComponentTable.kind, kind), eq(pluginComponentTable.targetId, targetId)))
      .limit(1)
      .all()
    return row ?? null
  }

  listAll(): PluginComponentRow[] {
    return this.db
      .select()
      .from(pluginComponentTable)
      .orderBy(
        asc(pluginComponentTable.pluginId),
        asc(pluginComponentTable.kind),
        asc(pluginComponentTable.createdAt),
        asc(pluginComponentTable.id)
      )
      .all()
  }

  listByPlugin(pluginId: string): PluginComponentRow[] {
    return this.listByPluginTx(this.db, pluginId)
  }

  listByPluginTx(tx: DbOrTx, pluginId: string): PluginComponentRow[] {
    return tx
      .select()
      .from(pluginComponentTable)
      .where(eq(pluginComponentTable.pluginId, pluginId))
      .orderBy(asc(pluginComponentTable.kind), asc(pluginComponentTable.createdAt), asc(pluginComponentTable.id))
      .all()
  }

  listByPluginAndKind(pluginId: string, kind: PluginComponentKind): PluginComponentRow[] {
    return this.listByPluginAndKindTx(this.db, pluginId, kind)
  }

  listByPluginAndKindTx(tx: DbOrTx, pluginId: string, kind: PluginComponentKind): PluginComponentRow[] {
    return tx
      .select()
      .from(pluginComponentTable)
      .where(and(eq(pluginComponentTable.pluginId, pluginId), eq(pluginComponentTable.kind, kind)))
      .orderBy(asc(pluginComponentTable.createdAt), asc(pluginComponentTable.id))
      .all()
  }

  /**
   * Upsert one component anchor while preserving uniqueness across both `(kind, targetId)`
   * and `(pluginId, kind, componentKey)` (e.g. when a component key changes in place).
   */
  upsertTx(tx: DbOrTx, input: UpsertPluginComponentInput): PluginComponentRow {
    const relativePath = normalizeComponentRelativePath(input.relativePath)
    const existingByTarget = this.getByTargetTx(tx, input.kind, input.targetId)
    const existingByKey = this.getByPluginAndKeyTx(tx, input.pluginId, input.kind, input.componentKey)

    if (existingByKey && (!existingByTarget || existingByKey.id !== existingByTarget.id)) {
      tx.delete(pluginComponentTable).where(eq(pluginComponentTable.id, existingByKey.id)).run()
    }

    if (existingByTarget) {
      const [updated] = tx
        .update(pluginComponentTable)
        .set({
          pluginId: input.pluginId,
          componentKey: input.componentKey,
          relativePath,
          updatedAt: Date.now()
        })
        .where(eq(pluginComponentTable.id, existingByTarget.id))
        .returning()
        .all()
      if (!updated) throw new Error(`Failed to update plugin_component row: ${existingByTarget.id}`)
      return updated
    }

    const enabled =
      input.kind === 'mcp'
        ? tx
            .select({ enabled: mcpServerTable.isActive })
            .from(mcpServerTable)
            .where(eq(mcpServerTable.id, input.targetId))
            .get()?.enabled
        : input.kind === 'skill'
          ? tx
              .select({ enabled: agentGlobalSkillTable.isEnabled })
              .from(agentGlobalSkillTable)
              .where(eq(agentGlobalSkillTable.id, input.targetId))
              .get()?.enabled
          : undefined
    const [inserted] = tx
      .insert(pluginComponentTable)
      .values({
        enabled,
        pluginId: input.pluginId,
        kind: input.kind,
        componentKey: input.componentKey,
        targetId: input.targetId,
        relativePath
      })
      .returning()
      .all()
    if (!inserted) {
      throw new Error(`Failed to insert plugin_component row: ${input.pluginId}/${input.kind}/${input.componentKey}`)
    }
    return inserted
  }

  /**
   * Synchronize all component anchors for `(pluginId, kind)` inside the caller's write tx.
   * Deletes stale anchors first so renamed component keys never trip unique constraints.
   */
  syncKindTx(
    tx: DbOrTx,
    pluginId: string,
    kind: PluginComponentKind,
    entries: ReadonlyArray<Omit<UpsertPluginComponentInput, 'pluginId' | 'kind'>>
  ): PluginComponentRow[] {
    const desiredTargetIds = new Set(entries.map((entry) => entry.targetId))
    const existing = this.listByPluginAndKindTx(tx, pluginId, kind)

    for (const stale of existing) {
      if (stale.targetId === null || !desiredTargetIds.has(stale.targetId)) {
        tx.delete(pluginComponentTable).where(eq(pluginComponentTable.id, stale.id)).run()
      }
    }

    return entries.map((entry) =>
      this.upsertTx(tx, {
        pluginId,
        kind,
        componentKey: entry.componentKey,
        targetId: entry.targetId,
        relativePath: entry.relativePath
      })
    )
  }

  setEnabledByIdTx(tx: DbOrTx, id: string, enabled: boolean) {
    return tx.update(pluginComponentTable).set({ enabled }).where(eq(pluginComponentTable.id, id)).run().changes > 0
  }

  setEnabledByTargetTx(tx: DbOrTx, kind: PluginComponentKind, targetId: string, enabled: boolean) {
    return (
      tx
        .update(pluginComponentTable)
        .set({ enabled })
        .where(and(eq(pluginComponentTable.kind, kind), eq(pluginComponentTable.targetId, targetId)))
        .run().changes > 0
    )
  }

  deleteByTargetTx(tx: DbOrTx, kind: PluginComponentKind, targetId: string): void {
    tx.delete(pluginComponentTable)
      .where(and(eq(pluginComponentTable.kind, kind), eq(pluginComponentTable.targetId, targetId)))
      .run()
  }

  deleteByPluginAndKindTx(tx: DbOrTx, pluginId: string, kind: PluginComponentKind): void {
    tx.delete(pluginComponentTable)
      .where(and(eq(pluginComponentTable.pluginId, pluginId), eq(pluginComponentTable.kind, kind)))
      .run()
  }
}

export const pluginComponentService = new PluginComponentService()
