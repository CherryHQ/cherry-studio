import { and, eq, inArray, ne } from 'drizzle-orm'

import { application } from '@application'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { mcpToolOverrideTable } from '@data/db/schemas/mcpToolOverride'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginComponentTable } from '@data/db/schemas/pluginComponent'
import type { DbOrTx } from '@data/db/types'
import type { BuiltinComponentOverrides, ComponentChange } from '@shared/data/api/schemas/mcpServers'

import { setToolOverrideTx } from './McpToolOverrideService'
import { bundledSkillTarget, pluginComponentService } from './PluginComponentService'

type State = { enabled: boolean; components: BuiltinComponentOverrides }
type Change = ComponentChange | { kind: 'plugin'; enabled: boolean }
type Preset = {
  id: string
  enabled: boolean
  skills: readonly string[]
  servers: readonly { key: string; name: string }[]
}

function readStates(tx: DbOrTx, ids: readonly string[]) {
  const states = new Map<string, State>()
  for (const row of tx
    .select()
    .from(pluginTable)
    .where(and(eq(pluginTable.source, 'builtin'), inArray(pluginTable.id, [...ids])))
    .all()) {
    states.set(row.id, { enabled: row.enabled, components: {} })
  }
  const components = tx
    .select({ component: pluginComponentTable, tool: mcpToolOverrideTable })
    .from(pluginComponentTable)
    .leftJoin(
      mcpToolOverrideTable,
      and(eq(pluginComponentTable.kind, 'mcp'), eq(pluginComponentTable.targetId, mcpToolOverrideTable.serverId))
    )
    .where(inArray(pluginComponentTable.pluginId, [...states.keys()]))
    .all()
  for (const { component, tool } of components) {
    const data = states.get(component.pluginId)!.components
    const key = component.componentKey
    if (!component.enabled) {
      const disabled = component.kind === 'skill' ? (data.disabledSkills ??= []) : (data.disabledServers ??= [])
      if (!disabled.includes(key)) disabled.push(key)
    }
    if (tool) {
      const tools = (data.tools ??= {})
      const entries = (tools[key] ??= {})
      entries[tool.toolName] = {
        ...(tool.enabled !== null && { enabled: tool.enabled }),
        ...(tool.autoApprove !== null && { autoApprove: tool.autoApprove })
      }
    }
  }
  return states
}

function registerPreset(tx: DbOrTx, preset: Preset, skills: Map<string, { id: string; enabled: boolean }>) {
  const { id } = preset
  tx.insert(pluginTable).values({ id, source: 'builtin', enabled: preset.enabled }).onConflictDoNothing().run()
  if (
    tx.select({ source: pluginTable.source }).from(pluginTable).where(eq(pluginTable.id, id)).get()?.source !==
    'builtin'
  )
    throw new Error('Plugin identity already installed: ' + id)
  const existing = pluginComponentService.listByPluginTx(tx, id)
  for (const key of preset.skills) {
    const skill = skills.get(key)
    const targetId = skill?.id ?? bundledSkillTarget(id, key)
    const prior = existing.find((c) => c.kind === 'skill' && c.componentKey === key)
    if (!prior)
      tx.insert(pluginComponentTable)
        .values({ pluginId: id, kind: 'skill', componentKey: key, targetId, enabled: skill?.enabled ?? true })
        .run()
    else if (prior.targetId !== targetId)
      tx.update(pluginComponentTable).set({ targetId }).where(eq(pluginComponentTable.id, prior.id)).run()
  }
  for (const { key, name } of preset.servers) {
    const prior = existing.find((c) => c.kind === 'mcp' && c.componentKey === key)
    if (prior) {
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
      .values({ name, type: 'inMemory', isSession: true, sourcePluginId: id, installSource: 'plugin' })
      .returning({ id: mcpServerTable.id })
      .get()
    tx.insert(pluginComponentTable).values({ pluginId: id, kind: 'mcp', componentKey: key, targetId: server.id }).run()
  }
}

// Synchronous session filters consume a snapshot of the shared plugin and MCP rows.
class BuiltinPluginService {
  private states = new Map<string, State>()

  initialize(presets: readonly Preset[]) {
    this.states = application.get('DbService').withWriteTx((tx) => {
      const skills = new Map(
        tx
          .select()
          .from(agentGlobalSkillTable)
          .where(eq(agentGlobalSkillTable.source, 'builtin'))
          .all()
          .map((row) => [row.folderName.toLowerCase(), { id: row.id, enabled: row.isEnabled }])
      )
      for (const preset of presets) registerPreset(tx, preset, skills)
      return readStates(
        tx,
        presets.map((p) => p.id)
      )
    })
  }

  refresh(id: string) {
    const state = readStates(application.get('DbService').getDb(), [id]).get(id)
    if (state) this.states.set(id, state)
  }

  get(id: string): State {
    return this.states.get(id) ?? { enabled: true, components: {} }
  }

  signature() {
    return [...this.states]
      .filter(([, state]) => Object.keys(state.components).length)
      .map(([id, state]) => [id, state.components])
  }

  update(id: string, change: Change, defaultValue = true) {
    const state = application.get('DbService').withWriteTx((tx) => {
      if (change.kind === 'plugin') {
        tx.insert(pluginTable)
          .values({ id, source: 'builtin', enabled: change.enabled })
          .onConflictDoUpdate({
            target: pluginTable.id,
            set: { enabled: change.enabled },
            setWhere: eq(pluginTable.source, 'builtin')
          })
          .run()
      } else {
        const component =
          change.kind === 'skill'
            ? pluginComponentService.getByPluginAndKeyTx(tx, id, 'skill', change.name)
            : pluginComponentService.getByPluginAndKeyTx(tx, id, 'mcp', change.server)
        if (!component) throw new Error('Unknown plugin component: ' + id)
        if (change.kind === 'tool') {
          setToolOverrideTx(
            tx,
            component.targetId,
            change.name,
            change.field,
            change.value === defaultValue ? null : change.value
          )
        } else pluginComponentService.setEnabledByTargetTx(tx, component.kind, component.targetId, change.enabled)
      }
      const next = readStates(tx, [id]).get(id)
      if (!next) throw new Error('Unknown built-in plugin: ' + id)
      return next
    })
    this.states.set(id, state)
  }
}
export const builtinPluginService = new BuiltinPluginService()
