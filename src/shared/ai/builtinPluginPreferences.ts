// A shared MCP endpoint can have multiple owners. Preferences address a contribution, not the endpoint alone.
export const builtinComponentPreference = 'feature.plugins.disabled_components'

export function builtinComponentKeys(pluginId: string) {
  return {
    skill: (name: string) => `${pluginId}/skill/${name}`,
    server: (name: string) => `${pluginId}/mcp/${name}`,
    tool: (server: string, name: string) => `${pluginId}/mcp/${server}/${name}`,
    approval: (server: string, name: string) => `${pluginId}/ask/${server}/${name}`
  }
}
