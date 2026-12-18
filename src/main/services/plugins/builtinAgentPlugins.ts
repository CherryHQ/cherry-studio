import { application } from '@application'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpToolService } from '@data/services/McpToolService'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { CHERRY_MCP_SERVER, buildRawMcpToolName, isAgentMcpGroupDisabled } from '@shared/ai/tools/cherryToolIdentity'

import { collaborationPlugin, AGENT_LIST_TOOL_NAME } from './builtin/agentCollaboration/plugin'
import { managementPlugin } from './builtin/agentManagement/plugin'
import { artifactsPlugin } from './builtin/artifacts/plugin'
import { assistantFilesPlugin } from './builtin/assistantFiles/plugin'
import { browserPlugin } from './builtin/browser/plugin'
import { assistantPlugin } from './builtin/cherryAssistant/plugin'
import { buildCitationInstructions } from './builtin/citationInstructions'
import { cliPlugin } from './builtin/cliManager/plugin'
import { codeMatePlugin, cliSkills } from './builtin/codeMate/plugin'
import { computerUsePlugin } from './builtin/computerUse/plugin'
import { doctorPlugin } from './builtin/doctor/plugin'
import { feedbackPlugin } from './builtin/feedback/plugin'
import { genUiPlugin } from './builtin/genUi/plugin'
import type { GuidanceContext } from './builtin/guidance'
import { imagePlugin } from './builtin/imageGeneration/plugin'
import { knowledgeMcp } from './builtin/knowledgeBase/plugin'
import { knowledgePlugin } from './builtin/knowledgeBase/plugin'
import { eventsPlugin } from './builtin/mcpEvents/plugin'
import { mcpManagerPlugin } from './builtin/mcpManager/plugin'
import { memoryPlugin } from './builtin/memory/plugin'
import { notificationsPlugin } from './builtin/notifications/plugin'
import { office } from './builtin/office/plugin'
import { onboardingPlugin } from './builtin/onboarding/plugin'
import { schedules } from './builtin/schedules/plugin'
import { skillCreatorPlugin } from './builtin/skillCreator/plugin'
import { skillManagerPlugin } from './builtin/skillManager/plugin'
import { webPlugin } from './builtin/webSearch/plugin'

export {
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
}

const serverPlugins = [
  memoryPlugin,
  skillManagerPlugin,
  mcpManagerPlugin,
  assistantPlugin,
  doctorPlugin,
  feedbackPlugin,
  assistantFilesPlugin
] as const

export const automationPlugins = [browserPlugin, computerUsePlugin] as const

export function automationPreferences() {
  return {
    browserEnabled: isPluginToolEnabled(browserPlugin, 'js'),
    computerUseEnabled: isPluginToolEnabled(computerUsePlugin, 'js')
  }
}

const sessionPlugins = [
  schedules,
  genUiPlugin,
  notificationsPlugin,
  onboardingPlugin,
  managementPlugin,
  collaborationPlugin,
  eventsPlugin
] as const
const cherryToolPlugins = [office, imagePlugin, webPlugin, knowledgePlugin, cliPlugin, artifactsPlugin] as const
const citationSources = cherryToolPlugins.flatMap(({ mcpServers }) =>
  mcpServers.flatMap((mcp) => ('citations' in mcp ? [mcp] : []))
)
export const citableToolNames: ReadonlySet<string> = new Set(citationSources.flatMap((mcp) => [...mcp.citations]))

export const builtinAgentPlugins = [
  ...automationPlugins,
  ...sessionPlugins,
  ...cherryToolPlugins,
  ...serverPlugins,
  skillCreatorPlugin,
  codeMatePlugin
] as const

// SDKs with native tools and prompt previews use the same sections as MCP initialization.
export function builtinMcpGuidance(context: GuidanceContext) {
  const sections = builtinAgentPlugins.flatMap(({ mcpServers }) =>
    mcpServers.flatMap((mcp) => {
      if (!('guidance' in mcp)) return []
      const { key, render } = mcp.guidance
      const text = render(context)
      return text ? [[key, 'guidance', text] as const] : []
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

type BuiltinPlugin = (typeof builtinAgentPlugins)[number]
type PluginWithMcp = Exclude<BuiltinPlugin, { mcpServers: readonly [] }>
type ToolPreset = {
  serverName: string
  toolName: string
  autoApprove: boolean
  owner: string
  interactiveOnly: boolean
  plugins: readonly BuiltinPlugin[]
}
const defaults = new Map<string, ToolPreset>()
export const builtinToolDefaults: ReadonlyMap<string, ToolPreset> = defaults

for (const plugin of builtinAgentPlugins) {
  for (const endpoint of plugin.mcpServers) {
    const interactiveOnly = 'interactiveOnly' in endpoint && endpoint.interactiveOnly
    for (const tool of endpoint.tools) {
      const key = endpoint.name + '/' + tool
      const autoApprove = !('promptTools' in endpoint && endpoint.promptTools.some((name) => name === tool))
      const owner = 'sharedApprovalWith' in endpoint ? endpoint.sharedApprovalWith : plugin.id
      const previous = defaults.get(key)
      if (
        previous &&
        (previous.autoApprove !== autoApprove ||
          previous.owner !== owner ||
          previous.interactiveOnly !== interactiveOnly)
      )
        throw new Error('Conflicting tool preset for ' + key)
      defaults.set(key, {
        serverName: endpoint.name,
        toolName: tool,
        autoApprove,
        owner,
        interactiveOnly,
        plugins: [...(previous?.plugins ?? []), plugin]
      })
    }
  }
}

// Persist the declaration slot, so changing a transport name never invalidates user choices.
export function builtinServerKey(id: string, server: string) {
  const key = builtinAgentPlugins.find((plugin) => plugin.id === id)?.mcpServers.find((mcp) => mcp.name === server)?.key
  if (!key) throw new Error('Unknown built-in component ' + id + '/' + server)
  return key
}

export function initializeBuiltinPlugins(ids: readonly string[]) {
  builtinPluginService.initialize(
    ids.map((id) => {
      const plugin = builtinAgentPlugins.find((candidate) => candidate.id === id)
      return {
        id,
        enabled: id !== 'builtin.github' && id !== 'builtin.vcs',
        skills: plugin ? [...plugin.skills, ...('roleSkills' in plugin ? plugin.roleSkills : [])] : [],
        servers: plugin?.mcpServers.map(({ key, name }) => ({ key, name })) ?? []
      }
    })
  )
}

export function isSkillDisabled(id: string, name: string) {
  return builtinPluginService.get(id).components.disabledSkills?.includes(name) ?? false
}

// Shared endpoints can use one plugin's approval choice and another's enable switch.
export function pluginToolSettings(id: string, server: string, name: string) {
  const preset = builtinToolDefaults.get(server + '/' + name)
  const owner = preset?.owner ?? id
  const settings = builtinPluginService.get(id).components.tools?.[builtinServerKey(id, server)]?.[name]
  const approval =
    owner === id
      ? settings
      : builtinPluginService.get(owner).components.tools?.[builtinServerKey(owner, server)]?.[name]
  return mcpToolService.resolve({ enabled: settings?.enabled, autoApprove: approval?.autoApprove }, preset)
}

function allowsComponent(id: string, server: string, name: string, settings = pluginToolSettings(id, server, name)) {
  return (
    !builtinPluginService.get(id).components.disabledServers?.includes(builtinServerKey(id, server)) && settings.enabled
  )
}

export function isPluginToolEnabled(plugin: PluginWithMcp, tool: string) {
  return (
    isBuiltinEnabled(plugin.id) &&
    plugin.mcpServers.some(
      (mcp) => mcp.tools.some((name) => name === tool) && allowsComponent(plugin.id, mcp.name, tool)
    )
  )
}

// Unowned tools on shared endpoints (tasks and remote Skills) are resolved by the host.
export function builtinToolAccess(server: string, name: string) {
  const key = server + '/' + name
  const preset = builtinToolDefaults.get(key)
  if (!preset) return undefined
  const settings = pluginToolSettings(preset.owner, server, name)
  const enabled = preset.plugins.some((plugin) => {
    if (!isBuiltinEnabled(plugin.id)) return false
    return allowsComponent(plugin.id, server, name, plugin.id === preset.owner ? settings : undefined)
  })
  return { enabled, autoApprove: settings.autoApprove, interactiveOnly: preset.interactiveOnly }
}

export function isAssistantToolEnabled(name: string) {
  return builtinToolAccess(CHERRY_MCP_SERVER.ASSISTANT, name)?.enabled ?? false
}

export function assertPluginEnabled(plugin: (typeof builtinAgentPlugins)[number]) {
  if (!isBuiltinEnabled(plugin.id)) throw new Error(plugin.displayName + ' plugin disabled')
}

export function builtinPreference(pluginId: string) {
  const plugin = builtinAgentPlugins.find((p) => p.id === pluginId)
  return plugin && 'preference' in plugin ? plugin.preference : undefined
}

export function isBuiltinEnabled(pluginId: string): boolean {
  const preference = builtinPreference(pluginId)
  if (preference) return application.get('PreferenceService').get(preference) === true
  return builtinPluginService.get(pluginId).enabled
}

export function builtinSkillOwner(skill: { source: string; folderName: string; namespace: string | null }) {
  if (skill.source !== 'builtin') return
  const folder = skill.folderName.toLowerCase()
  if (skill.namespace != null) {
    return cliSkills.some((entry) => entry.folder === folder && entry.namespace === skill.namespace)
      ? codeMatePlugin
      : undefined
  }
  return builtinAgentPlugins.find(
    (plugin) => plugin !== codeMatePlugin && plugin.skills.some((name) => name === folder)
  )
}

type DisabledTools = readonly string[] | null | undefined

export function allowsMcpTool(mcp: { name: string }, tool: string, disabled: DisabledTools) {
  const owner = builtinToolDefaults
    .get(mcp.name + '/' + tool)
    ?.plugins.find((plugin) => plugin.mcpServers.some((endpoint) => endpoint === mcp))
  if (owner && !allowsComponent(owner.id, mcp.name, tool)) return false
  const server = `mcp__${mcp.name.replaceAll('-', '_')}`
  const rules = ['mcp__*', server, `${server}__*`, `${server}__${tool}`]
  if (disabled?.length && isAgentMcpGroupDisabled(buildRawMcpToolName(mcp.name, tool), disabled)) return false
  return !disabled?.some((rule) => rules.includes(rule.replaceAll('-', '_')))
}

export function allowsServerPlugin(
  plugin: (typeof serverPlugins)[number],
  mcp: (typeof serverPlugins)[number]['mcpServers'][number],
  disabled: DisabledTools
) {
  return isBuiltinEnabled(plugin.id) && mcp.tools.some((tool) => allowsMcpTool(mcp, tool, disabled))
}

export function allowsBuiltinSkill(skill: Parameters<typeof builtinSkillOwner>[0], disabled: DisabledTools) {
  const owner = builtinSkillOwner(skill)
  if (owner && isSkillDisabled(owner.id, skill.folderName.toLowerCase())) return false
  // Office editing works independently of the document reader.
  if (!owner || owner === office || !owner.mcpServers.length) return true
  if ('group' in owner)
    return !disabled?.includes(owner.group) && owner.mcpServers.some((mcp) => allowsMcpTool(mcp, 'js', disabled))
  return owner.mcpServers.some((mcp) => mcp.tools.some((tool) => allowsMcpTool(mcp, tool, disabled)))
}

export function sessionMcpPlugins(disabled?: DisabledTools, genUiEnabled = false, hasRecipients = false) {
  return sessionPlugins.flatMap((plugin) => {
    if (plugin === notificationsPlugin && !hasRecipients) return []
    if (plugin === genUiPlugin ? !genUiEnabled : !isBuiltinEnabled(plugin.id)) return []
    return plugin.mcpServers.flatMap((mcp) =>
      'register' in mcp && mcp.tools.some((tool) => allowsMcpTool(mcp, tool, disabled)) ? [{ plugin, mcp }] : []
    )
  })
}

export function enabledCherryToolPlugins(disabled?: DisabledTools, hasKnowledgeAccess = true) {
  return cherryToolPlugins.flatMap((plugin) => {
    if ((plugin === knowledgePlugin && !hasKnowledgeAccess) || !isBuiltinEnabled(plugin.id)) return []
    return plugin.mcpServers.flatMap((mcp) =>
      mcp.tools.some((tool) => allowsMcpTool(mcp, tool, disabled)) ? [{ plugin, mcp }] : []
    )
  })
}

export function resolveCherryMcp(
  options: {
    disabledTools?: DisabledTools
    genUiEnabled?: boolean
    resourceCreateEnabled?: boolean
    selfConfigEnabled?: boolean
  },
  hasKnowledgeAccess: boolean,
  hasRecipients: boolean
) {
  const { disabledTools } = options
  const contributions = [
    ...sessionMcpPlugins(disabledTools, options.genUiEnabled, hasRecipients),
    ...enabledCherryToolPlugins(disabledTools, hasKnowledgeAccess)
  ]
  const instructions: string[] = []
  const tools: Record<string, string[]> = {}
  for (const { plugin, mcp } of contributions) {
    const names = mcp.tools.filter((name) => {
      if (!allowsMcpTool(mcp, name, disabledTools)) return false
      const kind = getAgentConfigToolKind(mcp.name, name)
      return !kind || (kind === 'self_update' ? options.selfConfigEnabled : options.resourceCreateEnabled)
    })
    if (!names.length) continue
    tools[plugin.id + '/' + mcp.key] = names
    if (!('instructions' in mcp)) continue
    const text =
      typeof mcp.instructions === 'string' ? mcp.instructions : mcp.instructions((name) => names.includes(name))
    if (text) instructions.push(text)
  }
  return { tools, instructions: instructions.join('\n\n') || undefined }
}
