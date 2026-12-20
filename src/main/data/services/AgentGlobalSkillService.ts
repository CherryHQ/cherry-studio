import { and, asc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import {
  type AgentGlobalSkillRow,
  agentGlobalSkillTable,
  type InsertAgentGlobalSkillRow
} from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { type PluginRow, pluginTable } from '@data/db/schemas/plugin'
import { type PluginComponentRow, pluginComponentTable } from '@data/db/schemas/pluginComponent'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { registerDataService } from '@data/services/dataServiceRegistry'
import { bundledSkillTarget, pluginComponentService } from '@data/services/PluginComponentService'
import { timestampToISO } from '@data/services/utils/rowMappers'
import {
  allowsBuiltinSkill,
  builtinAgentPlugins,
  builtinSkillOwner,
  isSkillDisabled,
  isBuiltinEnabled
} from '@main/services/plugins/builtinAgentPlugins'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentEntity, AgentSkillUpdateDto } from '@shared/data/api/schemas/agents'
import {
  type InstalledSkill,
  type ListSkillsQuery,
  SKILL_LIST_MEMBERSHIP_DIMENSIONS
} from '@shared/data/api/schemas/skills'

function isBuiltinPluginTx(tx: DbOrTx, id: string) {
  return (
    tx.select({ source: pluginTable.source }).from(pluginTable).where(eq(pluginTable.id, id)).get()?.source ===
    'builtin'
  )
}

/**
 * DataApi service for the `agent_global_skill` and `agent_skill` join tables.
 *
 * Pure DB CRUD — no filesystem, HTTP, or symlink work. The workflow service
 * `services/skills/SkillService` builds on top of this for install /
 * uninstall / toggle, owning all FS-side effects.
 */
export class AgentGlobalSkillService {
  private get db() {
    return application.get('DbService').getDb()
  }

  private selectWithComponent(dbOrTx: DbOrTx) {
    return dbOrTx
      .select({
        skill: agentGlobalSkillTable,
        component: pluginComponentTable,
        plugin: pluginTable
      })
      .from(agentGlobalSkillTable)
      .leftJoin(
        pluginComponentTable,
        and(eq(pluginComponentTable.kind, 'skill'), eq(pluginComponentTable.targetId, agentGlobalSkillTable.id))
      )
      .leftJoin(
        pluginTable,
        eq(pluginTable.id, sql`coalesce(${pluginComponentTable.pluginId}, ${agentGlobalSkillTable.sourcePluginId})`)
      )
  }

  getById(id: string): InstalledSkill | null {
    return this.getByIdTx(this.db, id)
  }

  getByIdTx(tx: DbOrTx, id: string): InstalledSkill | null {
    const rows = this.selectWithComponent(tx).where(eq(agentGlobalSkillTable.id, id)).limit(1).all()
    if (!rows[0]) return null
    return this.rowToInstalledSkill(rows[0].skill, rows[0].component, rows[0].plugin)
  }

  getByFolderName(folderName: string): InstalledSkill | null {
    const rows = this.selectWithComponent(this.db)
      .where(eq(agentGlobalSkillTable.folderName, folderName))
      .limit(1)
      .all()
    if (!rows[0]) return null
    return this.rowToInstalledSkill(rows[0].skill, rows[0].component, rows[0].plugin)
  }

  /**
   * List skills with optional search + per-agent `isEnabled` projection.
   *
   * Without an agent, every installed skill is returned for the global
   * settings catalog and `isEnabled` is false. With `query.agentId`, globally
   * disabled skills are excluded from the Agent capability catalog; remaining
   * rows project the `agent_skill` preference (with builtins enabled by default).
   */
  list(
    query: ListSkillsQuery = {},
    resolveHostTools?: (agent: AgentEntity) => readonly string[] | undefined
  ): InstalledSkill[] {
    const conditions: SQL[] = []

    const agent = query.agentId ? agentService.getAgent(query.agentId) : undefined
    if (query.agentId) {
      if (!agent) throw DataApiErrorFactory.notFound('Agent', query.agentId)
      conditions.push(sql`coalesce(${pluginComponentTable.enabled},${agentGlobalSkillTable.isEnabled}) = 1`)
      const pluginEnabledClause = or(isNull(pluginTable.id), eq(pluginTable.enabled, true))
      if (pluginEnabledClause) conditions.push(pluginEnabledClause)
    }

    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`
      const nameMatch = sql`${agentGlobalSkillTable.name} LIKE ${pattern} ESCAPE '\\'`
      const descMatch = sql`${agentGlobalSkillTable.description} LIKE ${pattern} ESCAPE '\\'`
      const searchClause = or(nameMatch, descMatch)
      if (searchClause) conditions.push(searchClause)
    }

    const baseQuery = this.selectWithComponent(this.db)
    const rows =
      conditions.length > 0
        ? baseQuery
            .where(and(...conditions))
            .orderBy(asc(agentGlobalSkillTable.createdAt))
            .all()
        : baseQuery.orderBy(asc(agentGlobalSkillTable.createdAt)).all()
    const skills = rows.map((row) => this.rowToInstalledSkill(row.skill, row.component, row.plugin))
    if (!query.agentId) return skills

    const enabledMap = this.loadEnabledMap(query.agentId)
    const hostTools = agent ? resolveHostTools?.(agent) : undefined
    const isLocalAgent = agent?.type === 'local'
    return skills
      .filter((skill) => skill.isGlobalEnabled && allowsBuiltinSkill(skill, agent?.disabledTools, hostTools))
      .map((s) => ({
        ...s,
        isEnabled: enabledMap.get(s.id) ?? (isLocalAgent || s.source === 'builtin')
      }))
  }

  /** Every row from `agent_global_skill`, ordered by createdAt. Used to seed new agents with builtins. */
  listAll(): InstalledSkill[] {
    const rows = this.selectWithComponent(this.db).orderBy(asc(agentGlobalSkillTable.createdAt)).all()
    return rows.map((row) => this.rowToInstalledSkill(row.skill, row.component, row.plugin))
  }

  listBySourcePluginId(sourcePluginId: string): InstalledSkill[] {
    const builtin = builtinAgentPlugins.find((plugin) => plugin.id === sourcePluginId)
    if (builtin && !builtinPluginService.isShadowed(sourcePluginId)) {
      if (!builtin.skills.length) return []
      const rows = this.selectWithComponent(this.db)
        .where(
          and(
            eq(agentGlobalSkillTable.source, 'builtin'),
            inArray(sql`lower(${agentGlobalSkillTable.folderName})`, [...builtin.skills])
          )
        )
        .all()
      return rows
        .map((row) => this.rowToInstalledSkill(row.skill, row.component, row.plugin))
        .filter((skill) => skill.sourcePluginId === sourcePluginId)
    }
    const targetIds = pluginComponentService.listByPluginAndKind(sourcePluginId, 'skill').map((c) => c.targetId)
    const predicate =
      targetIds.length > 0
        ? or(inArray(agentGlobalSkillTable.id, targetIds), eq(agentGlobalSkillTable.sourcePluginId, sourcePluginId))
        : eq(agentGlobalSkillTable.sourcePluginId, sourcePluginId)
    const rows = this.selectWithComponent(this.db).where(predicate).orderBy(asc(agentGlobalSkillTable.createdAt)).all()
    return rows.map((row) => this.rowToInstalledSkill(row.skill, row.component, row.plugin))
  }

  listPluginSkillRefs(): Array<{ id: string; folderName: string; sourcePluginId: string }> {
    const rows = this.db
      .select({
        id: agentGlobalSkillTable.id,
        folderName: agentGlobalSkillTable.folderName,
        sourcePluginId: agentGlobalSkillTable.sourcePluginId
      })
      .from(agentGlobalSkillTable)
      .where(isNotNull(agentGlobalSkillTable.sourcePluginId))
      .orderBy(asc(agentGlobalSkillTable.createdAt))
      .all()
    return rows.filter((row): row is { id: string; folderName: string; sourcePluginId: string } =>
      Boolean(row.sourcePluginId)
    )
  }

  insert(values: InsertAgentGlobalSkillRow): AgentGlobalSkillRow {
    return application.get('DbService').withWriteTx((tx) => this.insertTx(tx, values))
  }

  insertTx(tx: DbOrTx, values: InsertAgentGlobalSkillRow): AgentGlobalSkillRow {
    const [inserted] = tx
      .insert(agentGlobalSkillTable)
      .values({ isEnabled: true, ...values })
      .returning()
      .all()
    if (!inserted) throw new Error(`Failed to insert agent_global_skill row: ${values.folderName}`)
    const owner = builtinSkillOwner(inserted)
    if (owner && isBuiltinPluginTx(tx, owner.id))
      tx.update(pluginComponentTable)
        .set({ targetId: inserted.id })
        .where(
          and(
            eq(pluginComponentTable.pluginId, owner.id),
            eq(pluginComponentTable.kind, 'skill'),
            eq(pluginComponentTable.componentKey, inserted.folderName.toLowerCase())
          )
        )
        .run()
    return inserted
  }

  update(id: string, patch: Partial<Omit<InsertAgentGlobalSkillRow, 'id' | 'createdAt' | 'updatedAt'>>): void {
    this.updateTx(application.get('DbService').getDb(), id, patch)
  }

  updateGlobalEnabled(id: string, isGlobalEnabled: boolean): InstalledSkill | null {
    const updated = application.get('DbService').withWriteTx((tx) => {
      if (pluginComponentService.setEnabledByTargetTx(tx, 'skill', id, isGlobalEnabled)) return true
      return (
        tx
          .update(agentGlobalSkillTable)
          .set({ isEnabled: isGlobalEnabled })
          .where(eq(agentGlobalSkillTable.id, id))
          .run().changes > 0
      )
    })
    if (!updated) return null

    const component = pluginComponentService.getByTarget('skill', id)
    if (
      component &&
      !builtinPluginService.isShadowed(component.pluginId) &&
      builtinAgentPlugins.some((plugin) => plugin.id === component.pluginId)
    ) {
      builtinPluginService.refresh(component.pluginId)
      notifyDataApiDataChange([{ endpoint: '/mcp-access/:source/:id' }])
    }
    this.notifyGlobalEnabledChange(id)
    return this.getById(id)
  }

  notifyGlobalEnabledChange(skillId: string): void {
    this.notifyGlobalEnabledChanges([skillId])
  }

  notifyGlobalEnabledChanges(skillIds: readonly string[]): void {
    if (skillIds.length === 0) return
    const ids = [...skillIds]
    notifyDataApiDataChange([
      { endpoint: '/skills', kind: 'projection', entityIds: ids },
      {
        endpoint: '/skills',
        kind: 'membership',
        dimension: SKILL_LIST_MEMBERSHIP_DIMENSIONS.AGENT_ID,
        entityIds: ids
      },
      { endpoint: '/skills/:skillId', entityIds: ids }
    ])
  }

  updateMirrorEnabled(id: string, mirrorEnabled: boolean): InstalledSkill | null {
    const [updated] = this.db
      .update(agentGlobalSkillTable)
      .set({ mirrorEnabled })
      .where(eq(agentGlobalSkillTable.id, id))
      .returning()
      .all()
    if (!updated) return null

    notifyDataApiDataChange([
      { endpoint: '/skills', kind: 'projection', entityIds: [id] },
      { endpoint: '/skills/:skillId', entityIds: [id] }
    ])
    return this.getById(id)
  }

  updateTx(
    tx: DbOrTx,
    id: string,
    patch: Partial<Omit<InsertAgentGlobalSkillRow, 'id' | 'createdAt' | 'updatedAt'>>
  ): void {
    tx.update(agentGlobalSkillTable).set(patch).where(eq(agentGlobalSkillTable.id, id)).run()
  }

  /** Hard delete a global-skill row. FK cascades remove the agent_skill join rows. */
  deleteById(id: string): void {
    application.get('DbService').withWriteTx((tx) => {
      this.deleteByIdTx(tx, id)
    })
  }

  deleteByIdTx(tx: DbOrTx, id: string): void {
    const component = pluginComponentService.getByTargetTx(tx, 'skill', id)
    if (component && isBuiltinPluginTx(tx, component.pluginId)) {
      tx.update(pluginComponentTable)
        .set({ targetId: bundledSkillTarget(component.pluginId, component.componentKey) })
        .where(eq(pluginComponentTable.id, component.id))
        .run()
    } else if (component) pluginComponentService.deleteByTargetTx(tx, 'skill', id)
    tx.delete(agentGlobalSkillTable).where(eq(agentGlobalSkillTable.id, id)).run()
  }

  listJoinByAgent(agentId: string): Array<{ skillId: string; isEnabled: boolean }> {
    const rows = this.db
      .select({ skillId: agentSkillTable.skillId, isEnabled: agentSkillTable.isEnabled })
      .from(agentSkillTable)
      .where(eq(agentSkillTable.agentId, agentId))
      .all()
    return rows
  }

  listJoinBySkill(skillId: string): Array<{ agentId: string; isEnabled: boolean }> {
    const rows = this.db
      .select({ agentId: agentSkillTable.agentId, isEnabled: agentSkillTable.isEnabled })
      .from(agentSkillTable)
      .where(eq(agentSkillTable.skillId, skillId))
      .all()
    return rows
  }

  upsertJoin(agentId: string, skillId: string, isEnabled: boolean): void {
    this.upsertJoinTx(application.get('DbService').getDb(), agentId, skillId, isEnabled)
  }

  upsertJoinTx(tx: DbOrTx, agentId: string, skillId: string, isEnabled: boolean): void {
    tx.insert(agentSkillTable)
      .values({ agentId, skillId, isEnabled })
      .onConflictDoUpdate({
        target: [agentSkillTable.agentId, agentSkillTable.skillId],
        set: { isEnabled }
      })
      .run()
  }

  /** Publish the agent-scoped Skill projection only after its caller-owned transaction commits. */
  notifyAgentSkillChange(skillId: string): void {
    notifyDataApiDataChange([
      {
        endpoint: '/skills',
        kind: 'membership',
        dimension: SKILL_LIST_MEMBERSHIP_DIMENSIONS.AGENT_ID,
        entityIds: [skillId]
      }
    ])
  }

  notifySkillProjectionChange(skillId: string): void {
    notifyDataApiDataChange([
      { endpoint: '/skills', kind: 'projection', entityIds: [skillId] },
      { endpoint: '/skills/:skillId', entityIds: [skillId] }
    ])
  }

  notifySkillMembershipChange(skillId: string): void {
    notifyDataApiDataChange([
      { endpoint: '/skills', kind: 'membership', entityIds: [skillId] },
      {
        endpoint: '/skills',
        kind: 'membership',
        dimension: SKILL_LIST_MEMBERSHIP_DIMENSIONS.AGENT_ID,
        entityIds: [skillId]
      },
      { endpoint: '/skills/:skillId', entityIds: [skillId] }
    ])
  }

  /**
   * Assert every id in `skillIds` still exists in `agent_global_skill` within the
   * caller's write tx. Callers pre-validate the same ids outside the tx to surface
   * a precise `Skill` not-found error; this in-tx recheck closes the
   * delete-after-prevalidation race. `operation` labels the resulting error (e.g.
   * 'create agent', 'update agent'). Dedupes internally so the count comparison
   * holds even if the caller passes duplicates.
   */
  assertSkillsExistTx(tx: DbOrTx, skillIds: readonly string[], operation: string): void {
    const uniqueSkillIds = Array.from(new Set(skillIds))
    if (uniqueSkillIds.length === 0) return

    const rows = tx
      .select({ id: agentGlobalSkillTable.id })
      .from(agentGlobalSkillTable)
      .where(inArray(agentGlobalSkillTable.id, uniqueSkillIds))
      .all()
    if (rows.length !== uniqueSkillIds.length) {
      throw DataApiErrorFactory.invalidOperation(operation, 'a selected skill no longer exists')
    }
  }

  applyJoinUpdatesByAgentTx(tx: DbOrTx, agentId: string, skillUpdates: readonly AgentSkillUpdateDto[]): void {
    const bySkillId = new Map<string, AgentSkillUpdateDto>()
    for (const update of skillUpdates) bySkillId.set(update.skillId, update)

    const uniqueUpdates = Array.from(bySkillId.values())
    this.assertSkillsExistTx(
      tx,
      uniqueUpdates.map((update) => update.skillId),
      'update agent'
    )

    for (const update of uniqueUpdates) {
      this.upsertJoinTx(tx, agentId, update.skillId, update.isEnabled)
    }
  }

  /** Upsert the join row for every agent in `agent`. Returns the affected agent ids. */
  upsertJoinForAllAgents(skillId: string, isEnabled: boolean): string[] {
    return application.get('DbService').withWriteTx((tx) => this.upsertJoinForAllAgentsTx(tx, skillId, isEnabled))
  }

  upsertJoinForAllAgentsTx(tx: DbOrTx, skillId: string, isEnabled: boolean): string[] {
    const agents = tx.select({ id: agentTable.id }).from(agentTable).all()
    for (const agent of agents) {
      this.upsertJoinTx(tx, agent.id, skillId, isEnabled)
    }
    return agents.map((a) => a.id)
  }

  /**
   * Distinct workspace paths from `agent_session` LEFT JOIN `workspace` for
   * the given agent. The result is DB-state-only — callers that need to
   * confirm the path is reachable on disk must layer their own filesystem
   * check on top.
   */
  listAgentSessionWorkspacePaths(agentId: string): string[] {
    const rows = this.db
      .select({ workspacePath: agentWorkspaceTable.path })
      .from(agentSessionTable)
      .leftJoin(agentWorkspaceTable, eq(agentSessionTable.workspaceId, agentWorkspaceTable.id))
      .where(eq(agentSessionTable.agentId, agentId))
      .all()
    const seen = new Set<string>()
    const paths: string[] = []
    for (const row of rows) {
      const p = row.workspacePath ?? undefined
      if (!p || seen.has(p)) continue
      seen.add(p)
      paths.push(p)
    }
    return paths
  }

  private loadEnabledMap(agentId: string): Map<string, boolean> {
    const rows = this.listJoinByAgent(agentId)
    const map = new Map<string, boolean>()
    for (const row of rows) map.set(row.skillId, row.isEnabled)
    return map
  }

  private rowToInstalledSkill(
    row: AgentGlobalSkillRow,
    component: PluginComponentRow | null = null,
    plugin: PluginRow | null = null
  ): InstalledSkill {
    const owner = builtinSkillOwner(row)
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      folderName: row.folderName,
      source: row.source,
      sourceUrl: row.sourceUrl,
      sourcePluginId:
        component?.pluginId ??
        row.sourcePluginId ??
        (owner && !builtinPluginService.isShadowed(owner.id) ? owner.id : null),
      sourcePluginSkillPath: component?.relativePath ?? null,
      namespace: row.namespace,
      author: row.author,
      version: row.version,
      sourceTags: row.tags,
      contentHash: row.contentHash,
      isGlobalEnabled:
        (component?.enabled ?? row.isEnabled) &&
        (!owner || (isBuiltinEnabled(owner.id) && !isSkillDisabled(owner.id, row.folderName.toLowerCase()))) &&
        (plugin == null || plugin.enabled),
      mirrorEnabled: row.mirrorEnabled,
      isEnabled: false,
      createdAt: timestampToISO(row.createdAt),
      updatedAt: timestampToISO(row.updatedAt)
    }
  }
}

export const agentGlobalSkillService = new AgentGlobalSkillService()

// Self-register so AgentService (which would otherwise form an import cycle via the
// create-time skill validation/join) can resolve this sibling lazily through the registry.
registerDataService('AgentGlobalSkillService', agentGlobalSkillService)
