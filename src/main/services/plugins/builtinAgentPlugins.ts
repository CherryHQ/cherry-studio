import { application } from '@application'
import type { BuiltinPluginPreset, BuiltinPluginSkillPreset } from '@data/services/PluginService'
import { KB_MANAGE_TOOL_NAME, KB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { buildCitationInstructions, buildSynthesisFileBackInstructions } from './builtin/citationInstructions'
import type { GuidanceContext } from './builtin/guidance'
import {
  type automationPlugins,
  browserPlugin,
  builtinAgentPlugins,
  builtinPreference,
  builtinToolDefaults,
  cliSkills,
  codeMatePlugin,
  computerUsePlugin,
  knowledgeMcp,
  webPlugin,
  type BuiltinPlugin
} from './builtinPluginCatalog'
import {
  allowsComponent,
  builtinPluginState,
  isBuiltinEnabled,
  isSkillDisabled,
  pluginToolSettings
} from './builtinPluginState'

export { allowsBuiltinSkill, allowsMcpTool, builtinPluginState, isBuiltinEnabled } from './builtinPluginState'
export {
  AGENT_LIST_TOOL_NAME,
  MEMORY_TOOL_NAME,
  appMcp,
  appPlugin,
  automationPlugins,
  browserPlugin,
  builtinAgentPlugins,
  builtinPreference,
  codeMatePlugin,
  computerUsePlugin,
  doctorInstructions,
  extensionsMcp,
  extensionsPlugin,
  filesMcp,
  filesPlugin,
  genUiMcp,
  genUiPlugin,
  imagePlugin,
  knowledgeMcp,
  knowledgePlugin,
  memoryInstructions,
  schedulesMcp,
  schedulesPlugin,
  webPlugin,
  workspaceMcp,
  workspacePlugin
} from './builtinPluginCatalog'

export function isAutomationSurfaceEnabled(plugin: (typeof automationPlugins)[number]) {
  return (
    isBuiltinEnabled(plugin.id) &&
    plugin.mcpServers.some((mcp) => mcp.tools.some((tool) => allowsComponent(plugin.id, mcp.key, tool)))
  )
}

export function automationPreferences() {
  return {
    browserEnabled: isPluginToolEnabled(browserPlugin, 'js'),
    computerUseEnabled: isPluginToolEnabled(computerUsePlugin, 'js')
  }
}

const citationSources = builtinAgentPlugins.flatMap(({ mcpServers }) =>
  mcpServers.flatMap((mcp) => ('citations' in mcp ? [mcp] : []))
)
export const citableToolNames: ReadonlySet<string> = new Set(citationSources.flatMap((mcp) => [...mcp.citations]))

// SDKs with native tools and prompt previews use the same sections as MCP initialization.
export function builtinMcpGuidanceWithServers(context: GuidanceContext) {
  let hint = context.toolCallHint
  const sections: (readonly [string, 'guidance', string, string])[] = []
  for (const plugin of builtinAgentPlugins) {
    for (const mcp of plugin.mcpServers) {
      if (!('guidance' in mcp)) continue
      const entries = Array.isArray(mcp.guidance) ? mcp.guidance : [mcp.guidance]
      for (const { key, render, ...rest } of entries) {
        let text = render(context)
        if (!text) continue
        if (hint && 'usesToolCallHint' in rest && rest.usesToolCallHint && context.overrides?.[key] === undefined) {
          text += '\n\n' + hint
          hint = undefined
        }
        sections.push([key, 'guidance', text, mcp.name] as const)
      }
    }
  }
  // Request-local: the file-back discipline quotes kb_search concept ids, so it must not ride
  // kb_read-only or web-only citation sections (assembleSystemPrompt keeps those tool-scope
  // clean). Both tool references resolve through the same availability mechanism as the rest of
  // the section: the discipline only advertises a write tool the session can actually call,
  // spelled in the runtime's call form (PR #31408 review finding 5).
  let knowledgeSearchRef: string | undefined
  const knowledgeManageRef = context.citableTools
    ? context.citableTools.includes(KB_MANAGE_TOOL_NAME)
      ? KB_MANAGE_TOOL_NAME
      : undefined
    : context.referenceTool?.(knowledgeMcp.name, KB_MANAGE_TOOL_NAME)
  const lookups = citationSources.flatMap((mcp) => {
    if (mcp === knowledgeMcp && !context.includeKnowledgeCitations && !context.citableTools) return []
    const cited = mcp.citations
      .map((name) => ({
        name,
        cited: context.citableTools
          ? context.citableTools.includes(name) && name
          : context.referenceTool?.(mcp.name, name)
      }))
      .filter((entry) => entry.cited)
    if (mcp === knowledgeMcp) {
      const search = cited.find((entry) => entry.name === KB_SEARCH_TOOL_NAME)
      if (search) knowledgeSearchRef = String(search.cited)
    }
    return cited.length ? [cited.map((entry) => String(entry.cited)).join(' / ')] : []
  })
  const citations = buildCitationInstructions(lookups)
  const synthesis = knowledgeSearchRef
    ? buildSynthesisFileBackInstructions(knowledgeSearchRef, knowledgeManageRef)
    : undefined
  const citationsText = citations && synthesis ? `${citations}\n\n${synthesis}` : citations
  if (citationsText) {
    const server =
      context.webSearchEnabled ||
      webPlugin.mcpServers[0].tools.some((tool) => context.referenceTool?.(CHERRY_MCP_SERVER.WEB_SEARCH, tool))
        ? CHERRY_MCP_SERVER.WEB_SEARCH
        : CHERRY_MCP_SERVER.KNOWLEDGE
    sections.push(['citations', 'guidance', citationsText, server] as const)
  }
  return sections
}

export function builtinMcpGuidance(context: GuidanceContext) {
  return builtinMcpGuidanceWithServers(context).map(([key, kind, text]) => [key, kind, text] as const)
}

// Native search still needs a local date when the user has switched off Cherry's web tools.
export function builtinChatGuidance(
  context: Pick<GuidanceContext, 'citableTools' | 'genUiTool' | 'webSearchEnabled'>,
  now?: Date
) {
  const sections = builtinMcpGuidance({
    ...context,
    webSearchEnabled: context.webSearchEnabled && isPluginToolEnabled(webPlugin, 'web_search')
  }).map(([, , text]) => text)
  if (context.webSearchEnabled) sections.push(webPlugin.dateContext(now ?? new Date()))
  return sections
}

// Role bundles stay private to the agents that declare them, outside the global skill library.
export function enabledRoleSkills(names: readonly string[] = []) {
  return names.filter((name) => {
    const owner = builtinAgentPlugins.find(
      (plugin) => 'roleSkills' in plugin && plugin.roleSkills.some((skill) => skill === name)
    )
    return !owner || (isBuiltinEnabled(owner.id) && !isSkillDisabled(owner.id, name))
  })
}

type PluginWithMcp = Exclude<BuiltinPlugin, { mcpServers: readonly [] }>

function toBuiltinPreset(id: string): BuiltinPluginPreset {
  const plugin = builtinAgentPlugins.find((candidate) => candidate.id === id)
  const preference = builtinPreference(id)
  const skills: BuiltinPluginSkillPreset[] =
    plugin === codeMatePlugin
      ? cliSkills.map(({ folder, namespace }) => ({ key: folder, namespace }))
      : plugin
        ? [...plugin.skills, ...('roleSkills' in plugin ? plugin.roleSkills : [])].map((key) => ({
            key,
            namespace: null
          }))
        : []
  return {
    id,
    enabled: preference ? application.get('PreferenceService').get(preference) === true : true,
    syncEnabled: Boolean(preference),
    skills,
    servers: plugin?.mcpServers.map(({ key, name }) => ({ key, name })) ?? []
  }
}

export function initializeBuiltinPlugins(ids: readonly string[]) {
  builtinPluginState.initialize(ids.map(toBuiltinPreset))
}

export function restoreBuiltinPlugin(id: string): boolean {
  return builtinPluginState.register(toBuiltinPreset(id))
}

export function isPluginToolEnabled(plugin: PluginWithMcp, tool: string) {
  return (
    isBuiltinEnabled(plugin.id) &&
    plugin.mcpServers.some(
      (mcp) => mcp.tools.some((name) => name === tool) && allowsComponent(plugin.id, mcp.key, tool)
    )
  )
}

// Unowned tools on shared endpoints (tasks and remote Skills) are resolved by the host.
export function builtinToolAccess(server: string, name: string) {
  const key = server + '/' + name
  const preset = builtinToolDefaults.get(key)
  if (!preset) return undefined
  const settings = pluginToolSettings(preset.owner, preset)
  const enabled = [...preset.componentKeys].some(([id, key]) => isBuiltinEnabled(id) && allowsComponent(id, key, name))
  return {
    enabled,
    autoApprove: settings.autoApprove,
    alwaysAsk: preset.alwaysAsk,
    interactiveOnly: preset.interactiveOnly,
    readOnly: preset.readOnly
  }
}

export function isAppToolEnabled(name: string) {
  return builtinToolAccess(CHERRY_MCP_SERVER.APP, name)?.enabled ?? false
}

export function isWorkspaceHostToolEnabled(name: string) {
  return builtinToolAccess(CHERRY_MCP_SERVER.WORKSPACE, name)?.enabled ?? false
}

export function assertPluginEnabled(plugin: (typeof builtinAgentPlugins)[number]) {
  if (!isBuiltinEnabled(plugin.id)) throw new Error(plugin.displayName + ' plugin disabled')
}
