import { and, eq, inArray, ne } from 'drizzle-orm'

import { application } from '@application'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginComponentTable } from '@data/db/schemas/pluginComponent'
import type { DbOrTx } from '@data/db/types'
import { Emitter } from '@main/core/lifecycle'
import {
  builtinPreference,
  builtinSkillOwner,
  type BuiltinPlugin,
  type ToolPreset
} from '@main/services/plugins/builtinPluginCatalog'
import { CHERRY_MCP_SERVER, buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { BuiltinComponentOverrides, ComponentChange } from '@shared/data/api/schemas/mcpServers'

import { mcpToolService } from './McpToolService'
import { pluginComponentService } from './PluginComponentService'

type State = { enabled: boolean; components: BuiltinComponentOverrides }
type Change = Exclude<ComponentChange, { kind: 'tool' }> | { kind: 'plugin'; enabled: boolean }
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

function registerPreset(tx: DbOrTx, preset: Preset, skills: Map<string, { id: string; enabled: boolean }>) {
  const { id } = preset
  tx.insert(pluginTable).values({ id, source: 'builtin', enabled: preset.enabled }).onConflictDoNothing().run()
  if (
    tx.select({ source: pluginTable.source }).from(pluginTable).where(eq(pluginTable.id, id)).get()?.source !==
    'builtin'
  )
    return
  const existing = pluginComponentService.listByPluginTx(tx, id)
  for (const key of preset.skills) {
    const skill = skills.get(key)
    const targetId = skill?.id ?? null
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

function readBuiltinSkillsTx(tx: DbOrTx) {
  return new Map(
    tx
      .select()
      .from(agentGlobalSkillTable)
      .where(eq(agentGlobalSkillTable.source, 'builtin'))
      .all()
      .map((row) => [row.folderName.toLowerCase(), { id: row.id, enabled: row.isEnabled }])
  )
}

// Synchronous session filters consume a snapshot of the shared plugin and MCP rows.
class BuiltinPluginService {
  private readonly changed = new Emitter<void>()
  readonly onChanged = this.changed.event

  private states = new Map<string, State>()

  // A previously installed package keeps its ID until uninstalled. Never attach bundled components to it.
  private shadowed = new Set<string>()

  isShadowed(id: string) {
    return this.shadowed.has(id)
  }

  initialize(presets: readonly Preset[]) {
    this.states = application.get('DbService').withWriteTx((tx) => {
      const skills = readBuiltinSkillsTx(tx)
      for (const preset of presets) registerPreset(tx, preset, skills)
      return readStates(
        tx,
        presets.map((p) => p.id)
      )
    })
    this.shadowed = new Set(presets.map((p) => p.id).filter((id) => !this.states.has(id)))
    this.changed.fire()
  }

  register(preset: Preset): boolean {
    const state = application.get('DbService').withWriteTx((tx) => {
      registerPreset(tx, preset, readBuiltinSkillsTx(tx))
      return readStates(tx, [preset.id]).get(preset.id)
    })
    if (!state) return false
    this.states.set(preset.id, state)
    this.shadowed.delete(preset.id)
    this.changed.fire()
    return true
  }

  refresh(id: string) {
    const state = readStates(application.get('DbService').getDb(), [id]).get(id)
    if (state) this.states.set(id, state)
    this.changed.fire()
  }

  get(id: string): State {
    return this.states.get(id) ?? { enabled: !this.isShadowed(id), components: {} }
  }

  update(id: string, change: Change) {
    if (this.isShadowed(id)) throw new Error('Unknown built-in plugin: ' + id)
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
        pluginComponentService.setEnabledByIdTx(tx, component.id, change.enabled)
      }
      const next = readStates(tx, [id]).get(id)
      if (!next) throw new Error('Unknown built-in plugin: ' + id)
      return next
    })
    this.states.set(id, state)
    this.changed.fire()
  }
}
export const builtinPluginService = new BuiltinPluginService()

export function isSkillDisabled(id: string, name: string) {
  return builtinPluginService.get(id).components.disabledSkills?.includes(name) ?? false
}

// Shared endpoints can use one plugin's approval choice and another's enable switch.
export function pluginToolSettings(id: string, preset: ToolPreset) {
  const read = (pluginId: string) => {
    const key = preset.componentKeys.get(pluginId)!
    return builtinPluginService.get(pluginId).components.tools?.[key]?.[preset.toolName]
  }
  const settings = read(id)
  const approval = preset.owner === id ? settings : read(preset.owner)
  return mcpToolService.resolve({ enabled: settings?.enabled, autoApprove: approval?.autoApprove }, preset)
}

export function allowsComponent(id: string, key: string, name: string) {
  const { disabledServers, tools } = builtinPluginService.get(id).components
  return !disabledServers?.includes(key) && mcpToolService.resolve(tools?.[key]?.[name]).enabled
}

export function isBuiltinEnabled(pluginId: string): boolean {
  if (builtinPluginService.isShadowed(pluginId)) return false
  const preference = builtinPreference(pluginId)
  if (preference) return application.get('PreferenceService').get(preference) === true
  return builtinPluginService.get(pluginId).enabled
}

type DisabledTools = readonly string[] | null | undefined

export function allowsMcpTool(
  plugin: BuiltinPlugin,
  mcp: { name: string; key: string },
  tool: string,
  disabled: DisabledTools
) {
  if (!allowsComponent(plugin.id, mcp.key, tool)) return false
  return !disabled?.length || !isAgentMcpToolDisabled(buildRawMcpToolName(mcp.name, tool), disabled)
}

export function allowsBuiltinSkill(
  skill: Parameters<typeof builtinSkillOwner>[0],
  disabled: DisabledTools,
  hostTools?: readonly string[]
) {
  const owner = builtinSkillOwner(skill)
  const folder = skill.folderName.toLowerCase()
  if (owner && isSkillDisabled(owner.id, folder)) return false
  if (!owner || !owner.mcpServers.length) return true
  // Standalone skills (office-transform, skill-creator) remain usable even when the domain's MCP tools are off.
  if ('standaloneSkills' in owner && owner.standaloneSkills.some((name) => name === folder)) return true
  if ('group' in owner)
    return !disabled?.includes(owner.group) && owner.mcpServers.some((mcp) => allowsMcpTool(owner, mcp, 'js', disabled))
  const skillTools = 'skillTools' in owner ? (owner.skillTools as Record<string, readonly string[]>)[folder] : undefined
  return owner.mcpServers.some((mcp) => {
    const serverHostTools = 'hostTools' in mcp ? (mcp.hostTools as readonly string[]) : undefined
    return mcp.tools.some(
      (tool) =>
        (!skillTools || skillTools.includes(tool)) &&
        (mcp.name !== CHERRY_MCP_SERVER.APP || hostTools?.includes(tool)) &&
        (!serverHostTools?.includes(tool) || hostTools?.includes(tool)) &&
        allowsMcpTool(owner, mcp, tool, disabled)
    )
  })
}
