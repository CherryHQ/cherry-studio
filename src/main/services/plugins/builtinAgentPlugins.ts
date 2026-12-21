import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import {
  allowsComponent,
  allowsMcpTool,
  builtinPluginService,
  isBuiltinEnabled,
  isSkillDisabled,
  pluginToolSettings
} from '@data/services/BuiltinPluginService'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { CHERRY_MCP_SERVER, buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'

import { buildCitationInstructions } from './builtin/citationInstructions'
import type { GuidanceContext } from './builtin/guidance'
import { knowledgeMcp } from './builtin/knowledgeBase/plugin'
import {
  type automationPlugins,
  browserPlugin,
  builtinAgentPlugins,
  builtinToolDefaults,
  cherryToolPlugins,
  computerUsePlugin,
  genUiPlugin,
  knowledgePlugin,
  notificationsPlugin,
  sessionPlugins,
  webPlugin,
  type BuiltinPlugin,
  type serverPlugins
} from './builtinPluginCatalog'

export { allowsBuiltinSkill, allowsMcpTool, isBuiltinEnabled } from '@data/services/BuiltinPluginService'
export {
  automationPlugins,
  builtinAgentPlugins,
  builtinPreference,
  codeMatePlugin,
  artifactsPlugin,
  office,
  memoryPlugin,
  skillManagerPlugin,
  mcpManagerPlugin,
  assistantPlugin,
  feedbackPlugin,
  doctorPlugin,
  assistantFilesPlugin,
  eventsPlugin,
  schedules,
  browserPlugin,
  computerUsePlugin,
  genUiPlugin,
  imagePlugin,
  webPlugin,
  knowledgePlugin,
  cliPlugin,
  notificationsPlugin,
  collaborationPlugin,
  onboardingPlugin,
  managementPlugin,
  AGENT_LIST_TOOL_NAME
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

const citationSources = cherryToolPlugins.flatMap(({ mcpServers }) =>
  mcpServers.flatMap((mcp) => ('citations' in mcp ? [mcp] : []))
)
export const citableToolNames: ReadonlySet<string> = new Set(citationSources.flatMap((mcp) => [...mcp.citations]))

// SDKs with native tools and prompt previews use the same sections as MCP initialization.
export function builtinMcpGuidance(context: GuidanceContext) {
  let hint = context.toolCallHint
  const sections = builtinAgentPlugins.flatMap(({ mcpServers }) =>
    mcpServers.flatMap((mcp) => {
      if (!('guidance' in mcp)) return []
      const { key, render } = mcp.guidance
      let text = render(context)
      if (!text) return []
      if (hint && 'usesToolCallHint' in mcp.guidance && context.overrides?.[key] === undefined) {
        text += '\n\n' + hint
        hint = undefined
      }
      return [[key, 'guidance', text] as const]
    })
  )
  const lookups = citationSources.flatMap((mcp) => {
    if (mcp === knowledgeMcp && !context.includeKnowledgeCitations && !context.citableTools) return []
    const tools = mcp.citations
      .map((name) =>
        context.citableTools ? context.citableTools.includes(name) && name : context.referenceTool?.(mcp.name, name)
      )
      .filter(Boolean)
    return tools.length ? [tools.join(' / ')] : []
  })
  const citations = buildCitationInstructions(lookups)
  return citations ? [...sections, ['citations', 'guidance', citations] as const] : sections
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

function toBuiltinPreset(id: string) {
  const plugin = builtinAgentPlugins.find((candidate) => candidate.id === id)
  return {
    id,
    enabled: id !== 'builtin.github' && id !== 'builtin.vcs',
    skills: plugin ? [...plugin.skills, ...('roleSkills' in plugin ? plugin.roleSkills : [])] : [],
    servers: plugin?.mcpServers.map(({ key, name }) => ({ key, name })) ?? []
  }
}

export function initializeBuiltinPlugins(ids: readonly string[]) {
  builtinPluginService.initialize(ids.map(toBuiltinPreset))
}

export function restoreBuiltinPlugin(id: string): boolean {
  return builtinPluginService.register(toBuiltinPreset(id))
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
    interactiveOnly: preset.interactiveOnly,
    readOnly: preset.readOnly
  }
}

export function isAssistantToolEnabled(name: string) {
  return builtinToolAccess(CHERRY_MCP_SERVER.ASSISTANT, name)?.enabled ?? false
}

export function assertPluginEnabled(plugin: (typeof builtinAgentPlugins)[number]) {
  if (!isBuiltinEnabled(plugin.id)) throw new Error(plugin.displayName + ' plugin disabled')
}

type DisabledTools = readonly string[] | null | undefined

export function allowsServerPlugin(
  plugin: (typeof serverPlugins)[number],
  mcp: (typeof serverPlugins)[number]['mcpServers'][number],
  disabled: DisabledTools
) {
  return isBuiltinEnabled(plugin.id) && mcp.tools.some((tool) => allowsMcpTool(plugin, mcp, tool, disabled))
}

type CherryMcpOptions = {
  disabledTools?: DisabledTools
  genUiEnabled?: boolean
  resourceCreateEnabled?: boolean
  selfConfigEnabled?: boolean
}

export function allowsCherryTool(name: string, options: CherryMcpOptions) {
  if (name === GEN_UI_TOOL_NAME) return !!options.genUiEnabled
  const kind = getAgentConfigToolKind(CHERRY_MCP_SERVER.CHERRY_TOOLS, name)
  return !kind || !!(kind === 'self_update' ? options.selfConfigEnabled : options.resourceCreateEnabled)
}

export function resolveCherryMcp(options: CherryMcpOptions, hasKnowledgeAccess: boolean, hasRecipients: boolean) {
  const instructions: string[] = []
  const tools: Record<string, string[]> = {}
  type SessionMcp = Extract<(typeof sessionPlugins)[number]['mcpServers'][number], { register: string }>
  type CherryMcp = (typeof cherryToolPlugins)[number]['mcpServers'][number]
  const sessionProviders = new Set<SessionMcp['register']>()
  const providers: CherryMcp['register'][] = []

  function collect(plugin: BuiltinPlugin, mcp: SessionMcp | CherryMcp, keepForDiscovery = false) {
    const enabled = mcp.tools.filter((name) => allowsComponent(plugin.id, mcp.key, name))
    if (!enabled.length) return false
    const names: string[] = enabled.filter(
      (name) =>
        allowsCherryTool(name, options) &&
        !isAgentMcpToolDisabled(buildRawMcpToolName(mcp.name, name), options.disabledTools ?? [])
    )
    if (names.length) {
      tools[plugin.id + '/' + mcp.key] = names
      if ('instructions' in mcp) {
        const text =
          typeof mcp.instructions === 'string' ? mcp.instructions : mcp.instructions((name) => names.includes(name))
        if (text) instructions.push(text)
      }
    }
    return keepForDiscovery || names.length > 0
  }

  for (const plugin of sessionPlugins) {
    if (plugin === notificationsPlugin && !hasRecipients) continue
    if (plugin === genUiPlugin ? !options.genUiEnabled : !isBuiltinEnabled(plugin.id)) continue
    for (const mcp of plugin.mcpServers) {
      if ('register' in mcp && collect(plugin, mcp)) sessionProviders.add(mcp.register)
    }
  }
  for (const plugin of cherryToolPlugins) {
    if ((plugin === knowledgePlugin && !hasKnowledgeAccess) || !isBuiltinEnabled(plugin.id)) continue
    for (const mcp of plugin.mcpServers) {
      // Preserve discovery of aliases even when the Agent excludes every tool from this provider.
      if (collect(plugin, mcp, true)) providers.push(mcp.register)
    }
  }
  return { tools, instructions: instructions.join('\n\n') || undefined, sessionProviders, providers }
}
