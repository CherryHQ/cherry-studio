import { application } from '@application'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpToolService } from '@data/services/McpToolService'
import { type BuiltinPluginDbState, type BuiltinPluginPreset, pluginService } from '@data/services/PluginService'
import { Emitter } from '@main/core/lifecycle'
import { CHERRY_MCP_SERVER, buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { ComponentChange, McpToolChange } from '@shared/data/types/mcpServer'

import {
  builtinPreference,
  builtinSkillOwner,
  isBuiltinEnabledByDefault,
  type BuiltinPlugin,
  type ToolPreset
} from './builtinPluginCatalog'

type Change = Exclude<ComponentChange, { kind: 'tool' }> | { kind: 'plugin'; enabled: boolean }

// Synchronous session filters consume a snapshot of the shared plugin and MCP rows.
class BuiltinPluginState {
  private readonly changed = new Emitter<string | undefined>()
  readonly onChanged = this.changed.event

  private states = new Map<string, BuiltinPluginDbState>()

  // A previously installed package keeps its ID until uninstalled. Never attach bundled components to it.
  private shadowed = new Set<string>()

  constructor() {
    agentGlobalSkillService.onGlobalEnabledChanged(({ pluginId }) => {
      if (pluginId && !this.isShadowed(pluginId) && this.states.has(pluginId)) {
        this.refresh(pluginId)
      }
    })
  }

  isShadowed(id: string) {
    return this.shadowed.has(id)
  }

  initialize(presets: readonly BuiltinPluginPreset[]) {
    this.states = pluginService.ensureBuiltinPresets(presets)
    this.shadowed = new Set(presets.map((p) => p.id).filter((id) => !this.states.has(id)))
    this.changed.fire(undefined)
  }

  register(preset: BuiltinPluginPreset): boolean {
    const state = pluginService.ensureBuiltinPreset(preset)
    if (!state) return false
    this.states.set(preset.id, state)
    this.shadowed.delete(preset.id)
    this.changed.fire(preset.id)
    return true
  }

  refresh(id: string) {
    const state = pluginService.readBuiltinStates([id]).get(id)
    if (state) this.states.set(id, state)
    this.changed.fire(id)
  }

  get(id: string): BuiltinPluginDbState {
    return this.states.get(id) ?? { enabled: !this.isShadowed(id) && isBuiltinEnabledByDefault(id), components: {} }
  }

  update(id: string, change: Change) {
    if (this.isShadowed(id)) throw new Error('Unknown built-in plugin: ' + id)
    const state =
      change.kind === 'plugin'
        ? pluginService.setBuiltinEnabled(id, change.enabled)
        : pluginService.setBuiltinComponentEnabled(
            id,
            change.kind === 'skill' ? 'skill' : 'mcp',
            change.kind === 'skill' ? change.name : change.server,
            change.enabled
          )
    if (!state) throw new Error('Unknown built-in plugin: ' + id)
    this.states.set(id, state)
    this.changed.fire(id)
  }

  syncPreference(id: string, enabled: boolean) {
    if (this.isShadowed(id)) return
    const state = pluginService.setBuiltinEnabled(id, enabled)
    if (state) this.states.set(id, state)
    this.changed.fire(id)
  }

  patchTool(ownerId: string, componentKey: string, change: McpToolChange): boolean {
    if (this.isShadowed(ownerId)) return false
    const state = pluginService.patchBuiltinToolAccess(ownerId, componentKey, change)
    if (!state) return false
    this.states.set(ownerId, state)
    this.changed.fire(ownerId)
    return true
  }
}

export const builtinPluginState = new BuiltinPluginState()

export function isSkillDisabled(id: string, name: string) {
  return builtinPluginState.get(id).components.disabledSkills?.includes(name) ?? false
}

// Shared endpoints can use one plugin's approval choice and another's enable switch.
export function pluginToolSettings(id: string, preset: ToolPreset) {
  const read = (pluginId: string) => {
    const key = preset.componentKeys.get(pluginId)!
    return builtinPluginState.get(pluginId).components.tools?.[key]?.[preset.toolName]
  }
  const settings = read(id)
  const approval = preset.owner === id ? settings : read(preset.owner)
  const resolved = mcpToolService.resolve({ enabled: settings?.enabled, autoApprove: approval?.autoApprove }, preset)
  return preset.alwaysAsk ? { ...resolved, alwaysAsk: true } : resolved
}

export function allowsComponent(id: string, key: string, name: string) {
  const { disabledServers, tools } = builtinPluginState.get(id).components
  return !disabledServers?.includes(key) && mcpToolService.resolve(tools?.[key]?.[name]).enabled
}

export function isBuiltinEnabled(pluginId: string): boolean {
  if (builtinPluginState.isShadowed(pluginId)) return false
  const preference = builtinPreference(pluginId)
  if (preference) return application.get('PreferenceService').get(preference) === true
  return builtinPluginState.get(pluginId).enabled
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
