import { describe, expect, it } from 'vitest'

import { BUILTIN_PLUGIN_TOOL_CATALOG, BUILTIN_PLUGIN_TOOL_GROUPS } from '@shared/ai/builtinPluginTools'

import { builtinAgentPlugins } from '../builtinPluginCatalog'

describe('builtin plugin tool catalog', () => {
  it('matches every tool declared by the built-in plugin manifests', () => {
    const manifestEntries = builtinAgentPlugins.flatMap((plugin) => {
      const servers = plugin.mcpServers as unknown as readonly { name: string; tools: readonly string[] }[]
      return servers
        .filter((mcp) => mcp.name !== 'automation')
        .flatMap((mcp) => mcp.tools.map((tool) => ({ key: `${mcp.name}/${tool}`, pluginId: plugin.id })))
    })
    const catalogEntries = BUILTIN_PLUGIN_TOOL_CATALOG.map((entry) => ({
      key: `${entry.server}/${entry.tool}`,
      pluginId: entry.pluginId
    }))

    expect(catalogEntries).toHaveLength(manifestEntries.length)
    expect(catalogEntries.map((entry) => entry.key).sort()).toEqual(manifestEntries.map((entry) => entry.key).sort())
    for (const entry of catalogEntries) {
      expect(manifestEntries.find((manifest) => manifest.key === entry.key)?.pluginId).toBe(entry.pluginId)
    }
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
