import { describe, expect, it } from 'vitest'

import { BUILTIN_PLUGIN_TOOL_CATALOG, BUILTIN_PLUGIN_TOOL_GROUPS } from '@shared/ai/builtinPluginTools'

import { builtinAgentPlugins, builtinToolDefaults } from '../builtinPluginCatalog'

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
})
