import { describe, expect, it } from 'vitest'

import {
  BUILTIN_PLUGIN_SKILL_REQUIREMENTS,
  BUILTIN_PLUGIN_TOOL_CATALOG,
  BUILTIN_PLUGIN_TOOL_GROUPS,
  isBuiltinSkillAllowedByTools,
  resolveEffectiveSkillDisabledTools
} from '@shared/ai/builtinPluginTools'

import { builtinAgentPlugins, builtinToolDefaults } from '../builtinPluginCatalog'
import { allowsBuiltinSkill } from '../builtinPluginState'

describe('builtin plugin tool catalog', () => {
  it('lists each configurable tool once under its runtime owner', () => {
    const seen = new Set<string>()
    for (const { pluginId, server, tool } of BUILTIN_PLUGIN_TOOL_CATALOG) {
      const key = `${server}/${tool}`
      expect(seen.has(key), key).toBe(false)
      seen.add(key)
      expect(builtinToolDefaults.get(key)?.owner, key).toBe(pluginId)
    }
    expect(seen).not.toContain('workspace/session_list')
  })

  it('matches the grouped Browser and Computer Use plugins', () => {
    const manifestGroups: { id: string; pluginId: string; preference?: string }[] = []
    for (const plugin of builtinAgentPlugins) {
      if (!('group' in plugin)) continue
      manifestGroups.push({
        id: plugin.group,
        pluginId: plugin.id,
        preference: 'preference' in plugin ? plugin.preference : undefined
      })
    }

    expect(
      BUILTIN_PLUGIN_TOOL_GROUPS.map((group) => ({
        id: group.id,
        pluginId: group.pluginId,
        preference: group.preference
      }))
    ).toEqual(manifestGroups)
  })

  it('keeps wizard builtin skill requirements in parity with Main plugin manifests and allowsBuiltinSkill', () => {
    for (const plugin of builtinAgentPlugins) {
      if (!plugin.mcpServers.length) continue
      for (const skillName of plugin.skills) {
        expect(BUILTIN_PLUGIN_SKILL_REQUIREMENTS[skillName.toLowerCase()], skillName).toBeDefined()
      }
    }

    const cases = [
      { folderName: 'cherry-schedules', disabled: [] },
      { folderName: 'cherry-schedules', disabled: ['mcp__schedules__cron'] },
      { folderName: 'cherry-notifications', disabled: ['mcp__schedules__notify'] },
      { folderName: 'cherry-browser', disabled: ['cherry-browser'] },
      { folderName: 'cherry-computer', disabled: ['cherry-computer'] },
      { folderName: 'office-transform', disabled: ['mcp__files__to_markdown'] },
      { folderName: 'skill-creator', disabled: ['mcp__extensions__search_skills', 'mcp__extensions__install_skill'] }
    ]
    for (const { folderName, disabled } of cases) {
      const skill = { source: 'builtin' as const, folderName, namespace: null }
      expect(isBuiltinSkillAllowedByTools(skill, disabled), `${folderName} (${disabled.join(',')})`).toBe(
        allowsBuiltinSkill(skill, disabled)
      )
    }
  })

  it('expands effective skill disabledTools only when a local runtime lacks session MCP', () => {
    expect(resolveEffectiveSkillDisabledTools('claude-code', ['mcp__browser'])).toEqual(['mcp__browser'])
    expect(resolveEffectiveSkillDisabledTools('local', [], { localRuntime: { presetId: 'codex' } })).toEqual([])
    expect(resolveEffectiveSkillDisabledTools('local', [], { localRuntime: { presetId: undefined } })).toEqual([])
    expect(
      resolveEffectiveSkillDisabledTools('local', ['mcp__browser'], { localRuntime: { presetId: 'openclaw' } })
    ).toEqual(['mcp__browser', 'mcp__computer', 'mcp__*'])
    expect(resolveEffectiveSkillDisabledTools('local', [], { localRuntime: null, requireLocalRuntime: true })).toEqual([
      'mcp__computer',
      'mcp__browser',
      'mcp__*'
    ])
    expect(resolveEffectiveSkillDisabledTools('local', [], { localRuntime: null })).toEqual([])
  })
})
