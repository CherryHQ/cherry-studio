/**
 * What each built-in Agent is allowed to reach — declared by the Agent, read by the runtimes.
 *
 * Before this table the same statements ("Cherry Support is closed to its own bundle", "Cherry
 * Assistant has host privileges when local") were re-derived as `builtin_role ===` branches in each
 * runtime, and had already drifted apart. A runtime must not ask which Agent this is; it reads a
 * capability.
 *
 * Declared in TypeScript rather than the bundled `agent.json`: these grant host-level privileges,
 * and keeping them in the type system means a new built-in Agent cannot widen its own reach through
 * a data file. `agent.json` stays the Agent's content (identity, instructions, skills).
 */

import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { type AssistantToolName, DEFAULT_ASSISTANT_TOOL_NAMES } from '@main/ai/toolApproval/assistantToolNames'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'
import type { SandboxOverlay } from '@main/ai/toolApproval/sandboxPolicy'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { BUILTIN_AGENT_ROLE, type BuiltinAgentRole, isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { CONFIG_TOOL_NAME, CRON_TOOL_NAME } from '@shared/ai/builtinTools'
import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import { AGENT_TYPES, type AgentEntity, type AgentType } from '@shared/data/api/schemas/agents'

/**
 * Two independent axes, not one field per call site: what the Agent lets in from the user's side,
 * and what it may reach on the host's side.
 */
export interface AgentCapabilities {
  /**
   * What composes into the session besides the Agent itself. 'open': the user's environment —
   * their installed skills, the skill marketplace, the workspace's `.claude/` plugins and settings
   * files. 'sealed': nothing but what the Agent's own bundle ships, so the Agent behaves the same
   * on every machine. One axis, because a half-sealed Agent has no meaning today: letting the
   * workspace supply plugins but not skills would just be an unreviewed hole in the same boundary.
   */
  environment: 'open' | 'sealed'
  /** Read every knowledge base, not just those bound to the Agent or picked in the composer. */
  allKnowledgeBases: boolean
  /** Offer cherry-tools `agent_create` / `assistant_create`. Cherry Assistant creates through its host tools. */
  createResources: boolean
  /** Stop recovered turns when their authority was held only in the previous process. */
  resumeInterruptedTurns?: false
  /** `false` withholds `render_ui` from an Agent whose sessions nobody reads as a conversation. */
  genUi?: false
  /** Tools that act on Cherry Studio itself. Absent for an Agent with no host access. */
  hostTools?: {
    /** Omit for the default assistant tool set. */
    tools?: readonly AssistantToolName[]
    /** Channel-safe subset. Omit to disable host access when the Session is channel-linked. */
    toolsInChannelSessions?: readonly AssistantToolName[]
    /** Runtimes that mount them. */
    runtimes: readonly AgentType[]
    /** Omit for full file tools. */
    files?: false
    /** Mount the Doctor probe/write tools; only the doctor Agent is allowed to reach them. */
    doctor?: true
  }
  /** What this Agent adds to the base shell sandbox. Absent means its shell commands run unsandboxed. */
  sandbox?: SandboxOverlay
}

const DEFAULT_CAPABILITIES: AgentCapabilities = {
  environment: 'open',
  allKnowledgeBases: false,
  createResources: true
}

const ASSISTANT_CAPABILITIES = {
  environment: 'open',
  allKnowledgeBases: true,
  createResources: false,
  hostTools: { runtimes: AGENT_TYPES }
} satisfies AgentCapabilities

const CAPABILITIES_BY_ROLE: Record<BuiltinAgentRole, AgentCapabilities> = {
  [BUILTIN_AGENT_ROLE.ASSISTANT]: ASSISTANT_CAPABILITIES,
  [BUILTIN_AGENT_ROLE.SUPPORT]: {
    environment: 'sealed',
    allKnowledgeBases: false,
    createResources: false,
    // Product-support capabilities intentionally exclude creation of arbitrary Agents. Reusable
    // channel-linked sessions keep the full surface; per-turn guards deny UI-backed tools headlessly.
    hostTools: {
      tools: ['navigate', 'diagnose', 'product_info', 'apply_setting', 'prepare_diagnostic_report'],
      toolsInChannelSessions: ['navigate', 'diagnose', 'product_info', 'apply_setting', 'prepare_diagnostic_report'],
      runtimes: ['claude-code', 'pi-durable']
    },
    sandbox: {}
  },
  [BUILTIN_AGENT_ROLE.DOCTOR]: {
    environment: 'sealed',
    allKnowledgeBases: false,
    createResources: false,
    resumeInterruptedTurns: false,
    genUi: false,
    // Runs headless inside the System Doctor panel: reads through diagnose + the doctor server,
    // writes only through bounded proposals the user applies from the panel.
    hostTools: {
      tools: ['diagnose', 'product_info'],
      runtimes: ['pi-durable'],
      files: false,
      doctor: true
    }
  },
  [BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT]: {
    ...ASSISTANT_CAPABILITIES,
    hostTools: { ...ASSISTANT_CAPABILITIES.hostTools, runtimes: ['pi-durable'] }
  }
}

/** Capabilities for any Agent; a non-built-in Agent gets the unprivileged defaults. */
export function resolveAgentCapabilities(
  agent: Pick<AgentEntity, 'configuration'> | null | undefined
): AgentCapabilities {
  const role = agent?.configuration?.builtin_role
  return (role && CAPABILITIES_BY_ROLE[role]) || DEFAULT_CAPABILITIES
}

/** Resolve this session's host-tool surface; undefined means the assistant MCP servers stay unmounted. */
export function resolveHostTools(
  agent: Pick<AgentEntity, 'type' | 'configuration'>,
  { channelLinked }: { channelLinked: boolean }
): { readonly tools?: readonly AssistantToolName[] } | undefined {
  const hostTools = resolveAgentCapabilities(agent).hostTools
  if (!hostTools?.runtimes.includes(agent.type)) return undefined
  if (!channelLinked) return { tools: hostTools.tools }
  if (!hostTools.toolsInChannelSessions?.length) return undefined
  return { tools: hostTools.toolsInChannelSessions }
}

export function resolveAgentMcpToolExposure(
  agent: Pick<AgentEntity, 'type' | 'configuration'>,
  options: {
    channelLinked: boolean
    /** The `chat.gen_ui.enabled` switch. */
    genUiEnabled?: boolean
  }
) {
  const host = resolveHostTools(agent, options)
  const hostTools = host && (host.tools ?? DEFAULT_ASSISTANT_TOOL_NAMES)
  const capabilities = resolveAgentCapabilities(agent)
  const coordinator = agent.configuration?.builtin_role === BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT
  const resourceCreateEnabled = capabilities.createResources
  const selfConfigEnabled = !isProtectedBuiltinAgentRole(agent.configuration?.builtin_role)
  // People reading through a channel receive only text, so a drawn UI would never reach them.
  const genUiEnabled = options.genUiEnabled === true && !options.channelLinked && capabilities.genUi !== false
  return {
    hostTools,
    coordinator,
    resourceCreateEnabled,
    selfConfigEnabled,
    genUiEnabled,
    allowsTool(server: string, name: string): boolean {
      if (server === CHERRY_MCP_SERVER.ASSISTANT) return hostTools?.some((tool) => tool === name) ?? false
      if (server !== CHERRY_MCP_SERVER.CHERRY_TOOLS) return false
      if (name === GEN_UI_TOOL_NAME) return genUiEnabled
      // Coordinator roots use native work and schedule contracts instead of the ordinary autonomy tools.
      if (coordinator && [CONFIG_TOOL_NAME, CRON_TOOL_NAME, 'agent_list'].includes(name)) return false
      const kind = getAgentConfigToolKind(server, name)
      return kind === 'self_update' ? selfConfigEnabled : !kind || resourceCreateEnabled
    }
  }
}

/** Whether this session mounts the host (assistant) MCP servers. */
export function hostToolsEnabled(
  agent: Pick<AgentEntity, 'type' | 'configuration'>,
  options: { channelLinked: boolean }
): boolean {
  return resolveHostTools(agent, options) !== undefined
}

/** Shared surface policy for automation tools and their bundled skills. */
export function resolveAutomationAccess(
  agent: Pick<AgentEntity, 'configuration' | 'disabledTools'>,
  options: { channelLinked: boolean; browserEnabled?: boolean; computerUseEnabled?: boolean }
): { browser: boolean; computer: boolean } {
  const local = !options.channelLinked && resolveAgentCapabilities(agent).environment === 'open'
  return {
    browser: local && options.browserEnabled === true && !agent.disabledTools?.includes(BROWSER_TOOL_GROUP),
    computer: local && options.computerUseEnabled === true && !agent.disabledTools?.includes(COMPUTER_USE_TOOL_GROUP)
  }
}

/** Resolve Cherry-owned servers for tool mounting and approval policy. */
export function resolveMountedMcpServers(
  agent: Pick<AgentEntity, 'type' | 'configuration' | 'disabledTools'>,
  {
    channelLinked,
    browserEnabled = false,
    computerUseEnabled = false
  }: {
    channelLinked: boolean
    browserEnabled?: boolean
    computerUseEnabled?: boolean
  }
): ReadonlySet<string> {
  const mounted = new Set<string>([CHERRY_MCP_SERVER.CHERRY_TOOLS])
  const memoryDisabled = agent.disabledTools?.some((name) =>
    ['mcp__*', 'mcp__agent_memory', 'mcp__agent_memory__*', 'mcp__agent_memory__memory'].includes(
      name.replaceAll('-', '_')
    )
  )
  if (!memoryDisabled) mounted.add(CHERRY_MCP_SERVER.AGENT_MEMORY)
  if (resolveAgentCapabilities(agent).environment === 'open') {
    const automation = resolveAutomationAccess(agent, { channelLinked, browserEnabled, computerUseEnabled })
    if (automation.browser || automation.computer) mounted.add(CHERRY_MCP_SERVER.AUTOMATION)
    mounted.add(CHERRY_MCP_SERVER.SKILLS)
    // Registering an MCP server writes to the user's environment, so it rides the same axis as skills.
    mounted.add(CHERRY_MCP_SERVER.MCP_MANAGER)
  }
  if (hostToolsEnabled(agent, { channelLinked })) {
    const hostTools = resolveAgentCapabilities(agent).hostTools
    mounted.add(CHERRY_MCP_SERVER.ASSISTANT)
    if (hostTools?.files !== false) mounted.add(CHERRY_MCP_SERVER.ASSISTANT_FILES)
    if (hostTools?.doctor) mounted.add(CHERRY_MCP_SERVER.DOCTOR)
  }
  return mounted
}
