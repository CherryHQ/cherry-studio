import { application } from '@application'
import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpToolService } from '@data/services/McpToolService'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { CHERRY_MCP_SERVER, buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'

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

type BuiltinPlugin = (typeof builtinAgentPlugins)[number]
type PluginWithMcp = Exclude<BuiltinPlugin, { mcpServers: readonly [] }>
type ToolPreset = {
  serverName: string
  toolName: string
  autoApprove: boolean
  owner: string
  readOnly: boolean
  interactiveOnly: boolean
  componentKeys: ReadonlyMap<string, string>
}
const defaults = new Map<string, ToolPreset>()
export const builtinToolDefaults: ReadonlyMap<string, ToolPreset> = defaults

for (const plugin of builtinAgentPlugins) {
  for (const endpoint of plugin.mcpServers) {
    const interactiveOnly = 'interactiveOnly' in endpoint && endpoint.interactiveOnly
    for (const tool of endpoint.tools) {
      const key = endpoint.name + '/' + tool
      const readOnly = 'readOnlyTools' in endpoint && endpoint.readOnlyTools.some((name) => name === tool)
      const autoApprove = !('promptTools' in endpoint && endpoint.promptTools.some((name) => name === tool))
      const owner = 'sharedApprovalWith' in endpoint ? endpoint.sharedApprovalWith : plugin.id
      const previous = defaults.get(key)
      if (
        previous &&
        (previous.autoApprove !== autoApprove ||
          previous.owner !== owner ||
          previous.readOnly !== readOnly ||
          previous.interactiveOnly !== interactiveOnly)
      )
        throw new Error('Conflicting tool preset for ' + key)
      defaults.set(key, {
        serverName: endpoint.name,
        toolName: tool,
        autoApprove,
        owner,
        interactiveOnly,
        readOnly,
        componentKeys: new Map(previous?.componentKeys).set(plugin.id, endpoint.key)
      })
    }
  }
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
export function pluginToolSettings(id: string, preset: ToolPreset) {
  const read = (pluginId: string) => {
    const key = preset.componentKeys.get(pluginId)!
    return builtinPluginService.get(pluginId).components.tools?.[key]?.[preset.toolName]
  }
  const settings = read(id)
  const approval = preset.owner === id ? settings : read(preset.owner)
  return mcpToolService.resolve({ enabled: settings?.enabled, autoApprove: approval?.autoApprove }, preset)
}

function allowsComponent(id: string, key: string, name: string) {
  const { disabledServers, tools } = builtinPluginService.get(id).components
  return !disabledServers?.includes(key) && mcpToolService.resolve(tools?.[key]?.[name]).enabled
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

export function builtinPreference(pluginId: string) {
  const plugin = builtinAgentPlugins.find((p) => p.id === pluginId)
  return plugin && 'preference' in plugin ? plugin.preference : undefined
}

export function isBuiltinEnabled(pluginId: string): boolean {
  if (builtinPluginService.isShadowed(pluginId)) return false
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

export function allowsMcpTool(
  plugin: BuiltinPlugin,
  mcp: { name: string; key: string },
  tool: string,
  disabled: DisabledTools
) {
  if (!allowsComponent(plugin.id, mcp.key, tool)) return false
  return !disabled?.length || !isAgentMcpToolDisabled(buildRawMcpToolName(mcp.name, tool), disabled)
}

export function allowsServerPlugin(
  plugin: (typeof serverPlugins)[number],
  mcp: (typeof serverPlugins)[number]['mcpServers'][number],
  disabled: DisabledTools
) {
  return isBuiltinEnabled(plugin.id) && mcp.tools.some((tool) => allowsMcpTool(plugin, mcp, tool, disabled))
}

export function allowsBuiltinSkill(
  skill: Parameters<typeof builtinSkillOwner>[0],
  disabled: DisabledTools,
  hostTools?: readonly string[]
) {
  const owner = builtinSkillOwner(skill)
  if (owner && isSkillDisabled(owner.id, skill.folderName.toLowerCase())) return false
  // Office editing works independently of the document reader.
  if (!owner || owner === office || !owner.mcpServers.length) return true
  if ('group' in owner)
    return !disabled?.includes(owner.group) && owner.mcpServers.some((mcp) => allowsMcpTool(owner, mcp, 'js', disabled))
  return owner.mcpServers.some((mcp) =>
    mcp.tools.some(
      (tool) =>
        (mcp.name !== CHERRY_MCP_SERVER.ASSISTANT || hostTools?.includes(tool)) &&
        allowsMcpTool(owner, mcp, tool, disabled)
    )
  )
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
