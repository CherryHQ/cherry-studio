import { and, eq, inArray, ne } from 'drizzle-orm'

import { application } from '@application'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginComponentTable } from '@data/db/schemas/pluginComponent'
import type { DbOrTx } from '@data/db/types'
import type { BuiltinComponentOverrides, McpToolChange } from '@shared/data/types/mcpServer'

import { mcpToolService } from './McpToolService'
import { pluginComponentService } from './PluginComponentService'

export type BuiltinPluginSkillPreset = {
  key: string
  namespace: string | null
}

export type BuiltinPluginPreset = {
  id: string
  enabled: boolean
  syncEnabled?: boolean
  skills: readonly BuiltinPluginSkillPreset[]
  servers: readonly { key: string; name: string }[]
}

export type BuiltinPluginDbState = {
  enabled: boolean
  components: BuiltinComponentOverrides
}

function builtinSkillMapKey(folderName: string, namespace: string | null): string {
  return `${folderName.toLowerCase()}\0${namespace ?? ''}`
}

function readBuiltinSkillsTx(tx: DbOrTx): Map<string, { id: string; enabled: boolean }> {
  return new Map(
    tx
      .select()
      .from(agentGlobalSkillTable)
      .where(eq(agentGlobalSkillTable.source, 'builtin'))
      .all()
      .map((row) => [builtinSkillMapKey(row.folderName, row.namespace), { id: row.id, enabled: row.isEnabled }])
  )
}

function ensureBuiltinPresetTx(
  tx: DbOrTx,
  preset: BuiltinPluginPreset,
  skills: Map<string, { id: string; enabled: boolean }>
): void {
  const { id } = preset
  tx.insert(pluginTable).values({ id, source: 'builtin', enabled: preset.enabled }).onConflictDoNothing().run()
  if (
    tx.select({ source: pluginTable.source }).from(pluginTable).where(eq(pluginTable.id, id)).get()?.source !==
    'builtin'
  ) {
    return
  }
  if (preset.syncEnabled) {
    tx.update(pluginTable)
      .set({ enabled: preset.enabled })
      .where(and(eq(pluginTable.id, id), eq(pluginTable.source, 'builtin')))
      .run()
  }
  const existing = pluginComponentService.listByPluginTx(tx, id)
  for (const { key, namespace } of preset.skills) {
    const componentKey = key.toLowerCase()
    const skill = skills.get(builtinSkillMapKey(componentKey, namespace))
    const targetId = skill?.id ?? null
    const prior = existing.find((c) => c.kind === 'skill' && c.componentKey === componentKey)
    if (!prior) {
      tx.insert(pluginComponentTable)
        .values({ pluginId: id, kind: 'skill', componentKey, targetId, enabled: skill?.enabled ?? true })
        .run()
    } else if (prior.targetId !== targetId) {
      tx.update(pluginComponentTable).set({ targetId }).where(eq(pluginComponentTable.id, prior.id)).run()
    }
  }
  for (const { key, name } of preset.servers) {
    const prior = existing.find((c) => c.kind === 'mcp' && c.componentKey === key)
    if (prior?.targetId) {
      tx.update(mcpServerTable)
        .set({ name })
        .where(
          and(eq(mcpServerTable.id, prior.targetId), eq(mcpServerTable.isSession, true), ne(mcpServerTable.name, name))
        )
        .run()
      continue
    }
    const server = tx
      .insert(mcpServerTable)
      .values({ name, type: 'inMemory', isSession: true, installSource: 'plugin' })
      .returning({ id: mcpServerTable.id })
      .get()
    tx.insert(pluginComponentTable).values({ pluginId: id, kind: 'mcp', componentKey: key, targetId: server.id }).run()
  }
}

/**
 * Pure SQLite persistence for built-in rows in `plugin` and their anchored components.
 * Holds no in-memory snapshot or business policy; callers pass declarative preset records.
 */
export class PluginService {
  exists(id: string): boolean {
    return this.existsTx(application.get('DbService').getDb(), id)
  }

  existsTx(tx: DbOrTx, id: string): boolean {
    return !!tx.select({ id: pluginTable.id }).from(pluginTable).where(eq(pluginTable.id, id)).get()
  }

  isBuiltinTx(tx: DbOrTx, id: string): boolean {
    return (
      tx.select({ source: pluginTable.source }).from(pluginTable).where(eq(pluginTable.id, id)).get()?.source ===
      'builtin'
    )
  }

  isBuiltinEnabledTx(tx: DbOrTx, id: string): boolean {
    const row = tx
      .select({ source: pluginTable.source, enabled: pluginTable.enabled })
      .from(pluginTable)
      .where(eq(pluginTable.id, id))
      .get()
    return row?.source === 'builtin' && row.enabled === true
  }

  disableExistingBuiltinTx(tx: DbOrTx, id: string): void {
    tx.update(pluginTable)
      .set({ enabled: false })
      .where(and(eq(pluginTable.id, id), eq(pluginTable.source, 'builtin'), eq(pluginTable.enabled, true)))
      .run()
  }

  readBuiltinStates(ids: readonly string[]): Map<string, BuiltinPluginDbState> {
    return this.readBuiltinStatesTx(application.get('DbService').getDb(), ids)
  }

  readBuiltinStatesTx(tx: DbOrTx, ids: readonly string[]): Map<string, BuiltinPluginDbState> {
    const states = new Map<string, BuiltinPluginDbState>()
    if (ids.length === 0) return states
    for (const row of tx
      .select()
      .from(pluginTable)
      .where(and(eq(pluginTable.source, 'builtin'), inArray(pluginTable.id, [...ids])))
      .all()) {
      states.set(row.id, { enabled: row.enabled, components: {} })
    }
    if (states.size === 0) return states
    const components = tx
      .select()
      .from(pluginComponentTable)
      .where(inArray(pluginComponentTable.pluginId, [...states.keys()]))
      .all()
    const settings = mcpToolService.readTx(
      tx,
      components.filter((c) => c.kind === 'mcp' && c.targetId !== null).map((c) => c.targetId!)
    )
    for (const component of components) {
      const data = states.get(component.pluginId)!.components
      const key = component.componentKey
      if (!component.enabled) {
        const disabled = component.kind === 'skill' ? (data.disabledSkills ??= []) : (data.disabledServers ??= [])
        if (!disabled.includes(key)) disabled.push(key)
      }
      const entries =
        component.kind === 'mcp' && component.targetId !== null ? settings.get(component.targetId) : undefined
      if (entries) (data.tools ??= {})[key] = entries
    }
    return states
  }

  ensureBuiltinPresets(presets: readonly BuiltinPluginPreset[]): Map<string, BuiltinPluginDbState> {
    return application.get('DbService').withWriteTx((tx) => {
      const skills = readBuiltinSkillsTx(tx)
      for (const preset of presets) ensureBuiltinPresetTx(tx, preset, skills)
      return this.readBuiltinStatesTx(
        tx,
        presets.map((p) => p.id)
      )
    })
  }

  ensureBuiltinPreset(preset: BuiltinPluginPreset): BuiltinPluginDbState | undefined {
    return application.get('DbService').withWriteTx((tx) => {
      ensureBuiltinPresetTx(tx, preset, readBuiltinSkillsTx(tx))
      return this.readBuiltinStatesTx(tx, [preset.id]).get(preset.id)
    })
  }

  setBuiltinEnabled(id: string, enabled: boolean): BuiltinPluginDbState | undefined {
    return application.get('DbService').withWriteTx((tx) => {
      tx.insert(pluginTable)
        .values({ id, source: 'builtin', enabled })
        .onConflictDoUpdate({
          target: pluginTable.id,
          set: { enabled },
          setWhere: eq(pluginTable.source, 'builtin')
        })
        .run()
      return this.readBuiltinStatesTx(tx, [id]).get(id)
    })
  }

  setBuiltinComponentEnabled(
    id: string,
    kind: 'skill' | 'mcp',
    componentKey: string,
    enabled: boolean
  ): BuiltinPluginDbState | undefined {
    return application.get('DbService').withWriteTx((tx) => {
      const component = pluginComponentService.getByPluginAndKeyTx(tx, id, kind, componentKey)
      if (!component) throw new Error('Unknown plugin component: ' + id)
      pluginComponentService.setEnabledByIdTx(tx, component.id, enabled)
      return this.readBuiltinStatesTx(tx, [id]).get(id)
    })
  }

  patchBuiltinToolAccess(pluginId: string, componentKey: string, change: McpToolChange): BuiltinPluginDbState | null {
    return application.get('DbService').withWriteTx((tx) => {
      const component = pluginComponentService.getByPluginAndKeyTx(tx, pluginId, 'mcp', componentKey)
      if (!component?.targetId) return null
      mcpToolService.patchTx(tx, component.targetId, change)
      return this.readBuiltinStatesTx(tx, [pluginId]).get(pluginId) ?? null
    })
  }

  attachBuiltinSkillTx(tx: DbOrTx, skillId: string, folderName: string, builtinPluginId?: string): void {
    const key = folderName.toLowerCase()
    if (builtinPluginId) {
      if (!this.isBuiltinTx(tx, builtinPluginId)) return
      tx.update(pluginComponentTable)
        .set({ targetId: skillId })
        .where(
          and(
            eq(pluginComponentTable.pluginId, builtinPluginId),
            eq(pluginComponentTable.kind, 'skill'),
            eq(pluginComponentTable.componentKey, key)
          )
        )
        .run()
      return
    }
    const row = tx
      .select({ id: pluginComponentTable.id })
      .from(pluginComponentTable)
      .innerJoin(pluginTable, eq(pluginTable.id, pluginComponentTable.pluginId))
      .where(
        and(
          eq(pluginTable.source, 'builtin'),
          eq(pluginComponentTable.kind, 'skill'),
          eq(pluginComponentTable.componentKey, key)
        )
      )
      .get()
    if (row) {
      tx.update(pluginComponentTable).set({ targetId: skillId }).where(eq(pluginComponentTable.id, row.id)).run()
    }
  }
}

export const pluginService = new PluginService()
