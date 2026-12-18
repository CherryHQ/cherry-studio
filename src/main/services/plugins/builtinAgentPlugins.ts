import { application } from '@application'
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
  const preferences = application.get('PreferenceService')
  return {
    browserEnabled: preferences.get(browserPlugin.preference),
    computerUseEnabled: preferences.get(computerUsePlugin.preference)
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
    webSearchEnabled: context.webSearchEnabled && isBuiltinEnabled(webPlugin.id)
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
    return !owner || isBuiltinEnabled(owner.id)
  })
}

const assistantOwners = new Map<string, string>()
for (const plugin of builtinAgentPlugins) {
  if (!('mcp' in plugin)) continue
  for (const endpoint of [plugin.mcp, ...('hostMcp' in plugin ? [plugin.hostMcp] : [])]) {
    if (endpoint.name !== CHERRY_MCP_SERVER.ASSISTANT) continue
    for (const tool of endpoint.tools) assistantOwners.set(tool, plugin.id)
  }
}

export function isAssistantToolEnabled(name: string) {
  const owner = assistantOwners.get(name)
  return owner !== undefined && isBuiltinEnabled(owner)
}

export function isCherryToolEnabled(name: string) {
  const owners = [...cherryToolPlugins, ...sessionPlugins].filter((plugin) =>
    plugin.mcp.tools.some((tool) => tool === name)
  )
  return !owners.length || owners.some((owner) => owner === genUiPlugin || isBuiltinEnabled(owner.id))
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
  const disabled = application.get('PreferenceService').get('feature.plugins.disabled_ids')
  return !disabled?.includes(pluginId)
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
          available.length === plugin.mcp.tools.length
            ? plugin.mcp.instructions
            : `${plugin.displayName} tools available in this session: ${available.join(', ')}.`
        ]
      })
      .join('\n\n') || undefined
  )
}
