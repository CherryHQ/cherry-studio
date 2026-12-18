import { application } from '@application'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpToolService } from '@data/services/McpToolService'
import { KB_LIST_TOOL_NAME, KB_READ_TOOL_NAME, KB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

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

// These servers carry their own instructions, separate from the shared cherry-tools endpoint.
export function enabledServerPluginIds() {
  return [...serverPlugins, artifactsPlugin, onboardingPlugin]
    .filter((plugin) => isBuiltinEnabled(plugin.id))
    .map((plugin) => plugin.id)
}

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
const citationSources = cherryToolPlugins.flatMap(({ mcp }) => ('citations' in mcp ? [mcp] : []))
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
  const sections = builtinAgentPlugins.flatMap((plugin) => {
    if (!('mcp' in plugin) || !('guidance' in plugin.mcp)) return []
    const { key, render } = plugin.mcp.guidance
    const text = render(context)
    return text ? [[key, 'guidance', text] as const] : []
  })
  const lookups = citationSources.flatMap((mcp) => {
    if (mcp === knowledgePlugin.mcp && !context.includeKnowledgeCitations && !context.citableTools) return []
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
type PluginWithMcp = Extract<BuiltinPlugin, { mcp: unknown }>
const owners = new Map<string, PluginWithMcp[]>()
type ToolPreset = {
  serverName: string
  toolName: string
  autoApprove: boolean
  owner: string
  interactiveOnly: boolean
}
const defaults = new Map<string, ToolPreset>()
export const builtinToolDefaults: ReadonlyMap<string, ToolPreset> = defaults
const components = new Map<string, string>()

for (const plugin of builtinAgentPlugins) {
  if (!('mcp' in plugin)) continue
  for (const endpoint of [plugin.mcp, ...('hostMcp' in plugin ? [plugin.hostMcp] : [])]) {
    components.set(plugin.id + '/' + endpoint.name, endpoint === plugin.mcp ? 'mcp' : 'hostMcp')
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
      defaults.set(key, { serverName: endpoint.name, toolName: tool, autoApprove, owner, interactiveOnly })
      owners.set(key, [...(owners.get(key) ?? []), plugin])
    }
  }
}

// Persist the declaration slot, so changing a transport name never invalidates user choices.
export function builtinServerKey(id: string, server: string) {
  const key = components.get(id + '/' + server)
  if (!key) throw new Error('Unknown built-in component ' + id + '/' + server)
  return key
}

export function initializeBuiltinPlugins(ids: readonly string[]) {
  builtinPluginService.initialize(
    ids.map((id) => {
      const plugin = builtinAgentPlugins.find((candidate) => candidate.id === id)
      const servers = plugin && 'mcp' in plugin ? [plugin.mcp, ...('hostMcp' in plugin ? [plugin.hostMcp] : [])] : []
      return {
        id,
        enabled: id !== 'builtin.github' && id !== 'builtin.vcs',
        skills: plugin ? [...plugin.skills, ...('roleSkills' in plugin ? plugin.roleSkills : [])] : [],
        servers: servers.map(({ name }) => ({ key: builtinServerKey(id, name), name }))
      }
    })
  )
}

export function builtinComponentSignature() {
  return builtinPluginService.signature()
}

export function isSkillDisabled(id: string, name: string) {
  return builtinPluginService.get(id).components.disabledSkills?.includes(name) ?? false
}

function allowsComponent(id: string, server: string, tool: string) {
  const { disabledServers, tools } = builtinPluginService.get(id).components
  const key = builtinServerKey(id, server)
  return !disabledServers?.includes(key) && mcpToolService.resolve(tools?.[key]?.[tool]).enabled
}

export function isPluginToolEnabled(plugin: PluginWithMcp, tool: string) {
  return isBuiltinEnabled(plugin.id) && allowsComponent(plugin.id, plugin.mcp.name, tool)
}

export function pluginAutoApproval(server: string, tool: string) {
  const preset = builtinToolDefaults.get(server + '/' + tool)
  if (!preset) return undefined
  const key = builtinServerKey(preset.owner, server)
  return mcpToolService.resolve(builtinPluginService.get(preset.owner).components.tools?.[key]?.[tool], preset)
    .autoApprove
}

export function isAssistantToolEnabled(name: string) {
  const server = CHERRY_MCP_SERVER.ASSISTANT
  return (
    owners.get(server + '/' + name)?.some(({ id }) => isBuiltinEnabled(id) && allowsComponent(id, server, name)) ??
    false
  )
}

export function isCherryToolEnabled(name: string) {
  return (
    owners
      .get(CHERRY_MCP_SERVER.CHERRY_TOOLS + '/' + name)
      ?.some(
        (plugin) =>
          (plugin === genUiPlugin || isBuiltinEnabled(plugin.id)) && allowsComponent(plugin.id, plugin.mcp.name, name)
      ) ?? true
  )
}

// Other tools on shared servers (e.g. remote MCP skills) belong to the host.
export function allowsBuiltinComponent(server: string, name: string) {
  const candidates = owners.get(server + '/' + name)
  if (!candidates) return true
  return candidates.some(
    (plugin) => (candidates.length === 1 || isBuiltinEnabled(plugin.id)) && allowsComponent(plugin.id, server, name)
  )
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
  const owner = owners.get(mcp.name + '/' + tool)?.find((plugin) => plugin.mcp === mcp)
  if (owner && !allowsComponent(owner.id, mcp.name, tool)) return false
  const server = `mcp__${mcp.name.replaceAll('-', '_')}`
  const rules = ['mcp__*', server, `${server}__*`, `${server}__${tool}`]
  // The knowledge search restriction covers the whole read group, including list and read.
  if (tool === KB_LIST_TOOL_NAME || tool === KB_READ_TOOL_NAME) rules.push(`${server}__${KB_SEARCH_TOOL_NAME}`)
  return !disabled?.some((rule) => rules.includes(rule.replaceAll('-', '_')))
}

export function allowsServerPlugin(plugin: (typeof serverPlugins)[number], disabled: DisabledTools) {
  return isBuiltinEnabled(plugin.id) && plugin.mcp.tools.some((tool) => allowsMcpTool(plugin.mcp, tool, disabled))
}

export function allowsBuiltinSkill(skill: Parameters<typeof builtinSkillOwner>[0], disabled: DisabledTools) {
  const owner = builtinSkillOwner(skill)
  if (owner && isSkillDisabled(owner.id, skill.folderName.toLowerCase())) return false
  // Office editing works independently of the document reader.
  if (!owner || owner === office || !('mcp' in owner)) return true
  if ('group' in owner) return !disabled?.includes(owner.group) && allowsMcpTool(owner.mcp, 'js', disabled)
  return owner.mcp.tools.some((tool) => allowsMcpTool(owner.mcp, tool, disabled))
}

export function sessionMcpPlugins(disabled?: DisabledTools, genUiEnabled = false, hasRecipients = false) {
  return sessionPlugins.filter(
    (plugin) =>
      (plugin !== notificationsPlugin || hasRecipients) &&
      (plugin.id === genUiPlugin.id ? genUiEnabled : isBuiltinEnabled(plugin.id)) &&
      plugin.mcp.tools.some((tool) => allowsMcpTool(plugin.mcp, tool, disabled))
  )
}

export function enabledCherryToolPlugins(disabled?: DisabledTools, hasKnowledgeAccess = true) {
  return cherryToolPlugins.filter(
    (plugin) =>
      (plugin !== knowledgePlugin || hasKnowledgeAccess) &&
      isBuiltinEnabled(plugin.id) &&
      plugin.mcp.tools.some((tool) => allowsMcpTool(plugin.mcp, tool, disabled))
  )
}

export function sessionMcpInstructions(disabled?: DisabledTools, hasKnowledgeAccess = true, hasRecipients = false) {
  return (
    [...sessionMcpPlugins(disabled, false, hasRecipients), ...enabledCherryToolPlugins(disabled, hasKnowledgeAccess)]
      .flatMap((plugin) => {
        if (!('instructions' in plugin.mcp)) return []
        const available = plugin.mcp.tools.filter((tool) => allowsMcpTool(plugin.mcp, tool, disabled))
        return [
          available.length === plugin.mcp.tools.length &&
          !plugin.skills.some((skill) => isSkillDisabled(plugin.id, skill))
            ? plugin.mcp.instructions
            : `${plugin.displayName} tools available in this session: ${available.join(', ')}.`
        ]
      })
      .join('\n\n') || undefined
  )
}
