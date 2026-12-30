import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import type { ClaudeToolCategory } from '@shared/ai/claudecode/toolRegistry'
import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import type { SettingsPath } from '@shared/data/types/settingsPath'

export type BuiltinPluginToolPreference =
  | 'app.browser.agent_control.enabled'
  | 'app.computer_use.agent_control.enabled'
  | 'chat.gen_ui.enabled'

export interface BuiltinPluginToolEntry {
  server: string
  tool: string
  pluginId: string
  category: ClaudeToolCategory
  requiresKnowledgeScope?: true
  preference?: BuiltinPluginToolPreference
  settingsPath?: SettingsPath
  labelKey?: string
  descriptionKey?: string
}

export interface BuiltinPluginToolGroupEntry {
  kind: 'group'
  id: string
  pluginId: string
  groupTitleKey: string
  labelKey: string
  descriptionKey: string
  preference: BuiltinPluginToolPreference
  settingsPath: SettingsPath
}

/** User-configurable choices shared by the Agent editor and configuration tool. */
export const BUILTIN_PLUGIN_TOOL_CATALOG: readonly BuiltinPluginToolEntry[] = [
  {
    server: 'workspace',
    tool: 'config',
    pluginId: 'builtin.workspace',
    category: 'orchestration'
  },
  {
    server: 'workspace',
    tool: 'memory',
    pluginId: 'builtin.workspace',
    category: 'context'
  },
  {
    server: 'knowledge',
    tool: 'kb_search',
    pluginId: 'builtin.knowledge',
    category: 'context',
    requiresKnowledgeScope: true
  },
  {
    server: 'knowledge',
    tool: 'kb_manage',
    pluginId: 'builtin.knowledge',
    category: 'context',
    requiresKnowledgeScope: true
  },
  {
    server: 'schedules',
    tool: 'cron',
    pluginId: 'builtin.schedules',
    category: 'orchestration'
  },
  {
    server: 'schedules',
    tool: 'notify',
    pluginId: 'builtin.schedules',
    category: 'orchestration'
  },
  {
    server: 'files',
    tool: 'to_markdown',
    pluginId: 'builtin.files',
    category: 'file'
  },
  {
    server: 'web-search',
    tool: 'web_search',
    pluginId: 'builtin.web-search',
    category: 'context'
  },
  {
    server: 'web-search',
    tool: 'web_fetch',
    pluginId: 'builtin.web-search',
    category: 'context'
  },
  {
    server: 'image-generation',
    tool: 'generate_image',
    pluginId: 'builtin.image-generation',
    category: 'media'
  },
  {
    server: 'gen-ui',
    tool: 'render_ui',
    pluginId: 'builtin.gen-ui',
    category: 'context',
    preference: 'chat.gen_ui.enabled',
    settingsPath: '/settings/gen-ui',
    labelKey: 'settings.genUi.title',
    descriptionKey: 'settings.genUi.description'
  }
]

/** Browser and Computer Use are toggled as whole groups, matching their `disabledTools` ids. */
export const BUILTIN_PLUGIN_TOOL_GROUPS: readonly BuiltinPluginToolGroupEntry[] = [
  {
    kind: 'group',
    id: BROWSER_TOOL_GROUP,
    pluginId: 'builtin.browser',
    groupTitleKey: 'settings.browser.title',
    labelKey: 'settings.browser.control',
    descriptionKey: 'settings.browser.controlHelp',
    preference: 'app.browser.agent_control.enabled',
    settingsPath: '/settings/browser'
  },
  {
    kind: 'group',
    id: COMPUTER_USE_TOOL_GROUP,
    pluginId: 'builtin.computer-use',
    groupTitleKey: 'settings.computerUse.title',
    labelKey: 'settings.computerUse.control',
    descriptionKey: 'settings.computerUse.controlHelp',
    preference: 'app.computer_use.agent_control.enabled',
    settingsPath: '/settings/computer-use'
  }
]
