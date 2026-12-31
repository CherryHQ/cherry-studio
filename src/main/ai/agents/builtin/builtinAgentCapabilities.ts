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
import {
  APP_HOST_TOOL_NAMES,
  type AssistantToolName,
  DEFAULT_ASSISTANT_TOOL_NAMES,
  DOCTOR_TOOL_NAMES,
  HOST_FILE_TOOL_NAMES,
  REDACTION_TOOL_NAMES,
  WORKSPACE_HOST_TOOL_NAMES
} from '@main/ai/toolApproval/assistantToolNames'
import type { SandboxOverlay } from '@main/ai/toolApproval/sandboxPolicy'
import {
  appPlugin,
  builtinToolAccess,
  filesPlugin,
  genUiPlugin,
  imagePlugin,
  isAppToolEnabled,
  isBuiltinEnabled,
  knowledgePlugin,
  schedulesPlugin,
  webPlugin,
  workspacePlugin
} from '@main/services/plugins/builtinAgentPlugins'
import { resolveEffectiveLocalRuntimeCapabilities } from '@shared/ai/agentRuntimeCapabilities'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { BUILTIN_AGENT_ROLE, type BuiltinAgentRole, isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME, CONFIG_UPDATE_TOOL_NAME } from '@shared/ai/builtinTools'
import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import { resolveLocalAgentBrowserControl } from '@shared/ai/localAgent'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { AGENT_TYPES, type AgentEntity, type AgentType } from '@shared/data/api/schemas/agents'

const APP_HOST_TOOL_SET = new Set<string>(APP_HOST_TOOL_NAMES)
const DOCTOR_TOOL_SET = new Set<string>(DOCTOR_TOOL_NAMES)
const WORKSPACE_HOST_TOOL_SET = new Set<string>(WORKSPACE_HOST_TOOL_NAMES)
const HOST_FILE_TOOL_SET = new Set<string>(HOST_FILE_TOOL_NAMES)
const OPEN_ENV_EXTENSIONS_TOOLS = new Set<string>(['install_mcp_server', 'search_skills', 'install_skill'])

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
  /** Offer workspace `agent_create` / `assistant_create`. Cherry Assistant creates through its host tools. */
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
    /**
     * Omit to mount the workspace file tools with any host tool. 'local-only' leaves them unmounted
     * in channel-linked sessions; `false` always does, for an Agent that never touches files.
     */
    files?: false | 'local-only'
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

const CAPABILITIES_BY_ROLE: Record<BuiltinAgentRole, AgentCapabilities> = {
  [BUILTIN_AGENT_ROLE.ASSISTANT]: {
    environment: 'open',
    allKnowledgeBases: true,
    createResources: false,
    // A channel gets the app tools alone: no host file tool, and nothing that creates or updates Agents.
    hostTools: { toolsInChannelSessions: APP_HOST_TOOL_NAMES, runtimes: AGENT_TYPES, files: 'local-only' }
  },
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
    // Runs headless inside the System Doctor panel: reads through diagnose + the doctor tools on `app`,
    // writes only through bounded proposals the user applies from the panel.
    hostTools: {
      tools: ['diagnose', 'product_info'],
      runtimes: ['pi-durable'],
      files: false,
      doctor: true
    }
  }
}

/** Capabilities for any Agent; a non-built-in Agent gets the unprivileged defaults. */
export function resolveAgentCapabilities(
  agent: Pick<AgentEntity, 'configuration'> | null | undefined
): AgentCapabilities {
  const role = agent?.configuration?.builtin_role
  return (role && CAPABILITIES_BY_ROLE[role]) || DEFAULT_CAPABILITIES
}

/** Resolve this session's host-tool surface; undefined means host-privileged tools stay unmounted. */
export function resolveHostTools(
  agent: Pick<AgentEntity, 'type' | 'configuration'>,
  { channelLinked }: { channelLinked: boolean }
): { readonly tools?: readonly AssistantToolName[]; readonly files: boolean } | undefined {
  const hostTools = resolveAgentCapabilities(agent).hostTools
  if (!hostTools?.runtimes.includes(agent.type)) return undefined
  if (!channelLinked) return { tools: hostTools.tools, files: hostTools.files !== false }
  if (!hostTools.toolsInChannelSessions?.length) return undefined
  return { tools: hostTools.toolsInChannelSessions, files: hostTools.files === undefined }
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
  const resourceCreateEnabled = capabilities.createResources
  const selfConfigEnabled = !isProtectedBuiltinAgentRole(agent.configuration?.builtin_role)
  // People reading through a channel receive only text, so a drawn UI would never reach them.
  const genUiEnabled = options.genUiEnabled === true && !options.channelLinked && capabilities.genUi !== false
  const hostFiles = host?.files === true
  const doctor = host !== undefined && capabilities.hostTools?.doctor === true
  const openEnvironment = capabilities.environment === 'open'
  const redaction = openEnvironment && !options.channelLinked
  const hostAppTools = hostTools
    ? APP_HOST_TOOL_NAMES.filter((tool) => hostTools.some((candidate) => candidate === tool))
    : []
  const hostWorkspaceTools = hostTools
    ? WORKSPACE_HOST_TOOL_NAMES.filter((tool) => hostTools.some((candidate) => candidate === tool))
    : []
  return {
    hostTools,
    hostAppTools,
    hostWorkspaceTools,
    hostFiles,
    doctor,
    redaction,
    openEnvironment,
    resourceCreateEnabled,
    selfConfigEnabled,
    genUiEnabled,
    allowsTool(server: string, name: string): boolean {
      const access = builtinToolAccess(server, name)
      if (access?.enabled === false) return false
      switch (server) {
        case CHERRY_MCP_SERVER.APP:
          if (REDACTION_TOOL_NAMES.some((tool) => tool === name)) return redaction && access !== undefined
          if (doctor && DOCTOR_TOOL_SET.has(name)) return true
          return hostAppTools.some((tool) => tool === name)
        case CHERRY_MCP_SERVER.WORKSPACE:
          if (WORKSPACE_HOST_TOOL_SET.has(name)) return hostWorkspaceTools.some((tool) => tool === name)
          if (name === CONFIG_UPDATE_TOOL_NAME) return selfConfigEnabled
          if (name === AGENT_CREATE_TOOL_NAME || name === ASSISTANT_CREATE_TOOL_NAME) return resourceCreateEnabled
          return access !== undefined
        case CHERRY_MCP_SERVER.FILES:
          if (HOST_FILE_TOOL_SET.has(name)) return hostFiles
          return access !== undefined
        case CHERRY_MCP_SERVER.EXTENSIONS:
          if (OPEN_ENV_EXTENSIONS_TOOLS.has(name)) return openEnvironment && access !== undefined
          return access !== undefined
        case CHERRY_MCP_SERVER.GEN_UI:
          return genUiEnabled && access !== undefined
        case CHERRY_MCP_SERVER.AUTOMATION:
          return openEnvironment && access !== undefined
        case CHERRY_MCP_SERVER.KNOWLEDGE:
        case CHERRY_MCP_SERVER.SCHEDULES:
        case CHERRY_MCP_SERVER.WEB_SEARCH:
        case CHERRY_MCP_SERVER.IMAGE_GENERATION:
          return access !== undefined
        default:
          return false
      }
    }
  }
}

/** Whether this session mounts any host-privileged tools (`app`, host `workspace`, or host `files`). */
export function hostToolsEnabled(
  agent: Pick<AgentEntity, 'type' | 'configuration'>,
  options: { channelLinked: boolean }
): boolean {
  return resolveHostTools(agent, options) !== undefined
}

/** Shared surface policy for automation tools and their bundled skills. */
export function resolveAutomationAccess(
  agent: Pick<AgentEntity, 'configuration' | 'disabledTools'> & Partial<Pick<AgentEntity, 'type' | 'localRuntime'>>,
  options: { channelLinked: boolean; browserEnabled?: boolean; computerUseEnabled?: boolean }
): { browser: boolean; computer: boolean } {
  const local = !options.channelLinked && resolveAgentCapabilities(agent).environment === 'open'
  const isLocalRuntime = agent.type === 'local'
  const localBrowserAllowed =
    !isLocalRuntime ||
    (resolveEffectiveLocalRuntimeCapabilities(agent.localRuntime).supportsBrowserMcp &&
      resolveLocalAgentBrowserControl(agent.localRuntime ?? {}) !== 'disabled')
  return {
    browser:
      local &&
      localBrowserAllowed &&
      options.browserEnabled === true &&
      !agent.disabledTools?.includes(BROWSER_TOOL_GROUP),
    computer:
      local &&
      !isLocalRuntime &&
      options.computerUseEnabled === true &&
      !agent.disabledTools?.includes(COMPUTER_USE_TOOL_GROUP)
  }
}

/** Resolve Cherry-owned domain MCP servers for tool mounting and approval policy. */
export function resolveMountedMcpServers(
  agent: Pick<AgentEntity, 'type' | 'configuration' | 'disabledTools' | 'localRuntime'>,
  {
    channelLinked,
    browserEnabled = false,
    computerUseEnabled = false,
    hasKnowledgeAccess = true,
    genUiEnabled = true
  }: {
    channelLinked: boolean
    browserEnabled?: boolean
    computerUseEnabled?: boolean
    hasKnowledgeAccess?: boolean
    genUiEnabled?: boolean
  }
): ReadonlySet<string> {
  const mounted = new Set<string>([CHERRY_MCP_SERVER.EXTENSIONS])
  if (isBuiltinEnabled(workspacePlugin.id)) mounted.add(CHERRY_MCP_SERVER.WORKSPACE)
  if (hasKnowledgeAccess && isBuiltinEnabled(knowledgePlugin.id)) mounted.add(CHERRY_MCP_SERVER.KNOWLEDGE)
  if (isBuiltinEnabled(schedulesPlugin.id)) mounted.add(CHERRY_MCP_SERVER.SCHEDULES)
  if (isBuiltinEnabled(filesPlugin.id)) mounted.add(CHERRY_MCP_SERVER.FILES)
  if (isBuiltinEnabled(webPlugin.id)) mounted.add(CHERRY_MCP_SERVER.WEB_SEARCH)
  if (isBuiltinEnabled(imagePlugin.id)) mounted.add(CHERRY_MCP_SERVER.IMAGE_GENERATION)
  const capabilities = resolveAgentCapabilities(agent)
  if (genUiEnabled && !channelLinked && capabilities.genUi !== false && isBuiltinEnabled(genUiPlugin.id)) {
    mounted.add(CHERRY_MCP_SERVER.GEN_UI)
  }
  if (capabilities.environment === 'open') {
    if (!channelLinked && REDACTION_TOOL_NAMES.some(isAppToolEnabled)) mounted.add(CHERRY_MCP_SERVER.APP)
    const automation = resolveAutomationAccess(agent, { channelLinked, browserEnabled, computerUseEnabled })
    if (automation.browser || automation.computer) mounted.add(CHERRY_MCP_SERVER.AUTOMATION)
  }
  const host = resolveHostTools(agent, { channelLinked })
  if (host && isBuiltinEnabled(appPlugin.id)) {
    const names = host.tools ?? DEFAULT_ASSISTANT_TOOL_NAMES
    const hasAppHostTool = names.some((name) => APP_HOST_TOOL_SET.has(name) && isAppToolEnabled(name))
    const hasDoctorTool = capabilities.hostTools?.doctor && DOCTOR_TOOL_NAMES.some(isAppToolEnabled)
    if (hasAppHostTool || hasDoctorTool) mounted.add(CHERRY_MCP_SERVER.APP)
  }
  return mounted
}
