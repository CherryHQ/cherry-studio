import { resolveEffectiveLocalRuntimeCapabilities } from '@shared/ai/agentRuntimeCapabilities'
import {
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_DELIVERIES_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_RENAME_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import {
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME,
  CONFIG_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME,
  CRON_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_MANAGE_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  NOTIFY_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import type { ClaudeToolCategory } from '@shared/ai/claudecode/toolRegistry'
import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentType } from '@shared/data/types/agent'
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

export const SCHEDULES_PLUGIN_SKILL_TOOLS = {
  'cherry-schedules': [CRON_TOOL_NAME],
  'cherry-notifications': [NOTIFY_TOOL_NAME]
} as const

export const WORKSPACE_PLUGIN_SKILL_TOOLS = {
  'cherry-agent-management': [
    CONFIG_TOOL_NAME,
    CONFIG_UPDATE_TOOL_NAME,
    AGENT_CREATE_TOOL_NAME,
    ASSISTANT_CREATE_TOOL_NAME,
    'create_agent',
    'create_assistant',
    'update_agent'
  ],
  'cherry-agent-collaboration': [
    SESSION_LIST_TOOL_NAME,
    'agent_list',
    SESSION_SEARCH_TOOL_NAME,
    SESSION_READ_TOOL_NAME,
    SESSION_RENAME_TOOL_NAME,
    SESSION_CREATE_TOOL_NAME,
    DELEGATION_CANCEL_TOOL_NAME,
    AGENT_DELEGATE_TOOL_NAME,
    SESSION_DELIVERIES_TOOL_NAME,
    SESSION_SEND_TOOL_NAME
  ]
} as const

export const EXTENSIONS_PLUGIN_SKILL_TOOLS = {
  'cherry-cli-manager': ['cli_list', 'cli_search', 'cli_install'],
  'find-skills': ['search_skills', 'install_skill']
} as const

export type BuiltinPluginSkillRequirement =
  | { readonly standalone: true }
  | { readonly group: string }
  | { readonly server: string; readonly tools: readonly string[] }

const WORKSPACE_NON_HOST_TOOLS = new Set(['create_agent', 'create_assistant', 'update_agent'])

/** Browser-safe skill-to-tool requirements shared by the creation wizard and plugin parity tests. */
export const BUILTIN_PLUGIN_SKILL_REQUIREMENTS: Readonly<Record<string, BuiltinPluginSkillRequirement>> = {
  'cherry-browser': { group: BROWSER_TOOL_GROUP },
  'cherry-computer': { group: COMPUTER_USE_TOOL_GROUP },
  'cherry-schedules': { server: CHERRY_MCP_SERVER.SCHEDULES, tools: SCHEDULES_PLUGIN_SKILL_TOOLS['cherry-schedules'] },
  'cherry-notifications': {
    server: CHERRY_MCP_SERVER.SCHEDULES,
    tools: SCHEDULES_PLUGIN_SKILL_TOOLS['cherry-notifications']
  },
  'cherry-agent-management': {
    server: CHERRY_MCP_SERVER.WORKSPACE,
    tools: WORKSPACE_PLUGIN_SKILL_TOOLS['cherry-agent-management'].filter((tool) => !WORKSPACE_NON_HOST_TOOLS.has(tool))
  },
  'cherry-agent-collaboration': {
    server: CHERRY_MCP_SERVER.WORKSPACE,
    tools: WORKSPACE_PLUGIN_SKILL_TOOLS['cherry-agent-collaboration']
  },
  'cherry-knowledge-base': {
    server: CHERRY_MCP_SERVER.KNOWLEDGE,
    tools: [KB_LIST_TOOL_NAME, KB_SEARCH_TOOL_NAME, KB_READ_TOOL_NAME, KB_MANAGE_TOOL_NAME]
  },
  'cherry-web-search': {
    server: CHERRY_MCP_SERVER.WEB_SEARCH,
    tools: [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME]
  },
  'cherry-cli-manager': {
    server: CHERRY_MCP_SERVER.EXTENSIONS,
    tools: EXTENSIONS_PLUGIN_SKILL_TOOLS['cherry-cli-manager']
  },
  'find-skills': {
    server: CHERRY_MCP_SERVER.EXTENSIONS,
    tools: EXTENSIONS_PLUGIN_SKILL_TOOLS['find-skills']
  },
  'skill-creator': { standalone: true },
  'office-transform': { standalone: true }
}

/**
 * Expand an agent's persisted `disabledTools` with structural exclusions for config-time skill
 * eligibility (local runtimes without session MCP cannot expose Cherry-hosted MCP or automation skills).
 */
export function resolveEffectiveSkillDisabledTools(
  agentType: AgentType,
  disabledTools: readonly string[] = [],
  options?: {
    readonly localRuntime?: { readonly presetId?: string } | null
    /** Treat a local agent without `localRuntime` as lacking session MCP (used for persisted agents). */
    readonly requireLocalRuntime?: boolean
  }
): string[] {
  const effective = [...disabledTools]
  if (agentType !== 'local') return effective
  const runtime = options?.localRuntime
  const supportsSessionMcp =
    runtime != null
      ? resolveEffectiveLocalRuntimeCapabilities(runtime).supportsSessionMcp
      : options?.requireLocalRuntime !== true
  if (!supportsSessionMcp) {
    for (const tool of [COMPUTER_USE_TOOL_GROUP, BROWSER_TOOL_GROUP, 'mcp__*']) {
      if (!effective.includes(tool)) effective.push(tool)
    }
  }
  return effective
}

/** Check whether a builtin skill remains usable under the target agent's effective disabled tools. */
export function isBuiltinSkillAllowedByTools(
  skill: { source: string; folderName?: string | null; namespace?: string | null },
  effectiveDisabledTools: readonly string[]
): boolean {
  if (skill.source !== 'builtin' || skill.namespace != null) return true
  const req = BUILTIN_PLUGIN_SKILL_REQUIREMENTS[(skill.folderName ?? '').toLowerCase()]
  if (!req || 'standalone' in req) return true
  if ('group' in req) return !effectiveDisabledTools.includes(req.group)
  if (!effectiveDisabledTools.length) return true
  return req.tools.some(
    (tool) => !isAgentMcpToolDisabled(buildRawMcpToolName(req.server, tool), effectiveDisabledTools)
  )
}
