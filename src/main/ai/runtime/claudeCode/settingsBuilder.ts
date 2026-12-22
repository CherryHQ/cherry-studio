/**
 * Builds ClaudeCodeSettings from Cherry Studio's agent session configuration.
 *
 * Maps Cherry Studio's internal data model (agent sessions, providers, MCP servers,
 * tool permissions, prompt builder) to ai-sdk-provider-claude-code's ClaudeCodeSettings.
 *
 * Usage:
 *   const settings = await buildClaudeCodeSessionSettings(session, provider, options)
 */

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'

import type { CanUseTool, Options, PermissionResult, SdkPluginConfig } from '@anthropic-ai/claude-agent-sdk'

import { application } from '@application'
import { GEN_UI_TOOL_NAME } from '@cherrystudio/gen-ui-protocol'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { ensureAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { shouldSuppressInheritedUserProfile } from '@main/ai/agents/bootstrap'
import {
  resolveAgentCapabilities,
  resolveAgentMcpToolExposure,
  resolveAutomationAccess,
  resolveMountedMcpServers
} from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { BUILTIN_AGENT_PLUGIN_NAME } from '@main/ai/agents/builtin/builtinAgentDefinition'
import {
  getBuiltinAgentPluginDirectory,
  loadBuiltinAgentDefinition
} from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import { buildAgentPrompt } from '@main/ai/agents/prompt/buildAgentPrompt'
import {
  agentHasChannelBinding,
  type AgentNotificationContext,
  type LinkedChannelSnapshot,
  type McpServerSnapshotMap,
  resolveAgentNotificationContext,
  resolveLinkedNotifyChannel
} from '@main/ai/runtime/agentMcpServers'
import {
  AgentSessionWorkspaceError,
  assertAgentSessionWorkspaceDirectory,
  isAgentSessionWorkspaceError,
  prepareAgentSessionWorkspaceDirectory
} from '@main/ai/runtime/agentSessionWorkspace'
import { isAutomationSkillAvailable } from '@main/ai/skills/automationSkills'
import { skillService } from '@main/ai/skills/SkillService'
import {
  CHERRY_MCP_SERVER,
  findBuiltinToolPolicy,
  listBuiltinToolPolicies,
  resolveDelegationApproval,
  toMcpRuntimeName
} from '@main/ai/toolApproval/builtinToolPolicy'
import { checkCommand, commandContextChangedReason } from '@main/ai/toolApproval/commandPolicy'
import { detectGlobalInstall } from '@main/ai/toolApproval/dependencyGuard'
import { decideCatalogTool } from '@main/ai/toolApproval/mcpAccess'
import { resolveSandbox } from '@main/ai/toolApproval/sandboxPolicy'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { evaluateToolGuards } from '@main/ai/toolApproval/toolGuards'
import { type ClaudeToolContext, resolveDisallowedTools } from '@main/ai/tools/adapters/claudeCode/toolConditions'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { isLinux } from '@main/core/platform'
import { t } from '@main/i18n'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { claudeToolRequiresUserInteraction } from '@shared/ai/claudecode/toolRegistry'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import type { UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { CherryToolMeta } from '@shared/data/types/uiParts'
import { isExternalCliProvider } from '@shared/utils/provider'

import type { ToolPolicySnapshot } from './ClaudeCodeSessionStateService'
import {
  AUTO_COMPACT_TRIGGER_PCT,
  buildEnvironment,
  resolveAutoCompactWindow,
  resolveClaudeExecutablePath,
  resolveRequestedOutputTokens
} from './environment'
import { CLAUDE_TOOL_GUARD_RULES } from './guardRules'
import {
  approvalRequiredRuntimeNames,
  ASK_USER_QUESTION_TOOL_NAME,
  CLAUDE_FILE_WRITE_TOOLS,
  CROSS_SESSION_DELEGATION_HEADLESS_DENIAL,
  FILE_WRITE_PLAN_DENIAL,
  GLOBAL_INSTALL_PLAN_DENIAL,
  GLOBAL_INSTALL_UNATTENDED_DENIAL,
  HEADLESS_INTERACTIVE_TOOL_DENIAL,
  shellToolDialect
} from './guardRules'
import { buildClaudeCodeHooks, surfaceExitPlanModeInput } from './hooks'
import { buildMcpServers, buildMcpToolMetadata, warmAgentMcpToolCaches } from './mcpCatalog'
import {
  checkClaudeCodeSandboxAvailability,
  claudeCodeSandboxTempRoots,
  SANDBOX_PROMPT_GUIDANCE,
  toClaudeCodeSandboxSettings
} from './sandboxSettings'
import { buildPluginDirectoryIndex } from './skillDependencies'
import { decisionToPermissionResult } from './ToolApprovalRegistry'
import type { ClaudeCodeSettings, McpToolDisplayMetadata } from './types'

const logger = loggerService.withContext('ClaudeCodeSettingsBuilder')

// Session-keyed live state (approval emitters, steer holders, tool-policy snapshots, MCP catalog
// sync) is owned by the container singleton so warm-pool-baked callbacks and the settings build
// resolve the SAME instances by session id at fire-time.
const sessionState = () => application.get('ClaudeCodeSessionStateService')

const OUT_OF_TURN_APPROVAL_DENIAL =
  'This tool call arrived after its turn had already ended, so no one can approve it. Request it again in your next turn if you still need it.'

// Claude has no cleanup-off value while transcript persistence remains enabled.
// Cherry owns transcript retention through Agent Session purge and orphan reconciliation.
const CLAUDE_SESSION_RETENTION_DAYS = 365_000

/** Facade over {@link ClaudeCodeSessionStateService} — keeps the driver's historical import path. */
export function disposeToolPolicySnapshot(sessionId: string): void {
  sessionState().disposeToolPolicySnapshot(sessionId)
}

/** Facade over {@link ClaudeCodeSessionStateService} — keeps the driver's historical import path. */
export function registerMcpSessionCatalogSync(
  sessionId: string,
  agentId: string,
  mcpIds: readonly string[],
  metadata: Record<string, McpToolDisplayMetadata> | undefined
): void {
  sessionState().registerMcpSessionCatalogSync(sessionId, agentId, mcpIds, metadata)
}

// ── Input types ─────────────────────────────────────────────────────

export interface ClaudeCodeSessionOptions {
  compactionPercent?: number
  lastAgentSessionId?: string
  /** Whether the connection model accepts native image input. */
  supportsImages?: boolean
  /** Model-declared context window used to align Claude Code's automatic compaction threshold. */
  contextWindow?: number
  /** Model-declared output cap; pinned as the per-request limit and reserved out of the budget. */
  maxOutputTokens?: number
  /** Materialized effective language; when omitted the preference is read live. */
  effectiveLanguage?: string | null
  /** Model-declared output reservation, subtracted from the window to get the usable input budget. */
  /** MCP rows captured by the request builder; keeps bridge materialization on that same snapshot. */
  mcpServerSnapshots?: McpServerSnapshotMap
  /** Channel binding captured by the request builder; `null` means the session was local. */
  linkedChannelSnapshot?: LinkedChannelSnapshot
  /** Turn-local notification authority captured by the request builder. */
  notificationContext?: AgentNotificationContext
  /** Per-turn composer selection captured by the connection builder. */
  knowledgeBaseIds?: readonly string[]
  thinkingOptions?: {
    effort?: Options['effort']
    thinking?: Options['thinking']
  }
  /** Claude Code SDK-native Fast mode. */
  fastMode?: boolean
  /** Effective turn model display name for `{{model_name}}`; defaults to `agent.modelName`. */
  promptModelName?: string | null
  /** Effective connection model; defaults to `session.model ?? agent.model`. */
  effectiveModelId?: UniqueModelId
}

export type { LinkedChannelSnapshot, McpServerSnapshotMap } from '@main/ai/runtime/agentMcpServers'

// ── Main builder ────────────────────────────────────────────────────

/**
 * Build session-level ClaudeCodeSettings from Cherry Studio's agent session.
 */
export async function buildClaudeCodeSessionSettings(
  session: AgentSessionEntity,
  provider: Provider,
  options?: ClaudeCodeSessionOptions,
  /** Pins every derived setting to the caller's already-captured agent revision. */
  agentSnapshot?: AgentEntity
): Promise<ClaudeCodeSettings> {
  // Agent owns cognitive config (model, instructions, mcps, allowedTools,
  // configuration); workspace lives on the session (CMA Environment binding).
  // An orphan session (`agentId === null`, agent was deleted) cannot run.
  if (!session.agentId) {
    throw new Error(`Cannot build settings for orphan session ${session.id} — its agent was deleted`)
  }
  const agent = agentSnapshot ?? agentService.getAgent(session.agentId)
  if (!agent) {
    throw new Error(`Agent not found for session ${session.id}: ${session.agentId}`)
  }
  const agentConfig = agent.configuration
  const builtinRole = agentConfig?.builtin_role as string | undefined
  const builtinPluginDirectory = builtinRole ? getBuiltinAgentPluginDirectory(builtinRole) : undefined
  const linkedChannelSnapshot =
    options?.linkedChannelSnapshot === undefined
      ? resolveLinkedNotifyChannel(session.id, agent.id)
      : options.linkedChannelSnapshot
  const notificationContext =
    options?.notificationContext ?? resolveAgentNotificationContext(session.id, agent.id, linkedChannelSnapshot)
  const capabilities = resolveAgentCapabilities(agent)
  const mountedServers = resolveMountedMcpServers(agent, {
    browserEnabled: application.get('PreferenceService').get('app.browser.agent_control.enabled'),
    computerUseEnabled: application.get('PreferenceService').get('app.computer_use.agent_control.enabled'),
    channelLinked: linkedChannelSnapshot !== null
  })

  // Validate before opening MCP connections, then overlap the independent setup work.
  const cwd = getSessionWorkingDirectory(session)
  await prepareClaudeCodeWorkspaceDirectory(session)
  // Sealed agents exclude filesystem settings and native workspace instructions.
  const settingSources = capabilities.environment === 'sealed' ? [] : getSettingSources(provider)
  const mcpWarmPromise = warmAgentMcpToolCaches(agent)
  const effectiveModelId = options?.effectiveModelId ?? session.model ?? agent.model ?? undefined
  const [agentDataPath, env, workspacePlugins] = await Promise.all([
    ensureAgentDataDirectory(application.getPath('feature.agents.data'), agent.id),
    buildEnvironment(provider, agent),
    discoverPlugins(cwd, agent.id)
  ])
  const homeDir = application.getPath('sys.home')
  const resolvedSandbox = await resolveSandbox(capabilities.sandbox, {
    homeDir,
    sessionPaths: [cwd, agentDataPath, ...claudeCodeSandboxTempRoots(env)],
    logsDir: application.getPath('app.logs'),
    path: env.PATH
  })
  // The probe and a sandboxed CLI must find the same `bwrap` and `socat`.
  const sandboxEnv = resolvedSandbox && isLinux ? { ...env, PATH: resolvedSandbox.trustedPath } : env
  const sandboxAvailability = resolvedSandbox
    ? await checkClaudeCodeSandboxAvailability(resolveClaudeExecutablePath(), sandboxEnv, cwd)
    : undefined
  if (sandboxAvailability?.available === true) env.PATH = sandboxEnv.PATH
  if (sandboxAvailability?.available === false) {
    logger.info('Shell sandbox unavailable; keeping per-call shell approval', {
      sessionId: session.id,
      reason: sandboxAvailability.reason
    })
  }
  const sandboxPolicy = sandboxAvailability?.available === true ? resolvedSandbox?.policy : undefined
  const mcpWarm = await mcpWarmPromise
  const needsPrivateSkillPlugin = isExternalCliProvider(provider) || Boolean(builtinRole)
  const localPlugin = (pluginPath: string) => ({ type: 'local' as const, path: pluginPath, skipMcpDiscovery: true })
  const plugins =
    capabilities.environment === 'sealed'
      ? builtinPluginDirectory
        ? [localPlugin(builtinPluginDirectory)]
        : undefined
      : needsPrivateSkillPlugin || builtinPluginDirectory
        ? [
            ...(workspacePlugins ?? []),
            ...(needsPrivateSkillPlugin ? [localPlugin(skillService.getSkillPluginDirectory())] : []),
            ...(builtinPluginDirectory ? [localPlugin(builtinPluginDirectory)] : [])
          ]
        : workspacePlugins

  const { skills, skillRoots } = await buildClaudeSkillScope(agent, cwd, linkedChannelSnapshot !== null)

  // 4. Tool permissions — shared emitter holder between settings and
  // `canUseTool` so the language model's stream controller can populate
  // `emit` per-stream (see AgentSessionRuntimeService's stream adapter setup).
  // `dispose` drops any approval still pending for this session when the
  // stream exits abnormally.
  const approvalEmitter = sessionState().getToolApprovalEmitterHolder(session.id)
  // The hooks resolve the approval emitter / steer holder by session id at fire-time, so they are
  // not passed in; the holders above are created here only to expose them on `settings`.
  const { canUseTool, hooks, disallowedTools, toolPolicySnapshot } = await buildToolPermissions(
    session,
    agent,
    mountedServers,
    agentDataPath,
    skillRoots,
    await buildPluginDirectoryIndex(plugins?.map((plugin) => plugin.path) ?? []),
    options?.supportsImages !== false,
    sandboxPolicy !== undefined,
    linkedChannelSnapshot !== null
  )

  // 5. System prompt. The citation guidance is gated on the same resolved scope that decides whether
  // step 6 exposes the kb_* tools — a composer-only selection on an unbound agent still gets them, and
  // without the guidance the model would never emit the `[cite:id]` markers those results need.
  const knowledgeBaseScope = resolveKnowledgeBaseScope(agent.knowledgeBaseIds, options?.knowledgeBaseIds)
  const systemPrompt = await buildSystemPrompt(
    agent,
    cwd,
    agentDataPath,
    knowledgeBaseScope,
    disallowedTools,
    options?.effectiveLanguage,
    options?.promptModelName,
    linkedChannelSnapshot !== null,
    skillRoots,
    sandboxPolicy !== undefined,
    session.workspace?.type
  )

  // 6. MCP servers (session + built-in)
  const mcpServers = buildMcpServers(
    session,
    agent,
    mountedServers,
    options?.mcpServerSnapshots,
    linkedChannelSnapshot,
    agentDataPath,
    options?.knowledgeBaseIds,
    notificationContext,
    effectiveModelId ?? null
  )
  let mcpToolMetadata = await buildMcpToolMetadata(agent)
  if (agent.mcps?.length) mcpToolMetadata ??= {}

  // 7. Post-timeout reconciliation. If the bounded warm hit its cap, the snapshot (step 4) and
  // metadata above were built from a still-cold cache, while the SDK bridge will expose the warmed
  // tools moments later (the landing refresh fires `onToolsCacheUpdated` → `tools/list_changed` →
  // the SDK re-lists) — leaving approval resolution and tool cards blind to tools the model can see.
  // Rebuild the shared policy snapshot and fill this build's metadata object in place when the warm
  // lands. A real connection separately registers live catalog sync after it owns the settings;
  // warm-only settings builds never subscribe.
  if (!mcpWarm.completedInTime) {
    const metadataRef = mcpToolMetadata
    void mcpWarm.warm
      .then(async () => {
        const liveAgent = agentService.getAgent(agent.id)
        if (!liveAgent) return
        await sessionState().getToolPolicySnapshot(session.id)?.update(liveAgent)
        const freshMetadata = await buildMcpToolMetadata(liveAgent)
        if (!metadataRef || !freshMetadata) return
        for (const key of Object.keys(metadataRef)) delete metadataRef[key]
        Object.assign(metadataRef, freshMetadata)
      })
      .catch((error) => {
        logger.warn('Failed to reconcile MCP tool snapshot after bounded warm timed out', {
          sessionId: session.id,
          error
        })
      })
  }

  // 8. Auto-approve allowlist for injected built-in MCP servers
  // Newer models omit task tracking from the SDK's default tool surface.
  const finalAllowedTools = [
    ...['TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList'].filter((name) => !disallowedTools.includes(name)),
    ...adjustAllowedToolsForMcp(mountedServers, disallowedTools)
  ]

  // 9. Build settings
  const declaredContextWindow = options?.contextWindow
  const requestedOutputTokens = resolveRequestedOutputTokens(
    declaredContextWindow,
    options?.maxOutputTokens,
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS
  )
  const autoCompactWindow = resolveAutoCompactWindow(declaredContextWindow, requestedOutputTokens)
  // Only pin the request when we also budget for it; otherwise the CLI's own default applies.
  if (autoCompactWindow !== undefined && env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === undefined) {
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(requestedOutputTokens)
  }
  // Undocumented, and the only way to declare a third-party model's window — without it every
  // non-`claude-*` model is treated as 200K. The budget belongs in `autoCompactWindow`.
  if (
    autoCompactWindow !== undefined &&
    declaredContextWindow !== undefined &&
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === undefined
  ) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(declaredContextWindow)
  }
  // Unconditional: unlike the window, a trigger percentage is meaningful even for models that
  // declare no usable context window. An explicit agent `env_vars` entry still wins.
  if (env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === undefined) {
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(options?.compactionPercent ?? AUTO_COMPACT_TRIGGER_PCT)
  }
  // Opt-out, and only an explicit `false` counts: the runtime's own default stays in charge for
  // every other value (including an unreadable preference), so nothing changes unless asked.
  const hideCommitAttribution = application.get('PreferenceService').get('agent.commit_attribution.enabled') === false
  const personalClaudeConfig = application.getPath('external.claude.config').split(path.sep).join('/')

  const settings: ClaudeCodeSettings = {
    cwd,
    additionalDirectories: [...new Set([agentDataPath, ...skillRoots])],
    env,
    pathToClaudeCodeExecutable: resolveClaudeExecutablePath(),
    systemPrompt,
    settingSources,
    ...(sandboxPolicy ? { sandbox: toClaudeCodeSandboxSettings(sandboxPolicy, homeDir) } : {}),
    settings: {
      autoCompactEnabled: true,
      cleanupPeriodDays: CLAUDE_SESSION_RETENTION_DAYS,
      // The project instruction walk can reach the home directory even with an isolated CLAUDE_CONFIG_DIR.
      claudeMdExcludes: [`${personalClaudeConfig}/CLAUDE.md`, `${personalClaudeConfig}/rules/**`],
      pluginConfigs: {
        'agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } }
      },
      // Cherry owns persistent Agent memory through SOUL/USER/FACT/JOURNAL and agent-memory.
      // Disable Claude Code's separate auto-memory store so the preset does not introduce a
      // second, conflicting memory contract.
      autoMemoryEnabled: false,
      ...(autoCompactWindow === undefined ? {} : { autoCompactWindow }),
      fastMode: options?.fastMode === true,
      // Left unset while attribution is on: the runtime then signs with its own default text,
      // and an explicit `attribution` in the user's own Claude Code settings file still wins.
      ...(hideCommitAttribution ? { attribution: { commit: '', pr: '' } } : {})
    },
    includePartialMessages: true,
    agentProgressSummaries: true,
    forwardSubagentText: true,
    permissionMode: agentConfig?.permission_mode ?? 'default',
    allowedTools: finalAllowedTools,
    disallowedTools,
    plugins,
    skills,
    canUseTool,
    hooks,
    approvalEmitter,
    toolPolicySnapshot,
    warmQueryKey: session.id,
    ...(mcpToolMetadata ? { mcpToolMetadata } : {}),
    ...(mcpServers ? { mcpServers, strictMcpConfig: true } : {}),
    ...(options?.thinkingOptions?.effort ? { effort: options.thinkingOptions.effort } : {}),
    ...(options?.thinkingOptions?.thinking ? { thinking: options.thinkingOptions.thinking } : {}),
    ...(options?.lastAgentSessionId ? { resume: options.lastAgentSessionId } : {})
  }

  return settings
}

// ── Subsection builders ─────────────────────────────────────────────

export { AgentSessionWorkspaceError, isAgentSessionWorkspaceError }
export const prepareClaudeCodeWorkspaceDirectory = prepareAgentSessionWorkspaceDirectory
export const assertClaudeCodeWorkspaceDirectory = assertAgentSessionWorkspaceDirectory
// Historical import paths for consumers inside the claudeCode boundary; implementations moved to
// their responsibility modules.
export { getClaudeCodeLoginShellEnvironment, resolveClaudeExecutablePath } from './environment'
export { buildMcpServers } from './mcpCatalog'

/**
 * Compute the SDK skill whitelist and the managed writable roots for a session.
 *
 * Cherry Support is intentionally limited to canonical names from its bundled
 * plugin. Plugin qualification prevents project or managed skills with the
 * same unqualified name from satisfying the SDK filter. Other agents merge
 * the sources below.
 *
 * `Options.skills` is a *filter over everything the SDK discovers* — both the
 * managed mirror under CLAUDE_CONFIG_DIR/skills (maintained by `SkillService`)
 * and the workspace's own `cwd/.claude/skills`. So the whitelist must list:
 *   - the agent's enabled managed skills, and
 *   - the workspace's project-local skills (omitting them would filter the
 *     user's own project skills out of their session).
 *
 * For other agents, we match by directory name (`folderName` for managed
 * skills and the `.claude/skills/<dir>` name for workspace skills), preserving
 * their existing discovery behavior.
 *
 * Read-only: the filesystem mirror is maintained at install / uninstall /
 * startup reconcile, never here — so concurrent session builds never race.
 */
export async function buildClaudeSkillScope(
  agent: Pick<AgentEntity, 'id' | 'configuration' | 'disabledTools'>,
  cwd: string,
  channelLinked: boolean
): Promise<{ skills: string[]; skillRoots: string[] }> {
  const builtinRole = agent.configuration?.builtin_role as string | undefined
  const bundledNames = builtinRole ? (loadBuiltinAgentDefinition(builtinRole)?.skills ?? []) : []
  let names = bundledNames.map((skill) => `${BUILTIN_AGENT_PLUGIN_NAME}:${skill}`)
  let managedSkills: InstalledSkill[] = []
  if (resolveAgentCapabilities(agent).environment !== 'sealed') {
    const [installedSkills, workspaceNames] = await Promise.all([
      skillService.list({ agentId: agent.id }),
      skillService.listLocalFolderNames(cwd)
    ])
    const access = resolveAutomationAccess(agent, {
      channelLinked,
      browserEnabled: application.get('PreferenceService').get('app.browser.agent_control.enabled'),
      computerUseEnabled: application.get('PreferenceService').get('app.computer_use.agent_control.enabled')
    })
    managedSkills = installedSkills.filter((skill) => skill.isEnabled && isAutomationSkillAvailable(skill, access))
    names = [...managedSkills.map((skill) => skill.folderName), ...workspaceNames, ...bundledNames]
  }

  // The SDK validates the entire list before spawning; never rewrite a name into a different skill.
  const skills = [...new Set(names)].filter((name) => {
    const valid =
      name.length > 0 &&
      name === name.trim() &&
      name.isWellFormed() &&
      !/[(),\p{Cc}]/u.test(name) &&
      name !== '*' &&
      !name.endsWith(':*') &&
      !name.endsWith(' *') &&
      !name.startsWith('/') &&
      !name.includes('\\\\') &&
      !name.endsWith('\\')
    if (!valid) {
      logger.warn('Skipping SDK-incompatible skill name; rename its directory to enable it', {
        agentId: agent.id,
        cwd,
        skillName: name
      })
    }
    return valid
  })
  const allowedNames = new Set(skills)
  // Keep built-ins and plugin-managed skills discoverable without granting write access to their immutable roots.
  const writableSkills = managedSkills.filter(
    ({ folderName, source, sourcePluginId }) =>
      source !== 'builtin' && source !== 'plugin' && !sourcePluginId && allowedNames.has(folderName)
  )
  const skillRoots = await resolveWritableSkillRoots(writableSkills)
  return { skills, skillRoots }
}

async function resolveWritableSkillRoots(skills: readonly InstalledSkill[]): Promise<string[]> {
  if (skills.length === 0) return []
  // A linked mirror already resolves to the library; detached mirrors are replaced by reconciliation.
  const library = await existingDirectory(application.getPath('feature.agents.skills'))
  if (!library) return []
  const roots = await Promise.all(
    skills.map(async ({ folderName }) => {
      if (folderName !== path.basename(folderName) || folderName === '.' || folderName === '..') return undefined
      return existingDirectory(path.join(library, folderName))
    })
  )
  return [...new Set(roots.filter((root) => root !== undefined))]
}

async function existingDirectory(directory: string): Promise<string | undefined> {
  if (!path.isAbsolute(directory)) return undefined
  try {
    // Do not grant a folder symlink authority over its target.
    if ((await fs.promises.lstat(directory)).isDirectory()) return await fs.promises.realpath(directory)
  } catch {
    return undefined
  }
  return undefined
}

async function discoverPlugins(cwd: string, agentId: string): Promise<SdkPluginConfig[] | undefined> {
  try {
    const pluginsDir = path.join(cwd, '.claude', 'plugins')
    const entries = await fs.promises.readdir(pluginsDir, { withFileTypes: true }).catch(() => [])
    const pluginPaths: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const manifestPath = path.join(pluginsDir, entry.name, '.claude-plugin', 'plugin.json')
      try {
        await fs.promises.access(manifestPath, fs.constants.R_OK)
        pluginPaths.push(path.join(pluginsDir, entry.name))
      } catch {
        // No manifest, skip
      }
    }
    return pluginPaths.length > 0 ? pluginPaths.map((p) => ({ type: 'local' as const, path: p })) : undefined
  } catch (error) {
    logger.warn('Failed to load plugins', { agentId, error })
    return undefined
  }
}

async function buildToolPermissions(
  session: AgentSessionEntity,
  agent: AgentEntity,
  mountedServers: ReadonlySet<string>,
  agentDataPath: string,
  skillRoots: readonly string[],
  pluginDirectories: ReadonlyMap<string, string>,
  supportsImages: boolean,
  sandboxed: boolean,
  channelLinked = false
): Promise<{
  canUseTool: CanUseTool
  hooks: ClaudeCodeSettings['hooks']
  disallowedTools: string[]
  toolPolicySnapshot: ToolPolicySnapshot
}> {
  const agentConfig = agent.configuration
  const builtinRole = agentConfig?.builtin_role as string | undefined

  // Raw session context for tool enable-predicates (worktree tools need a .git dir).
  const cwd = session.environment?.path ?? session.workspace?.path
  const conditionContext: ClaudeToolContext | undefined = cwd ? { cwd } : undefined
  const approvalRequiredTools = approvalRequiredRuntimeNames(mountedServers)

  const toolPolicySnapshot = await sessionState().ensureToolPolicySnapshot(session.id, agent, {
    // cherry-tools is injected for every session. Auto-allowing these explicit tools (no per-call
    // approval) is a deliberate decision (matches feat/chat-page): the READ tools have no side
    // effects in the main process — web_search/web_fetch read the network,
    // kb_search/kb_read/kb_list read the user's knowledge bases, report_artifacts only records a
    // declaration. The autonomy tools (cron/notify/config) also stay auto-approved — they were
    // blanket-allowed as the standalone `cherry` server before the merge. Keep this an explicit
    // allowlist so a future cherry-tools addition does not become auto-approved by prefix.
    autoAllowRuntimeNames: listBuiltinToolPolicies({ approval: 'auto', mountedServers }).map(toMcpRuntimeName),
    // Side-effecting and local-data-reading built-in tools must still prompt for approval.
    autoAllowRuntimeNameExceptions: approvalRequiredTools,
    conditionContext
  })

  const canUseTool: CanUseTool = async (toolName, input, opts) => {
    if (opts.signal.aborted) {
      return { behavior: 'deny', message: 'Tool request was cancelled' }
    }

    // ExitPlanMode's normalized plan arrives here after the raw streamed `{}` input. Surface it
    // while the tool row is live, before approval or a headless denial settles the call.
    surfaceExitPlanModeInput(session.id, toolName, input, opts.toolUseID)

    // acceptEdits edits inside the SDK's working directories never reach this callback, so one that
    // arrives in acceptEdits was escalated by the SDK (outside them, or a sensitive file like .git/config).
    const escalatedFromAcceptEdits =
      CLAUDE_FILE_WRITE_TOOLS.has(toolName) &&
      sessionState().getToolPolicySnapshot(session.id)?.getPermissionMode() === 'acceptEdits'

    const finalizeEvaluation = (
      snapshot: ToolPolicySnapshot,
      permissionMode: ReturnType<ToolPolicySnapshot['getPermissionMode']>,
      checkShell: (command: string, mode: typeof permissionMode) => ReturnType<typeof checkCommand>,
      commandPolicy: Awaited<ReturnType<typeof checkCommand>> | undefined,
      installApprovalHolds: boolean,
      interactionState: ReturnType<
        ReturnType<typeof application.get<'AgentSessionRuntimeService'>>['getInteractionState']
      >,
      guard: Awaited<ReturnType<typeof evaluateToolGuards>> | undefined
    ) => {
      if (snapshot.permissionModePending || snapshot.getPermissionMode() !== permissionMode) {
        return {
          kind: 'deny' as const,
          result: { behavior: 'deny', message: commandContextChangedReason() } satisfies PermissionResult
        }
      }
      if (guard?.effect === 'deny') {
        return {
          kind: 'deny' as const,
          result: { behavior: 'deny', message: guard.reason } satisfies PermissionResult
        }
      }
      const access = snapshot.resolve(toolName)
      const explicitAsk = opts.matchedAskRule !== undefined || guard?.effect === 'ask'
      const mcp = decideCatalogTool(access, toolName, input, permissionMode, interactionState, explicitAsk)
      if (mcp?.kind === 'block')
        return { kind: 'deny' as const, result: { behavior: 'deny', message: mcp.reason } satisfies PermissionResult }
      const commandRequiresApproval = guard?.effect === 'ask'
      const policy = findBuiltinToolPolicy(toolName, mountedServers, input)
      const delegationApproval =
        policy?.approval === 'delegation'
          ? resolveDelegationApproval(snapshot.getPermissionMode(), interactionState)
          : undefined
      if (delegationApproval === 'deny') {
        return {
          kind: 'deny' as const,
          result: { behavior: 'deny', message: CROSS_SESSION_DELEGATION_HEADLESS_DENIAL } satisfies PermissionResult
        }
      }
      // Ordinary delegation is approved by PreToolUse. Reaching this callback means the SDK still
      // requires a user decision, even when matchedAskRule is absent.
      const approvalHoldsInThisMode =
        mcp?.kind === 'ask' ||
        commandRequiresApproval ||
        installApprovalHolds ||
        policy?.approval === 'delegation' ||
        (policy?.approval === 'required' &&
          !(snapshot.getPermissionMode() === 'bypassPermissions' && policy.bypassApproval === 'lift'))
      const requiresInteractiveResponder = claudeToolRequiresUserInteraction(toolName) || approvalHoldsInThisMode
      if (requiresInteractiveResponder && interactionState.userResponse === 'unavailable') {
        return {
          kind: 'deny' as const,
          result: {
            behavior: 'deny',
            message: installApprovalHolds ? GLOBAL_INSTALL_UNATTENDED_DENIAL : HEADLESS_INTERACTIVE_TOOL_DENIAL
          } satisfies PermissionResult
        }
      }

      // Mirror PreToolUse's `auto` shell allow when snapshot.resolve() does not auto-allow shell
      // tools, so safe Bash/PowerShell calls allow or settle on mode switch while keeping holds.
      const autoModeShellAllow =
        commandPolicy !== undefined && permissionMode === 'auto' && !guard && opts.matchedAskRule === undefined
      // AskUserQuestion produces user-authored tool input; it is not an operation that a permission
      // mode can meaningfully approve on the user's behalf. Keep it on the response path even when
      // bypassPermissions marks every ordinary tool as auto-approved.
      if (
        toolName !== ASK_USER_QUESTION_TOOL_NAME &&
        !approvalHoldsInThisMode &&
        (mcp?.kind === 'allow' ||
          policy?.approval === 'auto' ||
          (!mcp && access?.approval === 'auto' && !(escalatedFromAcceptEdits && permissionMode === 'acceptEdits')) ||
          autoModeShellAllow)
      ) {
        return { kind: 'allow' as const, result: { behavior: 'allow', updatedInput: input } satisfies PermissionResult }
      }

      const hasLiveTurnStream = interactionState.userResponse === 'stream'
      // A headless turn (channel / scheduled) is unattended work with no approval UI, like a sub-agent.
      // Resolved per turn, so an interactive turn on a channel-linked session still prompts.
      const isBackgroundAgent =
        (typeof opts.agentID === 'string' && opts.agentID.length > 0) || interactionState.currentTurn === 'headless'
      const requiresUserResponse =
        requiresInteractiveResponder ||
        opts.matchedAskRule !== undefined ||
        (commandPolicy !== undefined && permissionMode !== 'auto' && permissionMode !== 'bypassPermissions')

      // Shell consent follows the root's current mode, including background children.
      if (isBackgroundAgent && !requiresUserResponse) {
        return { kind: 'allow' as const, result: { behavior: 'allow', updatedInput: input } satisfies PermissionResult }
      }

      // Interactive background requests are rendered as independent assistant messages. This is
      // intentionally separate from "has a live turn": the parent turn may be complete while its
      // background agent is still waiting for the user. Tools needing a user-authored answer stay
      // fail-closed on channel/scheduled runs — they have no responder.
      if (
        (!hasLiveTurnStream && !requiresUserResponse) ||
        (requiresUserResponse &&
          (!hasLiveTurnStream || isBackgroundAgent) &&
          interactionState.userResponse === 'unavailable')
      ) {
        logger.warn('Approval requested outside a live interactive turn — denying', {
          toolName,
          isBackgroundAgent
        })
        return {
          kind: 'deny' as const,
          result: { behavior: 'deny', message: OUT_OF_TURN_APPROVAL_DENIAL } satisfies PermissionResult
        }
      }
      return {
        kind: 'ask' as const,
        sourceId: mcp?.sourceId,
        snapshot,
        permissionMode,
        commandPolicy,
        guard,
        checkShell,
        presentation: !hasLiveTurnStream || isBackgroundAgent ? ('message' as const) : ('stream' as const)
      }
    }

    const evaluate = () => {
      // Resolve the snapshot by id at fire-time — a warm-pooled query's baked `canUseTool` must read
      // the live session snapshot, not a per-build instance the running subprocess never sees.
      const snapshot = sessionState().getToolPolicySnapshot(session.id)
      if (!snapshot || snapshot.permissionModePending) {
        logger.warn('Tool policy is not ready', { toolName })
        return {
          kind: 'deny' as const,
          result: { behavior: 'deny', message: 'Tool policy not ready' } satisfies PermissionResult
        }
      }
      if (snapshot.isDisabled(toolName)) {
        return {
          kind: 'deny' as const,
          result: {
            behavior: 'deny',
            message: `The ${toolName} tool is disabled for this agent.`
          } satisfies PermissionResult
        }
      }
      const permissionMode = snapshot.getPermissionMode()
      if (permissionMode === 'plan' && CLAUDE_FILE_WRITE_TOOLS.has(toolName)) {
        return {
          kind: 'deny' as const,
          result: { behavior: 'deny', message: FILE_WRITE_PLAN_DENIAL } satisfies PermissionResult
        }
      }
      const dialect = shellToolDialect(toolName)
      const checkShell = (command: string, mode: typeof permissionMode) =>
        checkCommand({ command, dialect: dialect ?? 'bash', cwd, builtinRole, permissionMode: mode })
      // Busy-session enqueue/steer cannot rebuild a connection's baked policy, so enforce the per-turn
      // no-responder denial at fire time too. It mirrors the guard table's headless rules — Full Access
      // lifts it for `bypassApproval: 'lift'` tools — instead of relying on the SDK skipping
      // `canUseTool` under bypassPermissions.
      const interactionState = application.get('AgentSessionRuntimeService').getInteractionState(session.id)
      const evaluateGuards = () =>
        evaluateToolGuards(CLAUDE_TOOL_GUARD_RULES, {
          toolName,
          input,
          permissionMode,
          builtinRole,
          mountedServers,
          pluginDirectories,
          cwd,
          agentDataPath,
          skillRoots,
          interaction: interactionState,
          sandboxed,
          isDisabled: (name) => snapshot.isDisabled(name)
        })
      if (dialect && typeof input.command === 'string') {
        const commandStr = input.command
        return checkShell(commandStr, permissionMode).then(async (commandPolicy) => {
          const globalInstall = toolName === 'Bash' && (await detectGlobalInstall(commandStr, 'bash')) !== null
          if (globalInstall && permissionMode === 'plan') {
            return {
              kind: 'deny' as const,
              result: { behavior: 'deny', message: GLOBAL_INSTALL_PLAN_DENIAL } satisfies PermissionResult
            }
          }
          const installApprovalHolds = globalInstall && permissionMode !== 'bypassPermissions'
          return finalizeEvaluation(
            snapshot,
            permissionMode,
            checkShell,
            commandPolicy,
            installApprovalHolds,
            interactionState,
            await evaluateGuards()
          )
        })
      }

      if (CLAUDE_FILE_WRITE_TOOLS.has(toolName)) {
        return evaluateGuards().then((guard) =>
          finalizeEvaluation(snapshot, permissionMode, checkShell, undefined, false, interactionState, guard)
        )
      }

      return finalizeEvaluation(snapshot, permissionMode, checkShell, undefined, false, interactionState, undefined)
    }

    const initial = evaluate()
    const evaluated = initial instanceof Promise ? await initial : initial
    if (evaluated.kind !== 'ask') return evaluated.result

    const { snapshot, permissionMode, commandPolicy, guard, checkShell, presentation } = evaluated
    const originalInput = JSON.stringify(input)
    const approvalId = randomUUID()
    const emit = sessionState().peekToolApprovalEmitter(session.id)?.emit
    if (!emit) {
      logger.warn('Approval requested but no emitter bound — denying', { approvalId, toolName })
      return { behavior: 'deny', message: 'Approval emitter not ready' }
    }
    return new Promise<PermissionResult>((resolve) => {
      const pending = toolApprovalRegistry.register({
        approvalId,
        sessionId: session.id,
        toolCallId: opts.toolUseID,
        toolName,
        originalInput: input,
        presentation,
        signal: opts.signal,
        ...(claudeToolRequiresUserInteraction(toolName)
          ? {}
          : {
              reevaluate: async () => {
                const next = await evaluate()
                if (next.kind === 'allow') {
                  return { approved: true, reevaluated: true, updatedInput: next.result.updatedInput }
                }
                if (next.kind === 'deny') {
                  return { approved: false, reevaluated: true, reason: next.result.message }
                }
                return undefined
              }
            }),
        resolve: (decision) => {
          const liveSnapshot = sessionState().getToolPolicySnapshot(session.id) ?? snapshot
          const currentMode = liveSnapshot.getPermissionMode()
          if (
            decision.approved &&
            (liveSnapshot.permissionModePending || (!decision.reevaluated && currentMode !== permissionMode))
          ) {
            resolve({ behavior: 'deny', message: commandContextChangedReason() })
            return
          }
          if (decision.approved && liveSnapshot.isDisabled(toolName)) {
            resolve({ behavior: 'deny', message: `The ${toolName} tool is disabled for this agent.` })
            return
          }
          if (decision.approved && evaluated.sourceId) {
            const tool = liveSnapshot.resolve(toolName)
            const permission = decideCatalogTool(
              tool,
              toolName,
              input,
              currentMode,
              application.get('AgentSessionRuntimeService').getInteractionState(session.id),
              opts.matchedAskRule !== undefined
            )
            if (
              JSON.stringify(input) !== originalInput ||
              JSON.stringify(decision.updatedInput ?? input) !== originalInput ||
              !permission ||
              permission.sourceId !== evaluated.sourceId ||
              permission.kind === 'block' ||
              (decision.reevaluated && permission.kind !== 'allow')
            ) {
              resolve({
                behavior: 'deny',
                message: permission?.kind === 'block' ? permission.reason : commandContextChangedReason()
              })
              return
            }
          }
          if (!decision.approved || !commandPolicy) {
            resolve(decisionToPermissionResult(decision, input))
            return
          }
          const updated = decision.updatedInput ?? input
          void checkShell(typeof updated.command === 'string' ? updated.command : '', currentMode)
            .then((checked) => {
              if (checked.effect === 'deny')
                resolve({ behavior: 'deny', message: checked.reason ?? t('command_approval.configuration_error') })
              else if (
                opts.signal.aborted ||
                liveSnapshot.permissionModePending ||
                liveSnapshot.getPermissionMode() !== currentMode ||
                (!decision.reevaluated && checked.context !== commandPolicy.context) ||
                snapshot.isDisabled(toolName) ||
                JSON.stringify(input) !== originalInput
              )
                resolve({ behavior: 'deny', message: commandContextChangedReason() })
              else resolve(decisionToPermissionResult(decision, input))
            })
            .catch(() => resolve({ behavior: 'deny', message: t('command_approval.configuration_error') }))
        }
      })
      if (!pending) return
      emit({
        approvalId,
        toolCallId: opts.toolUseID,
        toolName,
        input,
        presentation,
        providerMetadata: {
          cherry: {
            transport: AGENT_RUNTIME_CAPABILITIES['claude-code'].transport,
            toolName,
            ...(commandPolicy
              ? {
                  commandPolicy: {
                    ...commandPolicy.evidence,
                    reason:
                      guard?.reason ??
                      commandPolicy.reason ??
                      opts.decisionReason ??
                      t('command_approval.permission_required')
                  }
                }
              : {})
          } satisfies CherryToolMeta
        }
      })
    })
  }

  // An inherited-but-unconfirmed profile is withheld from channel-linked
  // sessions and from every session of a currently channel-bound Agent
  // (#25615 — headless task/event runs classify as desktop sessions while
  // their output can still reach channel subscribers).
  const inheritedProfileMaySuppress =
    Boolean(agent.configuration?.shared_user_profile_source_agent_id) &&
    agent.configuration?.bootstrap_completed !== true
  const hooks = buildClaudeCodeHooks({
    sessionId: session.id,
    cwd,
    agentDataPath,
    skillRoots,
    builtinRole,
    mountedServers,
    pluginDirectories,
    supportsImages,
    sandboxed,
    includeUserProfile: !shouldSuppressInheritedUserProfile(
      agent.configuration,
      channelLinked || (inheritedProfileMaySuppress && agentHasChannelBinding(agent.id))
    )
  })

  const disallowedTools = resolveDisallowedTools({ disabledTools: agent.disabledTools }, conditionContext)
  return {
    canUseTool,
    hooks,
    disallowedTools:
      agentConfig?.permission_mode === 'plan'
        ? [...new Set([...disallowedTools, ...CLAUDE_FILE_WRITE_TOOLS])]
        : disallowedTools,
    toolPolicySnapshot
  }
}

export async function buildSystemPrompt(
  agent: AgentEntity,
  cwd: string,
  agentDataPath = cwd,
  /** Resolved knowledge scope for this connection; defaults to the agent's static binding alone. */
  knowledgeBaseIds: readonly string[] = agent.knowledgeBaseIds ?? [],
  /** Final SDK visibility after declarative exposure, runtime gates, and dependency propagation. */
  disallowedTools: readonly string[] = resolveDisallowedTools({ disabledTools: agent.disabledTools }, { cwd }),
  /** Materialized effective language; when omitted the preference is read live. */
  effectiveLanguage?: string | null,
  /** Effective turn model display name for `{{model_name}}`; defaults to `agent.modelName`. */
  promptModelName?: string | null,
  channelLinked = false,
  skillRoots: readonly string[] = [],
  sandboxed = false,
  workspaceType?: AgentWorkspaceType
): Promise<ClaudeCodeSettings['systemPrompt']> {
  const prompt = await buildClaudeAgentPrompt({
    agent,
    cwd,
    workspaceType,
    agentDataPath,
    knowledgeBaseIds,
    disallowedTools,
    effectiveLanguage,
    promptModelName,
    channelLinked,
    genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled')
  })

  const skillGuidance = skillRoots.length
    ? [
        '## Managed Skill Directories',
        'For the managed skills listed below, use the matching installed directory as the base for file operations and script commands, even if the Skill tool reports a different discovery directory.',
        ...skillRoots.map((root) => `- ${JSON.stringify(root)}`)
      ].join('\n')
    : ''
  const append = [prompt.append, skillGuidance, sandboxed ? SANDBOX_PROMPT_GUIDANCE : ''].filter(Boolean).join('\n\n')

  // Rebuilding and resuming must apply changed Cherry instructions without waiting for compaction.
  if (prompt.base.kind === 'native') {
    return { type: 'preset', preset: 'claude_code', append, snapshot: false }
  }
  return {
    type: 'custom',
    prompt: prompt.base.content ? `${prompt.base.content}\n\n${append}` : append,
    snapshot: false
  }
}

export function buildClaudeAgentPrompt({
  agent,
  cwd,
  workspaceType,
  agentDataPath,
  knowledgeBaseIds = agent.knowledgeBaseIds ?? [],
  disallowedTools = resolveDisallowedTools({ disabledTools: agent.disabledTools }, { cwd }),
  effectiveLanguage,
  promptModelName,
  channelLinked = false,
  genUiEnabled = false,
  instructionsSlot
}: {
  agent: Pick<
    AgentEntity,
    'id' | 'type' | 'name' | 'instructions' | 'configuration' | 'modelName' | 'disabledTools' | 'knowledgeBaseIds'
  >
  cwd: string
  workspaceType?: AgentWorkspaceType
  agentDataPath: string
  knowledgeBaseIds?: readonly string[]
  disallowedTools?: readonly string[]
  effectiveLanguage?: string | null
  promptModelName?: string | null
  channelLinked?: boolean
  /** The `chat.gen_ui.enabled` switch. */
  genUiEnabled?: boolean
  instructionsSlot?: string
}) {
  const { allowsTool } = resolveAgentMcpToolExposure(agent, { channelLinked, genUiEnabled })
  const genUiName = toMcpRuntimeName({ serverName: CHERRY_MCP_SERVER.CHERRY_TOOLS, toolName: GEN_UI_TOOL_NAME })
  const customBaseContext = [
    '## Current Workspace',
    `Current working directory: ${JSON.stringify(cwd)}`,
    'Use it as the default base for file operations and shell commands; resolve unspecified or relative paths against it.'
  ].join('\n')
  return buildAgentPrompt({
    workspacePath: cwd,
    workspaceType,
    agentDataPath,
    agent,
    channelLinked,
    referenceTool(server, tool) {
      const name = toMcpRuntimeName({ serverName: server, toolName: tool })
      return allowsTool(server, tool) && !isToolDisallowed(name, disallowedTools) ? `\`${name}\`` : undefined
    },
    genUiTool:
      allowsTool(CHERRY_MCP_SERVER.CHERRY_TOOLS, GEN_UI_TOOL_NAME) && !isToolDisallowed(genUiName, disallowedTools)
        ? `\`${genUiName}\``
        : undefined,
    includeKnowledgeCitations: resolveAgentCapabilities(agent).allKnowledgeBases || knowledgeBaseIds.length > 0,
    customBaseContext,
    nativeBaseEnabled: agent.configuration?.claude_code_native_prompt_enabled !== false,
    instructionsSlot,
    effectiveLanguage,
    modelName: promptModelName
  })
}

/**
 * Auto-approve allowlist for injected built-in MCP servers, so the
 * cherry-tools/agent-memory/assistant tools pass without per-call approval.
 * The auto-approved cherry-tools and assistant tools are listed explicitly (not a wildcard) so the
 * sensitive tools (mutating kb_manage, local-data-reading diagnose) are excluded from the SDK
 * pre-approval and routed through per-call approval via canUseTool.
 */
function isToolDisallowed(toolName: string, disallowedTools: readonly string[]): boolean {
  if (disallowedTools.includes(toolName)) return true
  if (!toolName.startsWith('mcp__')) return false

  const serverSeparator = toolName.indexOf('__', 'mcp__'.length)
  if (serverSeparator === -1) return false

  const serverRule = toolName.slice(0, serverSeparator)
  return disallowedTools.some((rule) => rule === 'mcp__*' || rule === serverRule || rule === `${serverRule}__*`)
}

export function adjustAllowedToolsForMcp(
  mountedServers: ReadonlySet<string>,
  disallowedTools: readonly string[]
): string[] {
  return listBuiltinToolPolicies({ approval: 'auto', mountedServers })
    .map(toMcpRuntimeName)
    .filter((toolName) => !isToolDisallowed(toolName, disallowedTools))
}

function getSettingSources(provider: Provider): Array<'user' | 'project' | 'local'> {
  // Managed skills are mirrored under Cherry's isolated CLAUDE_CONFIG_DIR/skills, which Claude Code loads from the
  // user source. Login providers point CLAUDE_CONFIG_DIR at the user's real CLI config, so keep that source isolated.
  return isExternalCliProvider(provider) ? ['project', 'local'] : ['user', 'project', 'local']
}
