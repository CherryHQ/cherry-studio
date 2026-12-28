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
  exposure: 'user' | 'internal'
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

const internal = (
  server: string,
  tool: string,
  pluginId: string,
  category: ClaudeToolCategory
): BuiltinPluginToolEntry => ({ server, tool, pluginId, category, exposure: 'internal' })

/**
 * Shared catalog of tools contributed by Cherry's built-in plugins.
 * Main validates this against the plugin manifests in `builtinPluginCatalog`; the renderer uses
 * it for the Agent edit dialog so both runtimes expose the same built-in plugin tools.
 */
export const BUILTIN_PLUGIN_TOOL_CATALOG: readonly BuiltinPluginToolEntry[] = [
  // workspace
  {
    server: 'workspace',
    tool: 'config',
    pluginId: 'builtin.workspace',
    category: 'orchestration',
    exposure: 'user'
  },
  {
    server: 'workspace',
    tool: 'memory',
    pluginId: 'builtin.workspace',
    category: 'context',
    exposure: 'user'
  },
  internal('workspace', 'session_list', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'agent_list', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'session_search', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'session_read', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'session_rename', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'session_create', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'delegation_cancel', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'agent_delegate', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'session_deliveries', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'session_send', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'config_update', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'agent_create', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'assistant_create', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'create_agent', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'create_assistant', 'builtin.workspace', 'orchestration'),
  internal('workspace', 'update_agent', 'builtin.workspace', 'orchestration'),
  // knowledge
  {
    server: 'knowledge',
    tool: 'kb_search',
    pluginId: 'builtin.knowledge',
    category: 'context',
    exposure: 'user',
    requiresKnowledgeScope: true
  },
  {
    server: 'knowledge',
    tool: 'kb_manage',
    pluginId: 'builtin.knowledge',
    category: 'context',
    exposure: 'user',
    requiresKnowledgeScope: true
  },
  internal('knowledge', 'kb_list', 'builtin.knowledge', 'context'),
  internal('knowledge', 'kb_read', 'builtin.knowledge', 'context'),
  // schedules
  {
    server: 'schedules',
    tool: 'cron',
    pluginId: 'builtin.schedules',
    category: 'orchestration',
    exposure: 'user'
  },
  {
    server: 'schedules',
    tool: 'notify',
    pluginId: 'builtin.schedules',
    category: 'orchestration',
    exposure: 'user'
  },
  // extensions
  internal('extensions', 'install_mcp_server', 'builtin.extensions', 'context'),
  internal('extensions', 'search_skills', 'builtin.extensions', 'context'),
  internal('extensions', 'install_skill', 'builtin.extensions', 'context'),
  internal('extensions', 'mcp_events_list', 'builtin.extensions', 'context'),
  internal('extensions', 'mcp_events_watch', 'builtin.extensions', 'context'),
  internal('extensions', 'mcp_events_unwatch', 'builtin.extensions', 'context'),
  internal('extensions', 'cli_list', 'builtin.extensions', 'orchestration'),
  internal('extensions', 'cli_search', 'builtin.extensions', 'orchestration'),
  internal('extensions', 'cli_install', 'builtin.extensions', 'orchestration'),
  // files
  {
    server: 'files',
    tool: 'to_markdown',
    pluginId: 'builtin.files',
    category: 'file',
    exposure: 'user'
  },
  internal('files', 'report_artifacts', 'builtin.files', 'file'),
  internal('files', 'read_file', 'builtin.files', 'file'),
  internal('files', 'save_attachment', 'builtin.files', 'file'),
  internal('files', 'move_to_trash', 'builtin.files', 'file'),
  // app
  internal('app', 'redaction_status', 'builtin.app', 'context'),
  internal('app', 'redaction_overview', 'builtin.app', 'context'),
  internal('app', 'redaction_update', 'builtin.app', 'orchestration'),
  internal('app', 'navigate', 'builtin.app', 'orchestration'),
  internal('app', 'diagnose', 'builtin.app', 'orchestration'),
  internal('app', 'product_info', 'builtin.app', 'context'),
  internal('app', 'apply_setting', 'builtin.app', 'orchestration'),
  internal('app', 'prepare_diagnostic_report', 'builtin.app', 'orchestration'),
  internal('app', 'session', 'builtin.app', 'context'),
  internal('app', 'read_file', 'builtin.app', 'file'),
  internal('app', 'report', 'builtin.app', 'context'),
  internal('app', 'data_api', 'builtin.app', 'context'),
  internal('app', 'preference', 'builtin.app', 'context'),
  internal('app', 'probe_endpoint', 'builtin.app', 'context'),
  internal('app', 'doctor_fix', 'builtin.app', 'orchestration'),
  // web-search
  {
    server: 'web-search',
    tool: 'web_search',
    pluginId: 'builtin.web-search',
    category: 'context',
    exposure: 'user'
  },
  {
    server: 'web-search',
    tool: 'web_fetch',
    pluginId: 'builtin.web-search',
    category: 'context',
    exposure: 'user'
  },
  // image-generation
  {
    server: 'image-generation',
    tool: 'generate_image',
    pluginId: 'builtin.image-generation',
    category: 'media',
    exposure: 'user'
  },
  // gen-ui
  {
    server: 'gen-ui',
    tool: 'render_ui',
    pluginId: 'builtin.gen-ui',
    category: 'context',
    exposure: 'user',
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
