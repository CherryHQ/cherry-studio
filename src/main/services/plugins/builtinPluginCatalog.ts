import { collaborationPlugin, AGENT_LIST_TOOL_NAME } from './builtin/agentCollaboration/plugin'
import { managementPlugin } from './builtin/agentManagement/plugin'
import { artifactsPlugin } from './builtin/artifacts/plugin'
import { assistantFilesPlugin } from './builtin/assistantFiles/plugin'
import { browserPlugin } from './builtin/browser/plugin'
import { assistantPlugin } from './builtin/cherryAssistant/plugin'
import { cliPlugin } from './builtin/cliManager/plugin'
import { codeMatePlugin, cliSkills } from './builtin/codeMate/plugin'
import { computerUsePlugin } from './builtin/computerUse/plugin'
import { doctorPlugin } from './builtin/doctor/plugin'
import { feedbackPlugin } from './builtin/feedback/plugin'
import { genUiPlugin } from './builtin/genUi/plugin'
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

export const serverPlugins = [
  memoryPlugin,
  skillManagerPlugin,
  mcpManagerPlugin,
  assistantPlugin,
  doctorPlugin,
  feedbackPlugin,
  assistantFilesPlugin
] as const

export const automationPlugins = [browserPlugin, computerUsePlugin] as const

export const sessionPlugins = [
  schedules,
  genUiPlugin,
  notificationsPlugin,
  onboardingPlugin,
  managementPlugin,
  collaborationPlugin,
  eventsPlugin
] as const
export const cherryToolPlugins = [office, imagePlugin, webPlugin, knowledgePlugin, cliPlugin, artifactsPlugin] as const
export const builtinAgentPlugins = [
  ...automationPlugins,
  ...sessionPlugins,
  ...cherryToolPlugins,
  ...serverPlugins,
  skillCreatorPlugin,
  codeMatePlugin
] as const

export type BuiltinPlugin = (typeof builtinAgentPlugins)[number]
export type ToolPreset = {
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
    const endpointInteractiveOnly = 'interactiveOnly' in endpoint && endpoint.interactiveOnly
    for (const tool of endpoint.tools) {
      const interactiveOnly =
        endpointInteractiveOnly ||
        ('interactiveOnlyTools' in endpoint && endpoint.interactiveOnlyTools.some((name) => name === tool))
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

export function builtinPreference(pluginId: string) {
  const plugin = builtinAgentPlugins.find((p) => p.id === pluginId)
  return plugin && 'preference' in plugin ? plugin.preference : undefined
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
