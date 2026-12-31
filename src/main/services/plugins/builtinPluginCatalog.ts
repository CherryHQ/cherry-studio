import { appPlugin, appMcp, doctorInstructions } from './builtin/app/plugin'
import { browserPlugin } from './builtin/browser/plugin'
import { codeMatePlugin, cliSkills } from './builtin/codeMate/plugin'
import { computerUsePlugin } from './builtin/computerUse/plugin'
import { extensionsPlugin, extensionsMcp } from './builtin/extensions/plugin'
import { filesPlugin, filesMcp } from './builtin/files/plugin'
import { genUiPlugin, genUiMcp } from './builtin/genUi/plugin'
import { imagePlugin } from './builtin/imageGeneration/plugin'
import { knowledgePlugin, knowledgeMcp } from './builtin/knowledge/plugin'
import { liveInterpreterPlugin } from './builtin/liveInterpreter/plugin'
import { schedulesPlugin, schedulesMcp } from './builtin/schedules/plugin'
import { webPlugin } from './builtin/webSearch/plugin'
import {
  AGENT_LIST_TOOL_NAME,
  MEMORY_TOOL_NAME,
  memoryInstructions,
  workspaceMcp,
  workspacePlugin
} from './builtin/workspace/plugin'

export {
  AGENT_LIST_TOOL_NAME,
  MEMORY_TOOL_NAME,
  appMcp,
  appPlugin,
  browserPlugin,
  cliSkills,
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
}

export const automationPlugins = [browserPlugin, computerUsePlugin] as const

export const builtinAgentPlugins = [
  workspacePlugin,
  knowledgePlugin,
  schedulesPlugin,
  extensionsPlugin,
  filesPlugin,
  appPlugin,
  webPlugin,
  imagePlugin,
  genUiPlugin,
  ...automationPlugins,
  codeMatePlugin,
  liveInterpreterPlugin
] as const

export type BuiltinPlugin = (typeof builtinAgentPlugins)[number]
export type ToolPreset = {
  serverName: string
  toolName: string
  autoApprove: boolean
  alwaysAsk: boolean
  owner: string
  readOnly: boolean
  interactiveOnly: boolean
  componentKeys: ReadonlyMap<string, string>
}
const defaults = new Map<string, ToolPreset>()
export const builtinToolDefaults: ReadonlyMap<string, ToolPreset> = defaults

for (const plugin of builtinAgentPlugins) {
  for (const endpoint of plugin.mcpServers) {
    for (const tool of endpoint.tools) {
      const interactiveOnly =
        'interactiveOnlyTools' in endpoint && endpoint.interactiveOnlyTools.some((name) => name === tool)
      const key = endpoint.name + '/' + tool
      const readOnly = 'readOnlyTools' in endpoint && endpoint.readOnlyTools.some((name) => name === tool)
      const alwaysAsk = 'alwaysAskTools' in endpoint && endpoint.alwaysAskTools.some((name) => name === tool)
      const autoApprove =
        !alwaysAsk && !('promptTools' in endpoint && endpoint.promptTools.some((name) => name === tool))
      const owner = 'sharedApprovalWith' in endpoint ? endpoint.sharedApprovalWith : plugin.id
      const previous = defaults.get(key)
      if (
        previous &&
        (previous.autoApprove !== autoApprove ||
          previous.alwaysAsk !== alwaysAsk ||
          previous.owner !== owner ||
          previous.readOnly !== readOnly ||
          previous.interactiveOnly !== interactiveOnly)
      )
        throw new Error('Conflicting tool preset for ' + key)
      defaults.set(key, {
        serverName: endpoint.name,
        toolName: tool,
        autoApprove,
        alwaysAsk,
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

/** Applies when the plugin's row is created. From then on the row decides. */
export function isBuiltinEnabledByDefault(pluginId: string): boolean {
  const plugin = builtinAgentPlugins.find((p) => p.id === pluginId)
  return !(plugin && 'defaultEnabled' in plugin) || plugin.defaultEnabled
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
