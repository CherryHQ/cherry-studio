import { isUtf8 } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'

import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { DynamicToolUIPart, FinishReason } from 'ai'
import { shell } from 'electron'

import { application } from '@application'
import {
  leaseResource,
  runtimeId,
  type InputId,
  type OperationResult,
  type RuntimeCommand,
  type RuntimeCommandInvocation
} from '@cherrystudio/agent-runtime'
import {
  extractAcpAskUserQuestion,
  isAskUserQuestionAcpToolName,
  previousAcpDiff,
  projectAcpToolCall,
  resolveAcpSubagentSessionId,
  resolveAcpToolName,
  type AcpToolCallState
} from '@cherrystudio/agent-runtime-acp/tools'
import {
  acpEffortOption,
  acpHostError,
  acpPermissionChoice,
  acpPermissionControl,
  advertisesAcpSubscriptionUsage,
  connectAcpStdio,
  mapAcpPermissionOptions,
  type AcpThreadHandle,
  type AcpInputDraft,
  type AcpTurnUsage,
  type AcpBackgroundTask,
  type AcpSessionEvents,
  type AcpClientCallbacks,
  type AcpMcpServer,
  type AcpPromptCapabilities,
  type AcpSessionConfiguration,
  type AcpSessionUpdate,
  type AcpSubagentUpdate
} from '@cherrystudio/agent-runtime-acp/v1'
import { dshModelAddress } from '@cherrystudio/agent-runtime-deepseek-harness-acp/cli'
import {
  hasPermissionModeChoices,
  selectedPermissionMode,
  type AgentPermissionMode
} from '@cherrystudio/agent-runtime/cli'
import {
  spawnLocalAgentStdio,
  stopLocalAgentProcess,
  withStartupSignal,
  type SpawnStdio,
  type StdioProcess
} from '@cherrystudio/agent-runtime/stdio'
import {
  formatShellCommandArgv,
  isAllowApprovalDecision,
  stripCanonicalToolOutput,
  type CanonicalToolCall,
  type ToolApprovalOption
} from '@cherrystudio/agent-runtime/tools'
import { loggerService } from '@logger'
import { BaseService } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import { projectBuiltinToolCall } from '@main/utils/builtinToolAdapter'
import { findExecutableInEnv } from '@main/utils/commandResolver'
import { mergeEnvironment } from '@main/utils/env'
import { crossPlatformSpawn } from '@main/utils/processRunner'
import type { AgentSessionBackgroundTask } from '@shared/ai/agentSessionBackgroundTasks'
import { AgentSessionCostSnapshotSchema } from '@shared/ai/agentSessionCost'
import { isAgentSkillName, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import {
  projectContentBlocksToStandardParts,
  projectContentBlockToStandardPart,
  type StandardContentPart
} from '@shared/ai/contentBlocks'
import {
  getLocalAgentPreset,
  getLocalPermissionChoice,
  getLocalSessionPermission,
  isLocalAgentPlaceholderTitle,
  localCliPresetById,
  resolveLocalAgentBrowserControl,
  type LocalAgentConfigOption,
  type LocalAgentPlan,
  type LocalAgentRuntime,
  type LocalAgentSelection
} from '@shared/ai/localAgent'
import { LocalAgentTurnUsageSchema } from '@shared/ai/localAgentUsage'
import type { ToolTerminalDelta } from '@shared/ai/messageProjection'
import { NativeQuestionReplySchema } from '@shared/ai/nativeInteraction'
import {
  buildCherryProviderMetadata,
  type AgentTaskEventPartData,
  type CherrySubagentMessageMeta
} from '@shared/data/types/uiParts'
import { DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'
import { MB } from '@shared/utils/constants'

import {
  acquireLocalAgentBrowserLease,
  isHostBrowserControlAllowed,
  LOCAL_AGENT_AUTOMATION_SERVER_NAME
} from '../../mcp/localAgentBrowserBridge'
import {
  acquireLocalAgentCapabilityLeases,
  type LocalAgentCapabilityLeases
} from '../../mcp/localAgentCapabilityBridge'
import type { LocalAgentMcpLease } from '../../mcp/LocalAgentMcpBridgeService'
import { acquireLocalAgentMcpLease, getLocalAgentMcpBridge } from '../../mcp/localAgentMcpLease'
import type { AttachedLocalSkillDescriptor } from '../../mcp/servers/localAgentSkillsServer'
import { desktopRuntimePool } from '../desktopRuntimePool'
import {
  extractSystemPromptText,
  planFallbackSystemPrompt,
  type PlannedFallbackSystemPrompt
} from '../fallbackSystemPrompt'
import { enrichLocalAgentModels } from '../localAgentModelMetadata'
import { LocalAgentSessionRestoreError } from '../LocalAgentSessionRestoreError'
import {
  buildLocalAgentSkillPromptAppendix,
  expandCustomLocalSkillPrompt,
  isLocalAgentSystemWorkspace,
  mountedSkillsDirectory
} from '../localAgentSkillMount'
import { LocalConnection, type LocalSource } from '../LocalConnection'
import type {
  AgentRuntimeInput,
  AgentRuntimeReconcileResult,
  AgentRuntimeUserInput,
  LocalRuntimeConnectInput,
  RuntimeSlashCommand
} from '../types'
import { recordAcpCapabilities } from './AcpCapabilityCache'
import { acpContent } from './acpContent'
import { acpError } from './acpError'
import { acpModelSelection, prepareAcpChatLaunch, resolveAcpLaunch, resolveConfiguredAcpModel } from './acpLaunch'
import {
  ACP_HOST_PERMISSION_MODE_ID,
  ACP_LAUNCH_BYPASS_VALUE,
  ACP_NATIVE_PLAN_VALUE,
  type AcpHostPermissionMode,
  classifyAcpToolKind,
  createAcpSessionPermissionGrants,
  evaluateAcpClientTerminal,
  evaluateAcpClientWrite,
  evaluateAcpPermissionRequest,
  getAcpHostPermissionModeSelection,
  getAcpLaunchBypassArgs,
  getAcpLaunchPermission,
  getAcpNativePlanModes,
  isAcpHostPermissionMode,
  isInjectedAcpAutomationTool,
  isPathWithinWorkspace,
  recordAcpAlwaysAllowGrant,
  selectAutoAllowPermissionOption
} from './acpPermissionPolicy'
import { acpPreset, bindAcpHarness, type AcpChatGateway, type RequestDecision } from './acpPresets'
import { AcpProcess } from './AcpProcess'
import { acpProtocolInfo } from './acpSessionInfo'
import {
  acpWarmProcessPool,
  createHarnessDecisionRouter,
  PREWARM_ACP_EVENTS,
  type HarnessDecisionRouter,
  type WarmAcpProcessScope
} from './AcpWarmProcessPool'
import { sharedCallbacks } from './sharedCallbacks'
import { buildStdioHttpMcpShimConfig } from './stdioHttpMcpShim'

function requireAcpControl(result: OperationResult<void>): void {
  if (result.status !== 'confirmed') throw new Error(result.error.message)
}

function externalToolName(name: string | null | undefined): string {
  return name?.trim() || 'Tool'
}

function matchesInjectedLeaseToolName(toolName: string, leaseName: string): boolean {
  const lower = toolName.toLowerCase()
  const server = leaseName.toLowerCase()
  const mcpDoublePrefix = `mcp__${server}__`
  if (lower.startsWith(mcpDoublePrefix)) return lower.length > mcpDoublePrefix.length
  const mcpDotPrefix = `mcp_${server}.`
  if (lower.startsWith(mcpDotPrefix)) return lower.length > mcpDotPrefix.length
  if (!lower.startsWith(server)) return false
  return /^(?:__|\s*:\s*|\/|\.|-|_)\S/.test(lower.slice(server.length))
}

const logger = loggerService.withContext('AcpConnection')
const HOST_ALLOW_SESSION_OPTION_ID = '__cherry_allow_session__'
const HOST_SCOPED_PERMISSION_OPTIONS: ToolApprovalOption[] = [
  { optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' },
  { optionId: 'allow_session', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' },
  { optionId: 'deny', decision: 'decline', label: 'deny', name: 'Deny' }
]
const MAX_WHOLE_READ_BYTES = 5 * MB
const MAX_PAGED_READ_BYTES = 50 * MB

function selectedQuestionAnswer(input?: Record<string, unknown>): string | undefined {
  if (!input) return undefined
  const parsed = NativeQuestionReplySchema.safeParse(input)
  if (parsed.success && parsed.data.action === 'submit') {
    const first = parsed.data.selections[0]
    const candidate = first?.selected[0] ?? first?.notes?.trim()
    if (candidate) return candidate
  }
  const answers = input.answers
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return undefined
  return Object.values(answers)
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    ?.trim()
}

type AcpStartOptions = Pick<
  LocalRuntimeConnectInput,
  | 'systemPrompt'
  | 'allowSystemPromptFallback'
  | 'additionalDirectories'
  | 'knowledgeBaseIds'
  | 'attachedSkills'
  | 'localSkillMount'
  | 'useSkillBridge'
  | 'onConnectionStage'
>

function buildAcpSystemPrompt(prompt: LocalRuntimeConnectInput['systemPrompt']) {
  if (!prompt) return undefined
  const mode = typeof prompt === 'string' ? ('append' as const) : prompt.mode
  const text = typeof prompt === 'string' ? prompt : prompt.text
  if (!text.trim()) return undefined
  return { mode, content: [{ type: 'text' as const, text }] }
}

function describeAcpSelection(option: Extract<LocalAgentConfigOption, { type: 'select' }>) {
  return {
    id: option.id,
    application: 'session' as const,
    currentValue: option.currentValue,
    options: option.options
      .flatMap((choice) => ('group' in choice ? choice.options : [choice]))
      .map((choice) => ({ ...choice, description: choice.description ?? undefined }))
  }
}
function mergeAcpTool(previous: AcpToolCallState | undefined, patch: Record<string, unknown>): AcpToolCallState {
  const initialTitle =
    previous?.initialTitle ??
    (previous?.title && previous.title !== 'Tool' ? previous.title : undefined) ??
    (typeof patch.title === 'string' && patch.title.trim() && patch.title !== 'Tool' ? patch.title : undefined)
  const next: Record<string, unknown> = {
    title: 'Tool',
    ...previous,
    ...(initialTitle && { initialTitle }),
    ...(previous?.linkedSessionIds?.length && { linkedSessionIds: [...previous.linkedSessionIds] })
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'toolCallId' || value === undefined || value === null) continue
    if (
      key === '_meta' &&
      typeof previous?._meta === 'object' &&
      previous._meta !== null &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      next._meta = { ...previous._meta, ...(value as Record<string, unknown>) }
      continue
    }
    next[key] = value
  }
  if (Array.isArray(patch.content) && previous?.content?.some((item) => item.type === 'diff'))
    next.previousDiff = previousAcpDiff(previous.content)
  return next as unknown as AcpToolCallState
}

type SubagentEntry = {
  sessionId: string
  parentSessionId: string
  cwd?: string
  capabilities?: AcpSubagentUpdate['capabilities']
  title?: string
  description?: string
  state?: AcpSubagentUpdate['state']
  activeText?: string
  summary?: string
  prompt?: string
  lastToolName?: string
  usage?: { totalTokens?: number }
  publishedStarted?: boolean
}

type SubagentFlow = {
  source: LocalSource
  parentToolCallId: string
  contentPart?: { type: 'text' | 'reasoning'; part: number; messageId?: string }
  tools: Map<string, { part: number; tool: AcpToolCallState }>
}

type SessionMessageEntry = {
  key: string
  messageId: string
  primaryViewKey: string
  sourceSessionId: string
  senderSessionId?: string
  recipientSessionId?: string
  senderMessageId?: string
  recipientMessageId?: string
  content: unknown[]
  _meta?: Record<string, unknown>
}

const MAX_PENDING_SUBAGENT_UPDATES = 128

function acpSubagentStatus(state?: AcpSubagentUpdate['state']): AgentTaskEventPartData['status'] | undefined {
  if (!state) return undefined
  if (state.state === 'running') return 'in_progress'
  if (state.state === 'requires_action') return 'pending'
  if (state.state !== 'idle') return undefined
  const stopReason = 'stopReason' in state && typeof state.stopReason === 'string' ? state.stopReason : undefined
  if (stopReason === 'error' || stopReason === 'refusal') return 'error'
  if (stopReason === 'cancelled') return 'stopped'
  return 'completed'
}

function extractAcpContentText(blocks: readonly unknown[]): string | undefined {
  let out = ''
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') {
      out += record.text
    } else if (record.type === 'resource_link') {
      const label =
        typeof record.title === 'string' ? record.title : typeof record.name === 'string' ? record.name : undefined
      if (label?.trim()) out += `${out ? '\n' : ''}${label.trim()}`
    } else if (
      record.type === 'resource' &&
      record.resource &&
      typeof record.resource === 'object' &&
      typeof (record.resource as Record<string, unknown>).text === 'string'
    ) {
      const text = (record.resource as Record<string, unknown>).text as string
      if (text.trim()) out += `${out ? '\n' : ''}${text}`
    }
  }
  return out.trim() || undefined
}

type Terminal = {
  command: string
  child: ChildProcess
  tools: Set<string>
  lastToolCallId?: string
  output: string
  bytes: number
  truncated: boolean
  detached?: boolean
  exitStatus?: { exitCode?: number; signal?: string }
  exited: Promise<{ exitCode?: number; signal?: string }>
}

const SHARED_ACP_LINGER_MS = process.env.VITEST ? 0 : 120_000

const acquireSharedAcp = desktopRuntimePool<{
  client: ReturnType<typeof connectAcpStdio>
  router: ReturnType<typeof sharedCallbacks>
  decisionRouter: HarnessDecisionRouter
}>({
  lingerMs: SHARED_ACP_LINGER_MS,
  maxIdle: 2,
  maxIdlePerGroup: 1,
  idleGroupKey: (scope) => (scope as { agentId?: string }).agentId
})

type PreparingPrewarm = {
  sessionId: string
  cwd: string
  promise: Promise<void>
}
const preparingAcpPrewarms = new Set<PreparingPrewarm>()

type FailedSharedClosure = {
  usageId: string
  cwd: string
  sessionId: string
  retry: () => Promise<void>
}
const failedSharedAcpClosures = new Map<string, FailedSharedClosure>()

async function acquireAcpWorkspaceUsage(sessionId: string, cwd: string): Promise<string | undefined> {
  const storage = application.getExisting?.('AgentWorkspaceStorageService')
  if (typeof storage?.acquireUsage !== 'function' || !path.isAbsolute(cwd)) return undefined
  return storage.acquireUsage({
    sessionId,
    cwd,
    owner: { kind: 'runtime', contextId: 'acp-warm:' + randomUUID() }
  })
}

function releaseAcpWorkspaceUsage(usageId: string | undefined): void {
  if (!usageId) return
  application.getExisting?.('AgentWorkspaceStorageService')?.releaseUsage?.(usageId)
}

function markAcpWorkspaceUsageUnconfirmed(usageId: string | undefined): void {
  if (!usageId) return
  application.getExisting?.('AgentWorkspaceStorageService')?.markUsageUnconfirmed?.(usageId)
}

function wrapSharedCloseWithUsage(
  client: ReturnType<typeof connectAcpStdio>,
  sessionId: string,
  cwd: string,
  usageId: string | undefined
): () => Promise<void> {
  const shutdown = async () => {
    try {
      await client.shutdown()
      releaseAcpWorkspaceUsage(usageId)
      if (usageId) failedSharedAcpClosures.delete(usageId)
    } catch (error) {
      markAcpWorkspaceUsageUnconfirmed(usageId)
      if (usageId) {
        failedSharedAcpClosures.set(usageId, { usageId, cwd, sessionId, retry: shutdown })
      }
      throw error
    }
  }
  return shutdown
}

export async function invalidateAcpWarmResources(agentId: string): Promise<void> {
  await Promise.all([
    acpWarmProcessPool.invalidateAgent(agentId),
    acquireSharedAcp.retireIdle((scope) => (scope as { agentId?: string }).agentId === agentId)
  ])
}

export async function closeAcpWarmSession(sessionId: string, cwd?: string): Promise<void> {
  const matches = (itemSessionId?: string, itemCwd?: string) =>
    itemSessionId === sessionId || (cwd !== undefined && itemCwd === cwd)
  while ([...preparingAcpPrewarms].some((item) => matches(item.sessionId, item.cwd))) {
    await Promise.allSettled(
      [...preparingAcpPrewarms].filter((item) => matches(item.sessionId, item.cwd)).map((item) => item.promise)
    )
  }
  await Promise.all([
    acpWarmProcessPool.closeByWorkspace(cwd, sessionId),
    ...(cwd !== undefined
      ? [acquireSharedAcp.retireIdle((scope) => (scope as { cwd?: string }).cwd === cwd, { throwOnError: true })]
      : []),
    ...[...failedSharedAcpClosures.values()]
      .filter((record) => matches(record.sessionId, record.cwd))
      .map((record) => record.retry())
  ])
}

export async function retryAcpWarmWorkspaceCleanup(usageId: string): Promise<boolean> {
  if (await acpWarmProcessPool.retryWorkspaceCleanup(usageId)) return true
  const failedShared = failedSharedAcpClosures.get(usageId)
  if (!failedShared) return false
  await failedShared.retry()
  return true
}

export async function closeAllAcpWarmResources(): Promise<void> {
  while (preparingAcpPrewarms.size > 0) {
    await Promise.allSettled([...preparingAcpPrewarms].map((item) => item.promise))
  }
  await Promise.all([acpWarmProcessPool.closeAll(), acquireSharedAcp.closeIdle()])
}

function workspaceLaunchConfig(config: LocalAgentRuntime, cwd: string): LocalAgentRuntime {
  if (config.presetId !== 'opencode' || !isLocalAgentSystemWorkspace(cwd)) return config
  return { ...config, env: mergeEnvironment(config.env, { OPENCODE_DISABLE_PROJECT_CONFIG: '1' }) }
}

/**
 * Option A prewarm: launches the ACP CLI process and runs `initialize` without
 * opening a session (`session/new`), so the first user message skips cold spawn
 * and handshake overhead while creating zero orphan sessions.
 */
export async function prewarmAcpConnection(input: {
  sessionId: string
  agentId: string
  config: LocalAgentRuntime
  cwd: string
  launchBypass: boolean
  willResume?: boolean
  permissionMode?: AgentPermissionMode
  sessionModelOverride?: boolean
}): Promise<void> {
  const run = runPrewarmAcpConnection(input)
  const tracker: PreparingPrewarm = { sessionId: input.sessionId, cwd: input.cwd, promise: run }
  preparingAcpPrewarms.add(tracker)
  try {
    await run
  } finally {
    preparingAcpPrewarms.delete(tracker)
  }
}

async function runPrewarmAcpConnection(input: {
  sessionId: string
  agentId: string
  config: LocalAgentRuntime
  cwd: string
  launchBypass: boolean
  willResume?: boolean
  permissionMode?: AgentPermissionMode
  sessionModelOverride?: boolean
}): Promise<void> {
  const { sessionId, agentId, config, cwd, launchBypass, willResume } = input
  const preset = acpPreset(config.presetId)
  const localPreset = config.presetId ? localCliPresetById.get(config.presetId) : undefined
  if (
    !config.enabled ||
    config.sourceModelId ||
    config.sourceModelViaGateway ||
    preset?.acquireGateway ||
    preset?.prepareChat
  ) {
    return
  }
  // Skip deferred system workspaces that have not been materialized on disk yet.
  const cwdStat = await fs.stat(cwd).catch(() => null)
  if (!cwdStat?.isDirectory()) return
  const bypassArgs = launchBypass && getAcpLaunchBypassArgs(config)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  timer.unref?.()
  let prewarmUsageId: string | undefined
  try {
    const { modelBinding, ...launch } = await resolveAcpLaunch(
      workspaceLaunchConfig(bypassArgs ? { ...config, args: [...bypassArgs] } : config, cwd),
      controller.signal,
      'session',
      { bindModel: false }
    )
    if (modelBinding) await modelBinding.dispose().catch(() => {})
    const sharing = localPreset?.processSharing
    const resumeMode = localPreset?.capabilities?.resumeSemantics?.mcpServersMode
    const resumeNeedsFreshProcess = Boolean(willResume) && sharing !== 'without-mcp' && resumeMode !== 'replace'
    const bridge = application.getExisting('LocalAgentMcpBridgeService')
    const bridgeReady = Boolean(bridge && (!(bridge instanceof BaseService) || bridge.isReady))
    const willAttachBrowserLease = resolveLocalAgentBrowserControl(config) !== 'disabled' && bridgeReady
    // Match AcpConnection.start(): isolated when resume requires fresh MCP or without-mcp attaches a browser lease.
    const canShare =
      sharing !== undefined &&
      !resumeNeedsFreshProcess &&
      !config.executableOverride &&
      !launchBypass &&
      !(sharing === 'without-mcp' && willAttachBrowserLease)
    if (canShare && SHARED_ACP_LINGER_MS > 0) {
      const capabilities = localPreset?.capabilities
      const lease = await acquireSharedAcp({ agentId, presetId: config.presetId, cwd, launch }, async (retire) => {
        const usageId = await acquireAcpWorkspaceUsage(sessionId, cwd)
        try {
          const proc = new AcpProcess()
          const router = sharedCallbacks()
          const decisionRouter = createHarnessDecisionRouter()
          const harness = bindAcpHarness(config.presetId, decisionRouter.decide, launch)
          const client = await proc.open(
            config,
            launch,
            cwd,
            new AbortController().signal,
            (stdin, stdout, clientInfo) =>
              connectAcpStdio(stdin, stdout, {
                clientInfo,
                backendId: runtimeId<'backend'>(agentId),
                capabilities,
                closeAndJoin: () => proc.close(),
                report: (error) => logger.warn('ACP runtime operation failed', { error }),
                authCapabilities: { terminal: true },
                callbacks: router.callbacks,
                events: 'per-session',
                harness
              })
          )
          if (client.signal.aborted) retire()
          else client.signal.addEventListener('abort', retire, { once: true })
          return {
            resource: { client, router, decisionRouter },
            close: wrapSharedCloseWithUsage(client, sessionId, cwd, usageId)
          }
        } catch (error) {
          releaseAcpWorkspaceUsage(usageId)
          throw error
        }
      })
      let failed = false
      try {
        const abortPromise = new Promise<never>((_resolve, reject) => {
          if (controller.signal.aborted) {
            reject(controller.signal.reason)
            return
          }
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
        })
        await Promise.race([lease.resource.client.initialize(PREWARM_ACP_EVENTS), abortPromise])
      } catch (error) {
        failed = true
        throw error
      } finally {
        // Close on prewarm timeout/error only if no foreground lease is sharing this client.
        await lease.release({ closeIfSole: failed })
      }
      return
    }
    const warmScope: WarmAcpProcessScope = {
      agentId,
      presetId: config.presetId,
      cwd,
      executable: launch.executable,
      args: launch.args,
      env: launch.env,
      launchBypass
    }
    prewarmUsageId = await acquireAcpWorkspaceUsage(sessionId, cwd)
    const ownedUsageId = prewarmUsageId
    prewarmUsageId = undefined
    await acpWarmProcessPool.prewarm(
      warmScope,
      async (signal) => {
        const proc = new AcpProcess()
        const router = sharedCallbacks()
        const decisionRouter = createHarnessDecisionRouter()
        const harness = bindAcpHarness(config.presetId, decisionRouter.decide, launch)
        const client = await proc.open(config, launch, cwd, signal, (stdin, stdout, clientInfo) =>
          connectAcpStdio(stdin, stdout, {
            clientInfo,
            backendId: runtimeId<'backend'>(agentId),
            capabilities: localPreset?.capabilities,
            closeAndJoin: () => proc.close(),
            report: (error) => logger.warn('ACP runtime operation failed', { error }),
            authCapabilities: { terminal: true },
            callbacks: router.callbacks,
            events: 'per-session',
            harness
          })
        )
        try {
          await withStartupSignal(
            signal,
            () => client.initialize(PREWARM_ACP_EVENTS),
            () => client.shutdown()
          )
        } catch (error) {
          await client.shutdown().catch(() => {})
          throw error
        }
        return { process: proc, client, router, decisionRouter, sessionId, usageId: ownedUsageId }
      },
      { sessionId, usageId: ownedUsageId }
    )
  } catch (error) {
    releaseAcpWorkspaceUsage(prewarmUsageId)
    logger.debug('ACP prewarm skipped or failed', { agentId, presetId: config.presetId, error })
  } finally {
    clearTimeout(timer)
  }
}

export class AcpConnection extends LocalConnection {
  private gatewayLease?: AcpChatGateway
  private skillOverlayLease?: { dispose(): Promise<void> }
  private authorizedGatewayModel?: string
  private browserLease?: LocalAgentMcpLease
  private redactionLease?: LocalAgentMcpLease
  private capabilityLeases?: LocalAgentCapabilityLeases
  private readonly injectedMcpServerAliases = new Map<string, string>()
  private pendingFallbackSystemPrompt?: PlannedFallbackSystemPrompt
  private attachedSkills?: readonly AttachedLocalSkillDescriptor[]
  private mountedSkillsDir?: string
  private useSkillBridge = false
  private readonly process = new AcpProcess()
  private activeProcess: AcpProcess = this.process
  private promptCapabilities: AcpPromptCapabilities = {}
  private commandReply?: { opened: boolean }
  private messageId?: string
  private session?: AcpThreadHandle
  private shutdownRuntime?: () => Promise<void>
  private readonly terminals = new Map<string, Terminal>()
  private readonly stoppedCommandTaskIds = new Set<string>()
  private harness?: ReturnType<typeof bindAcpHarness>
  private readonly decideRequest: RequestDecision = async (target, tool, toolInput, requestSignal, settle) => {
    const turn = this.turnAbort.signal
    if (
      !this.active ||
      target.sessionId !== this.session?.thread.id ||
      this.session.acp.awaitingNativeTurn ||
      turn.aborted ||
      this.abort.signal.aborted ||
      requestSignal.aborted
    )
      return settle({ approved: false }).reply
    if (this.headless) return settle(this.denyUnattendedRequest()).reply
    this.detachToolTerminals(target.toolCallId, this.toolInputs.get(target.toolCallId)?.content)
    this.toolInputs.delete(target.toolCallId)
    this.interactiveToolIds.add(target.toolCallId)
    const input = { ...toolInput, responseMode: 'native-request' }
    let canonicalTool: CanonicalToolCall | undefined
    if (tool === 'AskUserQuestion') {
      const askUser = extractAcpAskUserQuestion({ name: tool, title: tool, rawInput: toolInput })
      if (askUser) {
        canonicalTool = {
          kind: 'ask_user_question',
          rawName: tool,
          responseMode: 'native-request',
          questions: askUser.questions,
          ...(askUser.answers && { answers: askUser.answers })
        }
      }
    } else if (tool === 'ExitPlanMode') {
      const planText = typeof toolInput.plan === 'string' ? toolInput.plan : undefined
      canonicalTool = {
        kind: 'exit_plan_mode',
        rawName: tool,
        ...(planText !== undefined && { plan: planText })
      }
    }
    const answer = await this.approve(
      target.toolCallId,
      tool,
      input,
      requestSignal,
      canonicalTool ? { canonicalTool } : undefined
    )
    if (turn.aborted || this.abort.signal.aborted) return settle({ approved: false }).reply
    if (requestSignal.aborted) {
      this.result(target.toolCallId, acpHostError.cancelled().message, true)
      return settle({ approved: false }).reply
    }
    const { reply, output } = settle(answer)
    this.result(target.toolCallId, output)
    return reply
  }
  private configChange?: Promise<void>
  private hostPermissionOverride?: AcpHostPermissionMode
  private linkedNativePlan?: NonNullable<ReturnType<typeof getAcpNativePlanModes>> & { active: boolean }
  private booleanApprovalId?: string
  private launchMode?: LocalAgentSelection & { application: 'reconnect' }
  private launchBypass = false
  private legacyMode?: 'mode' | 'thoughtLevel'
  private legacyPlanKey?: string
  private readonly plans = new Map<string, { part: number; id: string }>()
  private readonly subagents = new Map<string, SubagentEntry>()
  private readonly subagentToolLinks = new Map<string, string>()
  private readonly subagentFlows = new Map<string, SubagentFlow>()
  private readonly pendingSubagentUpdates = new Map<string, AcpSessionUpdate[]>()
  private publishedBackgroundTasks: AgentSessionBackgroundTask[] = []
  private readonly publishedCommandTasks = new Map<string, { task: AgentSessionBackgroundTask; outputFile?: string }>()
  private readonly failedCommandTaskIds = new Set<string>()
  private harnessBackgroundTasks: AcpBackgroundTask[] = []
  private publishedBackgroundWorkActive = false
  private readonly sessionMessages = new Map<string, SessionMessageEntry>()
  private readonly sessionMessageAliases = new Map<string, string>()
  private readonly sessionMessageParts = new Map<
    string,
    {
      slots: Array<{ part: number; type: StandardContentPart['type'] }>
      source: LocalSource
      parentToolCallId?: string
    }
  >()
  private readonly pendingSessionMessages = new Map<string, Set<string>>()
  private readonly approvedWrites: Array<{ path: string; content: string }> = []
  private readonly permissionGrants = createAcpSessionPermissionGrants()
  private readonly interactiveToolIds = new Set<string>()
  private readonly toolInputs = new Map<string, AcpToolCallState>()
  private readonly lateTools = new Map<string, { part: number; source: LocalSource; tool: AcpToolCallState }>()
  private readonly pendingUrlElicitations = new Map<string, AbortController>()
  private hasContextUsageReading = false
  private contextUsageModel?: string
  private usageRevision = 0
  private lastPublishedUsage?: { model: string; used: number; contextWindow?: number }
  private lastPublishedCost?: { nativeSessionId: string; amount: number; currency: string }
  private gatewayContextWindow?: number
  private resumeTokenPublished = false
  private launchConfigSignature: string | undefined
  private readonly skillProcesses = new Set<StdioProcess>()
  private pendingCommandCatalog?: Promise<RuntimeCommand[]>

  override async getSupportedCommands() {
    while (this.pendingCommandCatalog && !this.abort.signal.aborted) await this.pendingCommandCatalog
    return super.getSupportedCommands()
  }

  private placeSteer(inputId: InputId, turn: AbortSignal): boolean {
    const contextId = this.contextId
    if (!this.active || turn.aborted || this.turnAbort.signal !== turn || this.closed || !contextId) return false
    this.endContent()
    this.messageId = undefined
    this.events.push({ type: 'input-state', contextId, input: { inputId, facts: ['accepted', 'placed'] } })
    this.events.push({ type: 'steer-boundary', inputIds: [inputId] })
    this.resetPlans()
    this.continueSource()
    return true
  }

  get threadInput(): AgentRuntimeInput | undefined {
    const steer = this.session?.acp.steer
    if (!steer || this.headless || !this.active) return
    const turn = this.turnAbort.signal
    return {
      steer: {
        whenIdle: steer.whenIdle,
        submit: async ({ inputId, ...input }) => {
          const content = await this.userPrompt(input)
          if (!this.active || turn.aborted || this.turnAbort.signal !== turn || this.closed)
            return {
              status: 'rejected',
              inputId,
              error: { operation: 'steer', code: 'no-active-turn', message: 'ACP turn already ended' }
            }
          const result = await steer.submit({ inputId, content })
          if (result.status === 'acknowledged' && result.facts.includes('placed')) {
            if (!this.placeSteer(inputId, turn)) {
              return { ...result, facts: result.facts.filter((fact) => fact !== 'placed') }
            }
          }
          return result
        }
      }
    }
  }

  get compact() {
    return this.headless || this.closed ? undefined : this.session?.compact
  }

  get inspectContextUsage() {
    return this.session?.contextUsage
  }

  get predictPrompt() {
    return this.session?.acp.predictPrompt
  }

  private readonly preset = this.config.presetId ? localCliPresetById.get(this.config.presetId) : undefined
  private readonly permissionModes = this.preset?.permissionMode

  get effectivePermissionMode() {
    if (this.launchBypass) return 'bypassPermissions'
    const { mode, configOptions } = this.localSessionInfo
    const allowAllId = this.permissionModes?.allowAll
    const allowAll = allowAllId && configOptions?.find(({ id }) => id === allowAllId)
    if (
      allowAll &&
      (allowAll.currentValue === true || ['true', 'on'].includes(String(allowAll.currentValue).toLowerCase()))
    ) {
      return 'bypassPermissions'
    }
    const selected = selectedPermissionMode(mode)
    if (selected || !this.permissionModes) return selected
    for (const option of configOptions ?? []) {
      if (option.type !== 'select' || !option.application) continue
      const active = option.options
        .flatMap((choice) => ('group' in choice ? choice.options : [choice]))
        .find(({ value }) => value === option.currentValue)
      if (active?.permissionMode) return active.permissionMode
    }
    return undefined
  }

  private get hostPermissionMode() {
    const { mode, configOptions } = this.localSessionInfo
    if (selectedPermissionMode(mode) === 'plan') return 'plan'
    if (mode?.options.some(({ value, restrictHost }) => value === mode.currentValue && restrictHost)) return 'plan'
    if (
      configOptions?.some(
        (option) =>
          option.type === 'select' &&
          option.options
            .flatMap((choice) => ('group' in choice ? choice.options : [choice]))
            .some(({ value, restrictHost }) => value === option.currentValue && restrictHost)
      )
    )
      return 'plan'
    if (this.launchBypass) return 'bypassPermissions'
    const nativeMode = this.effectivePermissionMode
    const hostOverride = this.localSessionInfo.hostPermission && this.hostPermissionOverride
    if (this.permissionModes?.nativeApprovalOnly && !this.localSessionInfo.hostPermission) return 'default'
    return nativeMode === 'plan' ? nativeMode : (hostOverride ?? nativeMode)
  }

  // Reaping a non-resumable process would lose access to its native session.
  get retainWhileIdle(): boolean {
    return this.localSessionInfo.resume !== true
  }

  override async reconcile(target: { headless?: boolean } = {}): Promise<AgentRuntimeReconcileResult> {
    const base = await super.reconcile(target)
    if (base !== 'current') return base
    const preset = acpPreset(this.config.presetId)
    // ACP can only attach a missing session endpoint at launch. Existing leases recheck tools per request.
    if (
      !this.redactionLease &&
      !this.active &&
      !this.session?.acp.awaitingNativeTurn &&
      preset?.sessionMcp !== 'unsupported' &&
      getLocalAgentMcpBridge(this.agentId, this.headless)?.canIssueRedactionLease({
        sessionId: this.sessionId,
        agentId: this.agentId
      })
    ) {
      return 'rebuild'
    }
    const modelSwitch = this.gatewayLease?.modelSwitch
    while (!this.closed) {
      const signature = preset?.chatConfigSignature?.(this.config, !!modelSwitch, this.target.sessionModelOverride)
      if (signature !== this.launchConfigSignature) return 'rebuild'
      if (!modelSwitch || this.active || this.session?.acp.awaitingNativeTurn) return 'current'
      if (this.configChange) {
        await this.configChange.catch(() => {})
        continue
      }
      const next = modelSwitch.pending()
      if (!next) return 'current'
      const session = this.session
      if (!session?.acp.model.models.some(({ id }) => id === next.id)) return 'rebuild'

      this.configChange = session.acp
        .selectModel(next.id)
        .then((result) => {
          requireAcpControl(result)
          if (this.closed || !next.authorize()) throw new Error(t('code_cli.model.unsupported'))
          this.authorizedGatewayModel = next.id
          this.gatewayContextWindow = next.contextWindow
        })
        .catch((error: unknown) => {
          void this.close().catch((closeError: unknown) =>
            logger.warn('Failed to close ACP connection after model switch', { error: closeError })
          )
          throw error
        })
      try {
        await this.configChange
      } finally {
        this.configChange = undefined
      }
    }
    return 'rebuild'
  }

  async start(
    cwd: string,
    resume?: string,
    launchBypass = false,
    permissionMode?: AgentPermissionMode,
    options?: AcpStartOptions
  ): Promise<this> {
    try {
      return await this.startConnection(cwd, resume, launchBypass, permissionMode, options)
    } catch (error) {
      throw acpError(error, this.activeProcess.stderr)
    }
  }
  private async startConnection(
    cwd: string,
    resume: string | undefined,
    launchBypass: boolean,
    permissionMode?: AgentPermissionMode,
    options?: AcpStartOptions
  ): Promise<this> {
    const tStart = performance.now()
    const startedAt = Date.now()
    const agentName = this.preset?.name ?? this.config.presetId
    const reportStage = (
      phase: Parameters<NonNullable<AcpStartOptions['onConnectionStage']>>[0]['phase'],
      restoreMode?: 'resume' | 'load'
    ) => {
      options?.onConnectionStage?.({
        phase,
        startedAt,
        ...(agentName ? { agentName } : {}),
        ...(restoreMode ? { restoreMode } : {})
      })
    }
    reportStage('launching')
    this.launchBypass = !this.headless && launchBypass && !!getAcpLaunchBypassArgs(this.config)
    const preset = acpPreset(this.config.presetId)
    const signature = preset?.chatConfigSignature?.(this.config, undefined, this.target.sessionModelOverride)
    const liveModelSignature = preset?.chatConfigSignature?.(this.config, true, this.target.sessionModelOverride)
    const { launch, gateway, skillOverlayLease, mode, contextWindow, skillMountFallback } = await prepareAcpChatLaunch(
      workspaceLaunchConfig(this.config, cwd),
      this.sessionId,
      this.abort.signal,
      this.launchBypass,
      permissionMode,
      this.target.sessionModelOverride,
      options?.localSkillMount
    )
    const tLaunchResolved = performance.now()
    if (this.abort.signal.aborted) {
      await Promise.allSettled([gateway?.dispose(), skillOverlayLease?.dispose()])
      this.abort.signal.throwIfAborted()
    }
    this.gatewayLease = gateway
    this.skillOverlayLease = skillOverlayLease
    this.authorizedGatewayModel =
      launch.nativeModel &&
      (gateway?.modelSwitch || (gateway && dshModelAddress(launch.nativeModel, DEEPSEEK_HARNESS_GATEWAY_ROUTE)))
        ? launch.nativeModel
        : undefined
    this.launchConfigSignature = gateway?.modelSwitch ? liveModelSignature : signature
    this.gatewayContextWindow = gateway?.modelSwitch?.contextWindow ?? contextWindow
    this.launchMode = mode
    this.harness = bindAcpHarness(this.config.presetId, this.decideRequest, launch)
    const declaration = getLocalAgentPreset(this.config.presetId)?.skillCommands
    const readSkills =
      declaration?.source === 'cli' && !this.headless && !this.config.executableOverride
        ? acpPreset(this.config.presetId)?.readSkills
        : undefined
    const spawnSkillProcess: SpawnStdio = (spec) => {
      this.abort.signal.throwIfAborted()
      const child = spawnLocalAgentStdio(spec)
      this.skillProcesses.add(child)
      void child.closed.then(() => this.skillProcesses.delete(child))
      return child
    }
    const loadSkills =
      readSkills &&
      (() =>
        readSkills({ ...launch, cwd }, spawnSkillProcess, this.abort.signal).catch((error: unknown) => {
          if (!this.abort.signal.aborted) {
            logger.debug('Native Skill catalog unavailable', {
              presetId: this.config.presetId,
              error: error instanceof Error ? error.name : undefined
            })
          }
          return []
        }))
    let readingSkills = loadSkills?.()
    let receivedCommands = false
    const publishSkillCatalog =
      loadSkills &&
      ((commands: RuntimeCommand[]) => {
        receivedCommands = true
        readingSkills ??= loadSkills()
        const pending = readingSkills.then((skills) => {
          const names = new Set(commands.map(({ name }) => name))
          if (declaration?.source === 'cli' && declaration.invocation === 'skill-tool') {
            return [
              ...commands,
              ...skills.flatMap(({ name, description }) =>
                names.has(`skill:${name}`)
                  ? []
                  : [{ name: `skill:${name}`, description, argumentHint: '', skill: true as const }]
              )
            ]
          }
          return commands.map((command) =>
            !names.has(`skill:${command.name}`) &&
            skills.some(
              ({ name, description, descriptionPrefix }) =>
                name === command.name &&
                (descriptionPrefix ? command.description.startsWith(description) : description === command.description)
            )
              ? { ...command, skill: true as const }
              : command
          )
        })
        this.pendingCommandCatalog = pending
        void pending.then((catalog) => {
          if (this.pendingCommandCatalog !== pending) return
          this.pendingCommandCatalog = undefined
          readingSkills = undefined
          if (!this.abort.signal.aborted) this.publishCommands(catalog)
        })
      })
    const events = publishSkillCatalog ? { ...this.liveEvents, commands: publishSkillCatalog } : this.liveEvents
    const sharing = this.preset?.processSharing
    const resumeMode = this.preset?.capabilities?.resumeSemantics?.mcpServersMode
    const canShare =
      sharing !== undefined &&
      !this.headless &&
      !gateway &&
      !skillOverlayLease &&
      !this.config.executableOverride &&
      !this.config.sourceModelId &&
      !preset?.acquireGateway &&
      !this.launchBypass
    const resumeNeedsFreshProcess = Boolean(resume) && sharing !== 'without-mcp' && resumeMode !== 'replace'
    const acquireBrowser = () =>
      acquireLocalAgentBrowserLease({
        sessionId: this.sessionId,
        agentId: this.agentId,
        config: this.config,
        headless: this.headless,
        signal: this.abort.signal,
        turnSignal: () => (this.active ? this.turnAbort.signal : AbortSignal.abort()),
        permissionMode: () => this.hostPermissionMode
      })
    const acquireRedaction = () =>
      acquireLocalAgentMcpLease(
        {
          sessionId: this.sessionId,
          agentId: this.agentId,
          headless: this.headless,
          signal: this.abort.signal,
          turnSignal: () => (this.active ? this.turnAbort.signal : AbortSignal.abort()),
          permissionMode: () => this.hostPermissionMode
        },
        (bridge, input) => bridge.issueRedactionLease(input)
      )
    const acquireCapability = () =>
      preset?.sessionMcp !== 'unsupported'
        ? acquireLocalAgentCapabilityLeases({
            sessionId: this.sessionId,
            agentId: this.agentId,
            headless: this.headless,
            signal: this.abort.signal,
            selectedKnowledgeBaseIds: options?.knowledgeBaseIds,
            permissionMode: () => this.hostPermissionMode,
            attachedSkills: options?.attachedSkills,
            includeSkillBridge: this.useSkillBridge
          })
        : Promise.resolve(undefined)
    this.attachedSkills = options?.attachedSkills
    this.mountedSkillsDir = mountedSkillsDirectory(options?.localSkillMount, launch.env)
    this.useSkillBridge =
      Boolean(options?.useSkillBridge) ||
      Boolean(skillMountFallback && preset?.sessionMcp !== 'unsupported' && options?.attachedSkills?.length)
    let effectiveSystemPrompt = options?.systemPrompt
    if (skillMountFallback && !options?.useSkillBridge && this.useSkillBridge && options?.attachedSkills?.length) {
      const appendix = buildLocalAgentSkillPromptAppendix(options.attachedSkills)
      const prev = extractSystemPromptText(effectiveSystemPrompt)
      const combined = prev ? `${prev}\n\n${appendix}` : appendix
      effectiveSystemPrompt =
        typeof effectiveSystemPrompt === 'object' ? { ...effectiveSystemPrompt, text: combined } : combined
    }
    const tBrowserStart = performance.now()
    if (canShare) {
      this.browserLease = await acquireBrowser()
      if (preset?.sessionMcp !== 'unsupported') this.redactionLease = await acquireRedaction()
      this.capabilityLeases = await acquireCapability()
    }
    const hasInjectedMcp =
      Boolean(this.browserLease) || Boolean(this.redactionLease) || Boolean(this.capabilityLeases?.leases.length)
    const shared = canShare && !resumeNeedsFreshProcess && (!hasInjectedMcp || sharing !== 'without-mcp')
    // Overlap MCP bridge lease acquisition with child process spawn and ACP initialize.
    const pendingBrowserLease =
      !canShare && preset?.sessionMcp !== 'unsupported'
        ? acquireBrowser().catch((error) => {
            logger.debug('Parallel browser lease acquisition failed', { error })
            return undefined
          })
        : undefined
    const pendingCapabilityLeases =
      !canShare && preset?.sessionMcp !== 'unsupported'
        ? acquireCapability().catch((error) => {
            logger.debug('Parallel capability lease acquisition failed', { error })
            return undefined
          })
        : undefined
    const disposePendingMcpLeases = async () => {
      if (pendingBrowserLease) {
        const lease = await pendingBrowserLease
        if (lease && this.browserLease !== lease) await lease.dispose().catch(() => {})
      }
      if (pendingCapabilityLeases) {
        const leases = await pendingCapabilityLeases
        if (leases && this.capabilityLeases !== leases) await leases.dispose().catch(() => {})
      }
    }
    let client: ReturnType<typeof connectAcpStdio>
    let usesPerSessionEvents = shared
    let warmHit = false
    let agent: Awaited<ReturnType<ReturnType<typeof connectAcpStdio>['initialize']>>
    let tInitialized = 0
    try {
      if (shared) {
        const { agentId, config, sessionId } = this
        const capabilities = this.preset?.capabilities
        const lease = await acquireSharedAcp({ agentId, presetId: config.presetId, cwd, launch }, async (retire) => {
          const usageId = await acquireAcpWorkspaceUsage(sessionId, cwd)
          try {
            const process = new AcpProcess()
            const router = sharedCallbacks()
            const decisionRouter = createHarnessDecisionRouter()
            const sharedHarness = bindAcpHarness(config.presetId, decisionRouter.decide, launch)
            const client = await process.open(
              config,
              launch,
              cwd,
              new AbortController().signal,
              (stdin, stdout, clientInfo) =>
                connectAcpStdio(stdin, stdout, {
                  clientInfo,
                  backendId: runtimeId<'backend'>(agentId),
                  capabilities,
                  closeAndJoin: () => process.close(),
                  report: (error) => logger.warn('ACP runtime operation failed', { error }),
                  authCapabilities: { terminal: true },
                  callbacks: router.callbacks,
                  events: 'per-session',
                  harness: sharedHarness
                })
            )
            if (client.signal.aborted) retire()
            else client.signal.addEventListener('abort', retire, { once: true })
            return {
              resource: { client, router, decisionRouter },
              close: wrapSharedCloseWithUsage(client, sessionId, cwd, usageId)
            }
          } catch (error) {
            releaseAcpWorkspaceUsage(usageId)
            throw error
          }
        })
        client = lease.resource.client
        const unregisterCallbacks = lease.resource.router.register(this.hostCallbacks(cwd, launch.env), (id) =>
          this.isOwnedSession(id)
        )
        const unregisterDecisions = lease.resource.decisionRouter.register(this.decideRequest, (id) =>
          this.isOwnedSession(id)
        )
        const unregister = () => {
          unregisterCallbacks()
          unregisterDecisions()
        }
        const exited = () => {
          this.finish(new Error('ACP disconnected'))
          this.dispose()
          unregister()
          void lease.release().catch((error) => logger.warn('ACP shutdown failed', { error }))
        }
        this.shutdownRuntime = async () => {
          client.signal.removeEventListener('abort', exited)
          unregister()
          try {
            await this.session?.release()
          } finally {
            await lease.release()
          }
        }
        client.signal.addEventListener('abort', exited, { once: true })
        if (this.abort.signal.aborted || client.signal.aborted) {
          await this.shutdownRuntime()
          this.abort.signal.throwIfAborted()
          client.signal.throwIfAborted()
        }
      } else {
        const canClaimWarm = !this.headless && !gateway && !preset?.acquireGateway && !preset?.prepareChat
        const warmResource = canClaimWarm
          ? await acpWarmProcessPool.claim(
              {
                agentId: this.agentId,
                presetId: this.config.presetId,
                cwd,
                executable: launch.executable,
                args: launch.args,
                env: launch.env,
                launchBypass: this.launchBypass
              },
              this.abort.signal
            )
          : undefined
        if (warmResource) {
          warmHit = true
          usesPerSessionEvents = true
          this.activeProcess = warmResource.process
          client = warmResource.client
          const unregisterCallbacks = warmResource.router.register(this.hostCallbacks(cwd, launch.env), (id) =>
            this.isOwnedSession(id)
          )
          const unregisterDecisions = warmResource.decisionRouter.register(this.decideRequest, (id) =>
            this.isOwnedSession(id)
          )
          const unregister = () => {
            unregisterCallbacks()
            unregisterDecisions()
          }
          const exited = () => {
            this.finish(new Error('ACP disconnected'))
            this.dispose()
            unregister()
          }
          client.signal.addEventListener('abort', exited, { once: true })
          const releaseClient = leaseResource('isolated', {
            ownership: 'owned',
            resource: client,
            close: () => client.shutdown()
          }).release
          this.shutdownRuntime = async () => {
            client.signal.removeEventListener('abort', exited)
            unregister()
            try {
              await this.session?.release()
            } finally {
              await releaseClient()
            }
          }
        } else {
          client = await this.process.open(
            this.config,
            launch,
            cwd,
            this.abort.signal,
            (stdin, stdout, clientInfo) =>
              connectAcpStdio(stdin, stdout, {
                clientInfo,
                backendId: runtimeId<'backend'>(this.agentId),
                capabilities: this.preset?.capabilities,
                closeAndJoin: () => this.process.close(),
                report: (error) => logger.warn('ACP runtime operation failed', { error }),
                denyMutation: this.headless
                  ? (id) => {
                      this.requireSession(id)
                      return acpHostError.invalidRequest(this.denyUnattendedRequest().reason)
                    }
                  : undefined,
                ...(this.headless ? {} : { authCapabilities: { terminal: true } }),
                callbacks: this.hostCallbacks(cwd, launch.env),
                events,
                harness: this.harness
              }),
            (error) => {
              this.finish(error)
              this.dispose()
            }
          )
          this.shutdownRuntime = leaseResource('isolated', {
            ownership: 'owned',
            resource: client,
            close: () => client.shutdown()
          }).release
        }
      }
      if (!warmHit) reportStage('handshaking')
      agent = await client.initialize(usesPerSessionEvents ? events : undefined)
      tInitialized = performance.now()
      if (this.abort.signal.aborted) {
        await disposePendingMcpLeases()
        this.abort.signal.throwIfAborted()
      }
      if (pendingBrowserLease) this.browserLease = await pendingBrowserLease
      if (pendingCapabilityLeases) this.capabilityLeases = await pendingCapabilityLeases
      if (this.abort.signal.aborted) {
        await disposePendingMcpLeases()
        this.abort.signal.throwIfAborted()
      }
    } catch (error) {
      await disposePendingMcpLeases()
      throw error
    }
    const { response } = agent
    this.localSessionInfo.subscriptionUsage = advertisesAcpSubscriptionUsage(response) ? true : undefined
    this.localSessionInfo.protocolInfo = acpProtocolInfo(response)
    logger.info('ACP handshake completed', {
      agentId: this.agentId,
      protocolVersion: response.protocolVersion,
      agent: this.localSessionInfo.protocolInfo.agent
    })
    this.localSessionInfo.resume = !!agent.restore
    this.promptCapabilities = response.agentCapabilities?.promptCapabilities ?? {}
    this.localSessionInfo.images = this.promptCapabilities.image === true
    this.localSessionInfo.audio = this.promptCapabilities.audio === true
    const tBrowserReady = performance.now()
    if (!canShare && preset?.sessionMcp !== 'unsupported') this.redactionLease = await acquireRedaction()
    const mcpServers = this.buildInjectedMcpServers(
      response.agentCapabilities?.mcpCapabilities?.http === true,
      shared && sharing === 'unique-session-mcp'
    )
    const additionalDirectories = options?.additionalDirectories?.length
      ? [...options.additionalDirectories]
      : undefined
    const rawSystemPrompt = buildAcpSystemPrompt(effectiveSystemPrompt)
    const supportsNativeSystemPrompt = Boolean(response.agentCapabilities?.sessionCapabilities?.systemPrompt)
    const useFallbackSystemPrompt = !supportsNativeSystemPrompt && Boolean(options?.allowSystemPromptFallback)
    const systemPrompt = useFallbackSystemPrompt ? undefined : rawSystemPrompt
    if (useFallbackSystemPrompt && (!resume || this.context)) {
      const promptText = rawSystemPrompt?.content
        .map((block) => block.text)
        .join('\n\n')
        .trim()
      this.pendingFallbackSystemPrompt = planFallbackSystemPrompt({
        promptText,
        isResume: Boolean(resume),
        previousHash: resume ? this.context?.runtimeMeta?.injectedPromptHash : undefined
      })
    }
    const sessionConfig = {
      cwd,
      mcpServers,
      ...(additionalDirectories && { additionalDirectories }),
      ...(systemPrompt && { systemPrompt })
    }
    let tConfigureMs = 0
    const configure = async (session: AcpThreadHandle) => {
      this.abort.signal.throwIfAborted()
      const boundGateway = !!this.config.sourceModelId || !!this.gatewayLease
      const selection = acpModelSelection(this.config, launch, {
        required: boundGateway || !!this.target.sessionModelOverride,
        unsupported: session.acp.model.status === 'unsupported'
      })
      if (
        this.authorizedGatewayModel &&
        selection.model &&
        dshModelAddress(selection.model, DEEPSEEK_HARNESS_GATEWAY_ROUTE)
      ) {
        selection.model = this.authorizedGatewayModel
      }
      if (!selection.model) return
      const available = session.acp.model.models.map(({ id }) => id)
      const model = boundGateway
        ? resolveConfiguredAcpModel(this.config.presetId, selection.model, available)
        : selection.model
      if (
        resume &&
        !boundGateway &&
        session.acp.model.activeModel?.id &&
        (!this.target.sessionModelOverride || !available.length)
      )
        return
      if (session.acp.model.activeModel?.id === model) return
      reportStage('configuring')
      const tCfg0 = performance.now()
      requireAcpControl(await session.acp.selectInitialModel({ ...selection, model }))
      tConfigureMs += performance.now() - tCfg0
    }
    if (resume && !agent.restore)
      throw new LocalAgentSessionRestoreError('This agent cannot restore the previous conversation')
    const tSessionOpenStart = performance.now()
    if (resume && agent.restore) {
      const restoreMode =
        this.harness?.preferredRestore === 'load'
          ? response.agentCapabilities?.loadSession
            ? 'load'
            : 'resume'
          : response.agentCapabilities?.sessionCapabilities?.resume
            ? 'resume'
            : 'load'
      reportStage('resuming', restoreMode)
      await agent.restore({ ...sessionConfig, sessionId: resume }, configure).catch((error: unknown) => {
        const failure = acpError(error)
        if (
          failure instanceof Error &&
          'code' in failure &&
          (failure.code === -32601 ||
            failure.code === -32002 ||
            this.harness?.isMissingSessionError?.({ code: failure.code, message: failure.message }, resume) ||
            (failure.code !== -32000 && isMissingAcpSessionMessage(failure.message, resume)))
        )
          throw new LocalAgentSessionRestoreError(failure.message)
        throw error
      })
    } else {
      reportStage('creating')
      await agent.create(sessionConfig, configure)
    }
    const tSessionOpened = performance.now()
    this.abort.signal.throwIfAborted()
    if (!receivedCommands && declaration?.source === 'cli' && declaration.invocation === 'skill-tool')
      publishSkillCatalog?.([])
    if (this.launchBypass && selectedPermissionMode(this.localSessionInfo.mode) === 'plan') {
      reportStage('configuring')
      const nativePlan = getAcpNativePlanModes(this.localSessionInfo.mode)
      if (!nativePlan) throw new Error('Could not exit Plan for the launch permission')
      await this.setMode(nativePlan.configId, nativePlan.work)
      if (this.localSessionInfo.mode?.currentValue !== nativePlan.work)
        throw new Error('The agent did not exit Plan for the launch permission')
    }
    this.localSessionInfo.protocolInfo.verified.push('session')
    // Fresh ACP sessions with 0 turns may not be persisted on disk yet; defer resume-token until a turn runs.
    if (resume) this.publishSessionResumeToken()
    this.publishSessionInfo()
    logger.info('ACP session startup metrics', {
      agentId: this.agentId,
      presetId: this.config.presetId,
      mode: resume ? 'resume' : 'new',
      shared,
      warmHit,
      resolveCliMs: Math.round(tLaunchResolved - tStart),
      spawnAndInitMs: Math.round(tInitialized - tLaunchResolved),
      browserLeaseMs: Math.round(tBrowserReady - tBrowserStart),
      sessionOpenMs: Math.round(tSessionOpened - tSessionOpenStart),
      configureMs: Math.round(tConfigureMs),
      totalMs: Math.round(performance.now() - tStart)
    })
    return this
  }
  private hostCallbacks(cwd: string, env: NodeJS.ProcessEnv): AcpClientCallbacks {
    return {
      elicitation: async (params, { signal: requestSignal }) => {
        if (params.mode !== 'form') throw acpHostError.invalidRequest('Unsupported elicitation mode')
        if (
          !this.active ||
          !('sessionId' in params) ||
          typeof params.sessionId !== 'string' ||
          !this.isOwnedSession(params.sessionId) ||
          this.abort.signal.aborted
        )
          return { action: 'cancel' }
        this.openCommandReply()
        try {
          const rawToolCallId =
            params.sessionId === this.session?.thread.id &&
            'toolCallId' in params &&
            typeof params.toolCallId === 'string'
              ? params.toolCallId
              : undefined
          const existingTool = rawToolCallId ? this.toolInputs.get(rawToolCallId) : undefined
          const existingOwner = rawToolCallId ? this.tools.get(rawToolCallId)?.name : undefined
          const adoptedToolCallId =
            rawToolCallId &&
            (existingOwner === 'AskUserQuestion' ||
              (existingTool &&
                (isAskUserQuestionAcpToolName(existingTool.name) ||
                  isAskUserQuestionAcpToolName(existingTool.title) ||
                  extractAcpAskUserQuestion(existingTool) != null)))
              ? rawToolCallId
              : undefined
          if (adoptedToolCallId) {
            this.detachToolTerminals(adoptedToolCallId, existingTool?.content)
            this.toolInputs.delete(adoptedToolCallId)
            this.interactiveToolIds.add(adoptedToolCallId)
          }
          return await this.elicit(
            params.message,
            params.requestedSchema,
            this.localSessionInfo.protocolInfo?.agent?.name ?? this.config.presetId ?? 'ACP',
            requestSignal,
            adoptedToolCallId
          )
        } catch (error) {
          if (error instanceof RangeError) throw acpHostError.invalidRequest(error.message)
          throw error
        }
      },
      ...(!this.headless && {
        urlElicitation: async (params, { signal: requestSignal }) => {
          if (
            !this.active ||
            !('sessionId' in params) ||
            params.sessionId !== this.session?.thread.id ||
            this.abort.signal.aborted
          )
            return { action: 'cancel' }
          const target = URL.parse(params.url)
          if (
            !target ||
            (target.protocol !== 'https:' && target.protocol !== 'http:') ||
            target.username ||
            target.password
          )
            throw acpHostError.invalidRequest('Invalid elicitation URL')
          this.openCommandReply()
          return this.elicitUrl(params.elicitationId, target.href, params.message, requestSignal)
        }
      }),
      elicitationComplete: (params) => {
        this.pendingUrlElicitations.get(params.elicitationId)?.abort()
      },
      permission: async (params, { signal: requestSignal }) => {
        if (
          !this.active ||
          !this.isOwnedSession(params.sessionId) ||
          this.session?.acp.awaitingNativeTurn ||
          this.abort.signal.aborted
        )
          return { outcome: { outcome: 'cancelled' } }
        this.openCommandReply()
        if (this.headless) {
          this.denyUnattendedRequest()
          const rejection = params.options.find((option) => option.kind === 'reject_once')
          return {
            outcome: rejection
              ? { outcome: 'selected' as const, optionId: rejection.optionId }
              : { outcome: 'cancelled' as const }
          }
        }
        const isPrimarySession = params.sessionId === this.session?.thread.id
        const id = params.toolCall.toolCallId
        const approvalId = isPrimarySession ? id : `acp-subagent:${params.sessionId}:${id}:${randomUUID()}`
        const signal = AbortSignal.any([this.turnAbort.signal, requestSignal])
        const question = this.harness?.permissionQuestion?.(params)
        if (question) {
          const questionInput = {
            questions: [
              {
                id: approvalId,
                question: question.text,
                header: 'Question',
                multiSelect: false,
                ...(question.allowCustomAnswer === false && { allowCustomAnswer: false }),
                options: question.options
              }
            ],
            responseMode: 'native-request' as const
          }
          this.interactiveToolIds.add(approvalId)
          const answer = await this.approve(approvalId, 'AskUserQuestion', questionInput, signal, {
            canonicalTool: {
              kind: 'ask_user_question',
              rawName: 'AskUserQuestion',
              responseMode: 'native-request',
              questions: questionInput.questions
            }
          })
          if (this.abort.signal.aborted || signal.aborted) return { outcome: { outcome: 'cancelled' } }
          const choice = answer.approved ? selectedQuestionAnswer(answer.updatedInput) : undefined
          const optionId = choice ? question.optionIdFor(choice) : undefined
          const selectedOption = optionId ? params.options.find((option) => option.optionId === optionId) : undefined
          const outcome = selectedOption
            ? { outcome: 'selected' as const, optionId: selectedOption.optionId }
            : { outcome: 'cancelled' as const }
          const selectedLabel = selectedOption ? selectedOption.name.trim() || choice : undefined
          if (this.active) {
            this.result(approvalId, {
              ...questionInput,
              answers: selectedLabel ? { [approvalId]: selectedLabel } : {},
              outcome
            })
          }
          return { outcome }
        }
        const sessionCwd = this.effectiveSessionCwd(params.sessionId, cwd)
        const knownTool = isPrimarySession && this.tools.has(id)
        const options = params.options
        const previousTool = isPrimarySession ? this.toolInputs.get(id) : undefined
        const mergedTool = mergeAcpTool(previousTool, params.toolCall)
        const newlyLinked: string[] = []
        const tool = isPrimarySession
          ? this.applyToolContentTerminals(
              id,
              previousTool,
              mergedTool,
              params.toolCall.content ?? undefined,
              newlyLinked
            )
          : mergedTool
        if (this.active && isPrimarySession) {
          // Merge permission toolCall once in receive order so mid-approval updates are not overwritten later.
          this.toolInputs.set(id, tool)
          if (knownTool || previousTool) this.publishTool(id, tool)
        }
        if (newlyLinked.length) this.flushLinkedSubagents(newlyLinked)
        const isInjectedCapabilityTool = (candidate: AcpToolCallState | undefined): boolean => {
          if (!candidate || classifyAcpToolKind(candidate) !== 'other') return false
          const raw = (resolveAcpToolName(candidate) ?? candidate.name ?? candidate.title ?? '').trim()
          if (!raw) return false
          const normalized = this.normalizeInjectedMcpToolName(raw)
          return (
            this.capabilityLeases?.leases.some((lease) => matchesInjectedLeaseToolName(normalized, lease.name)) ?? false
          )
        }
        const policyDecision =
          isInjectedCapabilityTool(tool) ||
          (previousTool != null && classifyAcpToolKind(tool) === 'other' && isInjectedCapabilityTool(previousTool)) ||
          (this.browserLease &&
            isHostBrowserControlAllowed(this.config) &&
            (isInjectedAcpAutomationTool(tool, this.config.presetId) ||
              (previousTool != null &&
                classifyAcpToolKind(tool) === 'other' &&
                isInjectedAcpAutomationTool(previousTool, this.config.presetId))))
            ? 'allow'
            : evaluateAcpPermissionRequest({
                mode: this.hostPermissionMode,
                tool,
                cwd: sessionCwd,
                grants: this.permissionGrants
              })
        const autoSelected = policyDecision === 'allow' ? selectAutoAllowPermissionOption(options) : undefined
        let selected: (typeof options)[number] | undefined
        let grantedSession = false
        if (autoSelected) {
          selected = autoSelected
        } else {
          const allowOnceOption = options.find((o) => o.kind === 'allow_once')
          const promptOptions: ToolApprovalOption[] = mapAcpPermissionOptions(
            options,
            this.harness?.describePermissionOption
          )
          if (allowOnceOption && !options.some((option) => option.kind === 'allow_always')) {
            const allowOnceIndex = promptOptions.findIndex((option) => option.decision === 'accept')
            promptOptions.splice(allowOnceIndex + 1, 0, {
              optionId: HOST_ALLOW_SESSION_OPTION_ID,
              decision: 'acceptForSession',
              label: 'allow_session',
              name: 'Allow for session'
            })
          }
          const canonicalTool = stripCanonicalToolOutput(this.projectTool(tool))
          const approvalInput = (
            typeof tool.rawInput === 'object' && tool.rawInput !== null && !Array.isArray(tool.rawInput)
              ? tool.rawInput
              : {}
          ) as Record<string, unknown>
          const answer = await this.approve(
            approvalId,
            externalToolName(tool.name ?? previousTool?.name),
            approvalInput,
            signal,
            {
              approval: {
                options: promptOptions,
                ...(isPrimarySession &&
                  this.harness?.denialFollowUp &&
                  this.threadInput?.steer &&
                  options.some((option) => option.kind === 'reject_once') && { denialDelivery: 'followUp' })
              },
              canonicalTool
            }
          )
          const requested = answer.updatedInput?.localPermissionOption
          if (this.abort.signal.aborted || signal.aborted) {
            selected = undefined
          } else if (answer.approved && requested === HOST_ALLOW_SESSION_OPTION_ID && allowOnceOption) {
            selected = allowOnceOption
            grantedSession = true
          } else if (typeof requested === 'string') {
            selected = options.find(
              (o) => o.optionId === requested && o.kind.startsWith(answer.approved ? 'allow_' : 'reject_')
            )
            if (!selected && answer.approved) {
              // Fall back to allow_once rather than cancelling an approved turn if an option disappeared.
              const matchedPrompt = promptOptions.find(
                (o) => o.optionId === requested && isAllowApprovalDecision(o.decision)
              )
              if (matchedPrompt?.decision === 'acceptForSession' && allowOnceOption) {
                selected = allowOnceOption
                grantedSession = true
              }
            }
          } else {
            selected = answer.approved
              ? options.find((o) => o.kind === 'allow_once')
              : (options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always'))
          }
        }
        const outcome = selected
          ? { outcome: 'selected' as const, optionId: selected.optionId }
          : { outcome: 'cancelled' as const }
        if (selected?.kind.startsWith('allow_')) {
          if (!autoSelected && (grantedSession || selected.kind === 'allow_always')) {
            recordAcpAlwaysAllowGrant(this.permissionGrants, tool)
          }
          for (const content of params.toolCall.content ?? []) {
            if (content.type === 'diff')
              this.approvedWrites.push({ path: path.resolve(sessionCwd, content.path), content: content.newText })
          }
        }
        if (isPrimarySession && this.active && (knownTool || previousTool)) {
          const currentTool = this.toolInputs.get(id) ?? tool
          this.publishTool(id, currentTool)
        } else if (
          !autoSelected &&
          !knownTool &&
          this.active &&
          (!isPrimarySession || this.toolInputs.get(id) === tool)
        ) {
          this.result(approvalId, outcome)
        }
        return { outcome }
      },
      readTextFile: async (params, { signal }) => {
        this.requireSession(params.sessionId)
        const readPath = path.resolve(this.effectiveSessionCwd(params.sessionId, cwd), params.path)
        if (this.headless && !isPathWithinWorkspace(readPath, cwd)) {
          throw acpHostError.invalidRequest(this.denyUnattendedRequest().reason)
        }
        if (params.line != null && params.line <= 0) {
          throw acpHostError.invalidRequest('line must be a positive 1-based line number')
        }
        // Agents may write back what they read, so an oversized read must fail, never truncate.
        const { size } = await fs.stat(readPath)
        if (!params.limit && size > MAX_WHOLE_READ_BYTES) {
          throw acpHostError.invalidRequest(
            `File is ${size} bytes, above the ${MAX_WHOLE_READ_BYTES}-byte whole-file read limit; pass line and limit to read it in parts`
          )
        }
        if (size > MAX_PAGED_READ_BYTES) {
          throw acpHostError.invalidRequest(`File is ${size} bytes, above the ${MAX_PAGED_READ_BYTES}-byte read limit`)
        }
        const bytes = await fs.readFile(readPath, { signal }).catch((error) => {
          if (signal.aborted) throw acpHostError.cancelled()
          throw error
        })
        // A lossy decode would turn untouched bytes into replacement characters on write-back.
        if (!isUtf8(bytes)) throw acpHostError.invalidRequest('File is not valid UTF-8 text')
        const lines = bytes.toString('utf8').split('\n')
        const start = Math.max(0, (params.line ?? 1) - 1)
        const end = params.limit != null ? start + Math.max(0, params.limit) : undefined
        return {
          content: lines.slice(start, end).join('\n')
        }
      },
      writeTextFile: async (params, { signal: requestSignal }) => {
        this.requireSession(params.sessionId)
        if (!this.active) throw acpHostError.invalidRequest('Inactive ACP session')
        const id = randomUUID()
        const signal = AbortSignal.any([this.turnAbort.signal, requestSignal])
        const sessionCwd = this.effectiveSessionCwd(params.sessionId, cwd)
        const targetPath = path.resolve(sessionCwd, params.path)
        const grant = this.approvedWrites.findIndex(
          (write) => write.path === targetPath && write.content === params.content
        )
        if (grant >= 0) this.approvedWrites.splice(grant, 1)
        const decision = evaluateAcpClientWrite({
          mode: this.hostPermissionMode,
          targetPath,
          cwd: sessionCwd,
          hasExactApprovedWrite: grant >= 0,
          grants: this.permissionGrants
        })
        const needsPrompt = decision === 'ask'
        try {
          if (needsPrompt) {
            const canonicalWrite: CanonicalToolCall = {
              kind: 'write',
              rawName: 'Write',
              title: 'Write',
              filePath: targetPath,
              content: params.content
            }
            const answer = await this.approve(id, 'Write', { path: targetPath, content: params.content }, signal, {
              canonicalTool: canonicalWrite,
              approval: { options: HOST_SCOPED_PERMISSION_OPTIONS }
            })
            if (!answer.approved || this.abort.signal.aborted || signal.aborted) throw new Error('File write denied')
            if (answer.updatedInput?.localPermissionOption === 'allow_session') {
              this.permissionGrants.allowWrite = true
            }
          }
          if (signal.aborted) throw acpHostError.cancelled()
          await fs.mkdir(path.dirname(targetPath), { recursive: true })
          await fs.writeFile(targetPath, params.content, { signal })
          if (needsPrompt) this.result(id, { path: targetPath })
          return {}
        } catch (error) {
          if (needsPrompt) this.result(id, String(error), true)
          if (signal.aborted) throw acpHostError.cancelled()
          throw error
        }
      },
      terminal: {
        create: async (params, { signal: requestSignal }) => {
          this.requireSession(params.sessionId)
          const id = randomUUID()
          const signal = AbortSignal.any([this.turnAbort.signal, requestSignal])
          const sessionCwd = this.effectiveSessionCwd(params.sessionId, cwd)
          const terminalCwd = params.cwd ? path.resolve(sessionCwd, params.cwd) : sessionCwd
          const decision = evaluateAcpClientTerminal({
            mode: this.hostPermissionMode,
            grants: this.permissionGrants
          })
          const needsPrompt = decision === 'ask'
          if (needsPrompt) {
            const terminalInput = {
              command: params.command,
              args: params.args,
              cwd: terminalCwd,
              env: params.env ?? []
            }
            const canonicalTerminal: CanonicalToolCall = {
              kind: 'shell',
              rawName: 'Terminal',
              title: 'Terminal',
              command: formatShellCommandArgv(params.command, params.args),
              cwd: terminalCwd
            }
            const answer = await this.approve(id, 'Terminal', terminalInput, signal, {
              canonicalTool: canonicalTerminal,
              approval: { options: HOST_SCOPED_PERMISSION_OPTIONS }
            })
            if (!answer.approved || this.abort.signal.aborted || signal.aborted) {
              this.result(id, 'Terminal execution denied', true)
              if (signal.aborted) throw acpHostError.cancelled()
              throw new Error('Terminal execution denied')
            }
            if (answer.updatedInput?.localPermissionOption === 'allow_session') {
              this.permissionGrants.allowExecute = true
            }
          }
          const terminalId = randomUUID()
          const terminalEnv = Object.fromEntries(
            Object.entries({ ...env, ...Object.fromEntries((params.env ?? []).map((e) => [e.name, e.value])) }).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string'
            )
          )
          const shell =
            params.args === undefined &&
            /\s/.test(params.command) &&
            !(await fs.access(path.resolve(terminalCwd, params.command)).then(
              () => true,
              () => false
            )) &&
            !(await findExecutableInEnv(params.command, { env: terminalEnv, signal }))
          signal.throwIfAborted()
          const proc = crossPlatformSpawn(params.command, params.args ?? [], {
            cwd: terminalCwd,
            env: terminalEnv,
            shell,
            detached: process.platform !== 'win32'
          })
          const terminalCommand = params.args?.length ? [params.command, ...params.args].join(' ') : params.command
          const terminal: Terminal = {
            command: terminalCommand,
            child: proc,
            tools: new Set(),
            output: '',
            bytes: 0,
            truncated: false,
            exited: new Promise((resolve) => {
              proc.once('close', (code, signal) =>
                resolve({ exitCode: code ?? undefined, signal: signal ?? undefined })
              )
              proc.once('error', (error) => {
                receive(error.message)
                resolve({ exitCode: 1 })
              })
            })
          }
          const limit = Math.min(params.outputByteLimit ?? 1024 * 1024, 1024 * 1024)
          const receive = (data: string) => {
            const bytes = Buffer.byteLength(data)
            let append = data
            let drop = 0
            if (terminal.bytes + bytes > limit) {
              terminal.truncated = true
              if (bytes >= limit) {
                const buffer = Buffer.from(data)
                let start = bytes - limit
                while (start < bytes && (buffer[start] & 0xc0) === 0x80) start++
                append = buffer.subarray(start).toString('utf8')
                drop = terminal.output.length
                terminal.bytes = bytes - start
              } else {
                let length = terminal.bytes + bytes
                for (const char of terminal.output) {
                  length -= Buffer.byteLength(char)
                  drop += char.length
                  if (length <= limit) break
                }
                terminal.bytes = length
              }
            } else terminal.bytes += bytes
            terminal.output = terminal.output.slice(drop) + append
            this.publishTerminal(terminalId, { append, drop, truncated: terminal.truncated })
          }
          proc.stdout?.setEncoding('utf8').on('data', receive)
          proc.stderr?.setEncoding('utf8').on('data', receive)
          this.terminals.set(terminalId, terminal)
          void terminal.exited.then((status) => {
            terminal.exitStatus = status
            if (
              !this.stoppedCommandTaskIds.has(terminalId) &&
              ((status.exitCode !== undefined && status.exitCode !== 0) || Boolean(status.signal))
            ) {
              this.failedCommandTaskIds.add(terminalId)
            }
            this.publishTerminal(terminalId)
            if (terminal.detached) this.publishBackgroundTasks()
          })
          if (needsPrompt) this.result(id, { terminalId })
          return { terminalId }
        },
        output: async (params) => {
          this.requireSession(params.sessionId)
          const terminal = this.terminal(params.terminalId)
          return {
            output: terminal.output,
            truncated: terminal.truncated,
            ...(terminal.exitStatus ? { exitStatus: terminal.exitStatus } : {})
          }
        },
        waitForExit: async (params, { signal }) => {
          this.requireSession(params.sessionId)
          const terminal = this.terminal(params.terminalId)
          if (!terminal.exitStatus) {
            await once(terminal.child, 'close', { signal }).catch(() => {
              if (signal.aborted) throw acpHostError.cancelled()
            })
          }
          return terminal.exited
        },
        kill: async (params) => {
          this.requireSession(params.sessionId)
          this.stoppedCommandTaskIds.add(params.terminalId)
          await stopLocalAgentProcess(this.terminal(params.terminalId).child)
          return {}
        },
        release: async (params) => {
          this.requireSession(params.sessionId)
          const terminal = this.terminal(params.terminalId)
          await stopLocalAgentProcess(terminal.child)
          this.terminals.delete(params.terminalId)
          if (terminal.detached) this.publishBackgroundTasks()
          return {}
        }
      }
    }
  }

  private async elicitUrl(
    elicitationId: string,
    url: string,
    message: string,
    requestSignal: AbortSignal
  ): Promise<{ action: 'accept' | 'decline' | 'cancel' }> {
    const completion = new AbortController()
    this.pendingUrlElicitations.get(elicitationId)?.abort()
    this.pendingUrlElicitations.set(elicitationId, completion)
    const id = randomUUID()
    const input = {
      url,
      message,
      elicitationId
    }
    const canonicalOpenUrl: CanonicalToolCall = {
      kind: 'generic',
      name: 'Open URL',
      title: 'Open URL',
      category: 'web',
      args: input
    }
    const turn = this.turnAbort.signal
    const signal = AbortSignal.any([turn, requestSignal, completion.signal])
    try {
      const answer = await this.approve(id, 'Open URL', input, signal, {
        canonicalTool: canonicalOpenUrl,
        approval: {
          options: [
            { optionId: 'accept', decision: 'accept' as const, label: 'allow', name: 'Allow' },
            { optionId: 'decline', decision: 'decline' as const, label: 'deny', name: 'Decline' }
          ]
        }
      })
      const requested = answer.updatedInput?.localPermissionOption
      const action =
        signal.aborted || this.abort.signal.aborted
          ? 'cancel'
          : answer.approved && requested !== 'decline'
            ? 'accept'
            : 'decline'
      if (action === 'accept') {
        try {
          await shell.openExternal(url)
        } catch (error) {
          if (this.active && !turn.aborted) this.result(id, String(error), true)
          throw error
        }
      }
      if (this.active && !turn.aborted) this.result(id, { ...input, elicitationOutcome: { action } })
      return { action }
    } finally {
      if (this.pendingUrlElicitations.get(elicitationId) === completion)
        this.pendingUrlElicitations.delete(elicitationId)
    }
  }

  private normalizeInjectedMcpToolName(rawName: string): string {
    for (const [wireName, baseName] of this.injectedMcpServerAliases) {
      if (wireName === baseName) continue
      if (rawName.startsWith(`mcp__${wireName}__`)) {
        return `mcp__${baseName}__${rawName.slice(`mcp__${wireName}__`.length)}`
      }
      if (rawName.startsWith(`mcp_${wireName}.`)) {
        return `mcp__${baseName}__${rawName.slice(`mcp_${wireName}.`.length)}`
      }
      for (const sep of ['__', '/', ':', '.', '-', '_']) {
        if (rawName.startsWith(`${wireName}${sep}`) && rawName.length > `${wireName}${sep}`.length) {
          return `mcp__${baseName}__${rawName.slice(`${wireName}${sep}`.length)}`
        }
      }
    }
    return rawName
  }

  private buildInjectedMcpServers(supportsHttp: boolean, uniqueName: boolean): AcpMcpServer[] {
    this.injectedMcpServerAliases.clear()
    const entries: Array<{ baseName: string; url: string; token: string }> = []
    if (this.browserLease) {
      entries.push({
        baseName: LOCAL_AGENT_AUTOMATION_SERVER_NAME,
        url: this.browserLease.url,
        token: this.browserLease.token
      })
    }
    if (this.redactionLease) {
      entries.push({ baseName: 'cherry_redaction', url: this.redactionLease.url, token: this.redactionLease.token })
    }
    for (const lease of this.capabilityLeases?.leases ?? []) {
      entries.push({ baseName: lease.name, url: lease.url, token: lease.token })
    }
    // AGY aliases duplicate names and Vibe can lose access to the first server.
    return entries.map(({ baseName, url, token }) => {
      const name = uniqueName ? `${baseName}_${randomUUID().replaceAll('-', '')}` : baseName
      this.injectedMcpServerAliases.set(name, baseName)
      if (supportsHttp) {
        return {
          type: 'http',
          name,
          url,
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
        }
      }
      return {
        name,
        ...buildStdioHttpMcpShimConfig(url, token)
      }
    })
  }
  async selectModel(modelId: string) {
    if (this.headless || !this.session || this.closed || this.active || this.configChange)
      throw new Error('ACP session is unavailable or busy')
    if (
      this.authorizedGatewayModel &&
      modelId !== this.authorizedGatewayModel &&
      dshModelAddress(modelId, DEEPSEEK_HARNESS_GATEWAY_ROUTE)
    ) {
      throw new Error(t('code_cli.model.unsupported'))
    }
    this.configChange = this.session.acp.selectModel(modelId).then(requireAcpControl)
    try {
      await this.configChange
      if (this.target.sessionModelOverride) {
        this.target = { ...this.target, model: { kind: 'native', modelId } }
      }
      return this.localSessionInfo
    } finally {
      this.configChange = undefined
    }
  }
  async setConfigOption(configId: string, value: string | boolean) {
    return this.setSelection('config', configId, value)
  }
  async setMode(configId: string, value: string) {
    if (configId === ACP_HOST_PERMISSION_MODE_ID) {
      if (this.headless || !this.session || this.closed || this.active || this.configChange)
        throw new Error('ACP session is unavailable or busy')
      if (!isAcpHostPermissionMode(value)) throw new Error('This session option is no longer available')
      if (
        !this.localSessionInfo.hostPermission ||
        (value === 'bypassPermissions' && this.localSessionInfo.launchPermission)
      )
        return this.localSessionInfo
      this.hostPermissionOverride = value
      this.localSessionInfo.hostPermission = getAcpHostPermissionModeSelection(this.localSessionInfo.mode, value)
      if (this.localSessionInfo.launchPermission)
        this.localSessionInfo.launchPermission = getAcpLaunchPermission(
          this.localSessionInfo.hostPermission,
          this.launchBypass
        )
      this.publishSessionInfo()
      return this.localSessionInfo
    }
    if (this.localSessionInfo.mode?.application === 'reconnect')
      throw new Error('This session option applies when the agent starts')
    return this.setSelection('mode', configId, value)
  }
  async applyPermissionMode(mode: AgentPermissionMode): Promise<AgentRuntimeReconcileResult> {
    const info = this.localSessionInfo
    const selection = getLocalSessionPermission(info)
    const choice = getLocalPermissionChoice(selection, mode)
    if (!selection || !choice) throw new Error(`This local agent session does not support permission mode ${mode}`)
    if (selection.currentValue === choice.value) return 'current'
    if (
      selection.currentValue === ACP_LAUNCH_BYPASS_VALUE ||
      choice.value === ACP_LAUNCH_BYPASS_VALUE ||
      selection.application === 'reconnect' ||
      info.mode?.application === 'reconnect'
    ) {
      return 'rebuild'
    }

    const control = info.hostPermission ?? info.mode
    if (!control) throw new Error('The local agent permission control is unavailable')
    if (control.id === ACP_HOST_PERMISSION_MODE_ID) {
      const nativePlan = getAcpNativePlanModes(info.mode)
      if (nativePlan && (mode === 'plan' || info.mode?.currentValue === nativePlan.plan)) {
        await this.setMode(nativePlan.configId, mode === 'plan' ? nativePlan.plan : nativePlan.work)
      }
      if (mode !== 'plan' && isAcpHostPermissionMode(choice.value)) await this.setMode(control.id, choice.value)
    } else {
      await this.setMode(control.id, choice.value)
    }
    if (getLocalSessionPermission(this.localSessionInfo)?.currentValue !== choice.value)
      throw new Error('The local agent did not confirm the configured permission mode')
    return 'patched'
  }
  async setThoughtLevel(configId: string, value: string) {
    return this.setSelection('thoughtLevel', configId, value)
  }
  private async setSelection(category: 'mode' | 'thoughtLevel' | 'config', configId: string, value: string | boolean) {
    if (this.headless) throw new Error('Scheduled tasks use the agent configuration')
    if (!this.session || this.closed || this.active || this.configChange)
      throw new Error('ACP session is unavailable or busy')
    const selection =
      category === 'config'
        ? this.localSessionInfo.configOptions?.find((option) => option.id === configId)
        : this.localSessionInfo[category]
    if (
      !selection ||
      selection.id !== configId ||
      ('type' in selection && selection.type === 'boolean'
        ? typeof value !== 'boolean'
        : typeof value !== 'string' ||
          !selection.options
            .flatMap((option) => ('group' in option ? option.options : [option]))
            .some((option) => option.value === value))
    )
      throw new Error('This session option is no longer available')
    const nativeValue = category === 'mode' && configId === this.booleanApprovalId ? value === 'true' : value
    const legacyEffort = category === 'thoughtLevel' ? this.session.acp.legacyEffort : undefined
    if (legacyEffort && typeof value === 'string' && legacyEffort.read()?.id === configId) {
      this.configChange = legacyEffort.set(value).then(() => {
        if (this.localSessionInfo.thoughtLevel !== selection) return
        this.localSessionInfo.thoughtLevel = legacyEffort.read()
        this.publishSessionInfo()
      })
    } else if (
      category === 'mode' &&
      this.linkedNativePlan &&
      (value === ACP_NATIVE_PLAN_VALUE || this.linkedNativePlan.active)
    ) {
      const { configId: workflowId, plan, work } = this.linkedNativePlan
      const native = this.session.acp
      const setWorkflow = (mode: string) =>
        workflowId === 'legacy-mode' ? native.setMode(mode) : native.setConfigOption(workflowId, mode)
      this.configChange = (async () => {
        if (value === ACP_NATIVE_PLAN_VALUE) {
          requireAcpControl(await setWorkflow(plan))
          if (!this.linkedNativePlan?.active) throw new Error('ACP rejected the switch to Plan')
          return
        }
        requireAcpControl(await setWorkflow(work))
        if (this.linkedNativePlan?.active !== false) throw new Error('ACP rejected the switch out of Plan')
        requireAcpControl(await native.setConfigOption(configId, nativeValue))
      })()
    } else if (category === this.legacyMode && typeof value === 'string') {
      this.configChange = this.session.acp.setMode(value).then(requireAcpControl)
    } else {
      this.configChange = this.session.acp.setConfigOption(configId, nativeValue).then(requireAcpControl)
    }
    try {
      await this.configChange
      return this.localSessionInfo
    } finally {
      this.configChange = undefined
    }
  }

  private readConfigOptions({
    configOptions: options,
    modes
  }: Pick<AcpSessionConfiguration, 'configOptions' | 'modes'>) {
    const { approvalConfigId, workflowConfigId } = this.permissionModes ?? {}
    const mode = options?.find(
      (option) =>
        option.type === 'select' &&
        (workflowConfigId
          ? option.id === workflowConfigId
          : option.category === 'mode' && option.id !== approvalConfigId)
    )
    const thought = acpEffortOption(options)
    const configOptions: LocalAgentConfigOption[] | undefined =
      options
        ?.filter(
          (option) =>
            option.id !== ACP_HOST_PERMISSION_MODE_ID &&
            !this.permissionModes?.persistentConfigIds?.includes(option.id) &&
            (option.type === 'select' || option.type === 'boolean')
        )
        .map((option) => {
          const { id, name, description, category } = option
          const isGeneralCategory = category === 'speed' || category === 'model_config'
          const control = isGeneralCategory ? undefined : acpPermissionControl(option, this.permissionModes)
          const role = isGeneralCategory
            ? undefined
            : option === mode
              ? ('mode' as const)
              : option === thought
                ? ('reasoning' as const)
                : control === 'allow_all' || control === 'sandbox'
                  ? ('security' as const)
                  : undefined
          const base = {
            id,
            name,
            description,
            category,
            ...(role ? { role } : {}),
            ...(control ? { application: 'session' as const } : {})
          }
          if (option.type === 'boolean') {
            return {
              ...base,
              type: 'boolean' as const,
              currentValue: option.currentValue,
              ...(control === 'allow_all' ? { confirmationValue: true } : {}),
              ...(control === 'sandbox' ? { confirmationValue: false } : {})
            }
          }
          const describe = (choice: { value: string; name: string; description?: string | null }) =>
            acpPermissionChoice(choice, control, this.permissionModes)
          return {
            ...base,
            type: 'select' as const,
            currentValue: option.currentValue,
            options: control
              ? option.options.map((choice) =>
                  'group' in choice ? { ...choice, options: choice.options.map(describe) } : describe(choice)
                )
              : option.options
          }
        }) ?? undefined

    this.legacyMode = undefined
    const modeOption = configOptions?.find((option) => option.role === 'mode')
    let permission: LocalAgentSelection | undefined =
      modeOption?.type === 'select' ? describeAcpSelection(modeOption) : undefined
    const legacySelection = modes
      ? {
          id: 'legacy-mode',
          application: 'session' as const,
          currentValue: modes.currentModeId,
          options: modes.availableModes.map(({ id, name, description }) =>
            acpPermissionChoice(
              { value: id, name, description: description ?? undefined },
              'mode',
              this.permissionModes
            )
          )
        }
      : undefined
    const approvalOption = configOptions?.find((option) => option.id === approvalConfigId)
    this.booleanApprovalId = approvalOption?.type === 'boolean' ? approvalOption.id : undefined
    const approval: LocalAgentSelection | undefined =
      approvalOption?.type === 'boolean'
        ? {
            id: approvalOption.id,
            application: 'session',
            currentValue: String(approvalOption.currentValue),
            options: [
              { value: 'false', name: 'Ask Before Acting', permissionMode: 'default' },
              { value: 'true', name: 'Auto-approve tools', permissionMode: 'bypassPermissions' }
            ]
          }
        : approvalOption && describeAcpSelection(approvalOption)
    this.linkedNativePlan = undefined
    if (approval && hasPermissionModeChoices(approval)) {
      const workflow = permission ?? (this.permissionModes?.legacyPlan ? legacySelection : undefined)
      const plan = getAcpNativePlanModes(workflow)
      this.linkedNativePlan = plan && { ...plan, active: workflow?.currentValue === plan.plan }
      permission = this.linkedNativePlan
        ? {
            ...approval,
            currentValue: this.linkedNativePlan.active ? ACP_NATIVE_PLAN_VALUE : approval.currentValue,
            options: [...approval.options, { value: ACP_NATIVE_PLAN_VALUE, name: 'Plan', permissionMode: 'plan' }]
          }
        : approval
    }
    if (!this.launchMode && !hasPermissionModeChoices(permission)) {
      for (const option of configOptions ?? []) {
        if (option.type !== 'select' || !option.application || option === modeOption) continue
        const selection = describeAcpSelection(option)
        if (!hasPermissionModeChoices(selection)) continue
        permission = selection
        break
      }
    }
    const legacy = options == null || (this.permissionModes?.legacyPlan && !permission) ? legacySelection : undefined
    if (legacy) {
      if (this.preset?.legacyModes === 'effort') {
        this.legacyMode = 'thoughtLevel'
      } else if (!this.launchMode) {
        this.legacyMode = 'mode'
        permission = legacy
      }
    }
    this.localSessionInfo.mode =
      this.launchMode ??
      (permission && this.permissionModes?.nativePermissionNames
        ? { ...permission, nativePermissionNames: true }
        : permission)
    this.localSessionInfo.hostPermission =
      this.headless || (approval && hasPermissionModeChoices(approval))
        ? undefined
        : getAcpHostPermissionModeSelection(this.localSessionInfo.mode, this.hostPermissionOverride)
    this.localSessionInfo.launchPermission =
      !this.headless && (this.localSessionInfo.resume || this.launchBypass) && getAcpLaunchBypassArgs(this.config)
        ? getAcpLaunchPermission(this.localSessionInfo.hostPermission ?? this.localSessionInfo.mode, this.launchBypass)
        : undefined
    const thoughtOption = configOptions?.find((option) => option.role === 'reasoning')
    const model = this.session?.acp.model
    this.localSessionInfo.activeModel = model?.activeModel
    if (
      this.contextUsageModel !== undefined &&
      model?.activeModel?.id !== undefined &&
      model.activeModel.id !== this.contextUsageModel
    ) {
      this.contextUsageModel = undefined
      this.lastPublishedUsage = undefined
      this.hasContextUsageReading = false
      this.events.push({
        type: 'context-usage',
        result: {
          status: 'unknown',
          error: {
            operation: 'contextUsage',
            code: 'missing-native-context-or-model',
            message: 'Model changed; waiting for fresh context usage'
          }
        }
      })
    }
    this.localSessionInfo.models = enrichLocalAgentModels(model?.models ?? [], this.config.presetId)
    this.localSessionInfo.modelSelection = model?.status
    const effort =
      thoughtOption?.type === 'select'
        ? describeAcpSelection(thoughtOption)
        : this.legacyMode === 'thoughtLevel'
          ? legacy
          : undefined
    this.localSessionInfo.thoughtLevel = this.headless
      ? undefined
      : effort
        ? { ...effort, modelId: this.localSessionInfo.activeModel?.id }
        : this.session?.acp.legacyEffort?.read()
    this.localSessionInfo.configOptions = configOptions?.flatMap((option) => {
      if (option.id === effort?.id) return []
      const isPrimaryMode = option.id === this.localSessionInfo.mode?.id
      if (!isPrimaryMode) return [option]
      if (option.role !== 'mode' || option.type !== 'select') return []
      if (!hasPermissionModeChoices(this.localSessionInfo.mode)) return [option]
      const choices = option.options.flatMap((choice) => ('group' in choice ? choice.options : [choice]))
      const workflows = choices.filter(({ workflowOnly }) => workflowOnly)
      return workflows.length
        ? [
            {
              ...option,
              options: choices.filter((choice) => choice.workflowOnly || choice.permissionMode === 'default')
            }
          ]
        : []
    })
    this.publishSessionInfo()
  }
  private publishSessionResumeToken() {
    const id = this.session?.thread.id
    if (!id || this.resumeTokenPublished) return
    this.resumeTokenPublished = true
    this.publishResumeToken(id)
  }
  private publishSessionInfo() {
    if (!this.localSessionInfo.protocolInfo?.verified.includes('session')) return
    if (!this.headless) recordAcpCapabilities(this.config, this.localSessionInfo)
    // oxlint-disable-next-line no-restricted-globals -- The queued event owns its session snapshot.
    this.events.push({ type: 'local-session-info', info: structuredClone(this.localSessionInfo) })
  }
  private isOwnedSession(sessionId: string): boolean {
    return sessionId === this.session?.thread.id || this.subagents.has(sessionId)
  }
  private effectiveSessionCwd(sessionId: string, rootCwd: string): string {
    let current = sessionId
    const seen = new Set<string>()
    while (current && current !== this.session?.thread.id && !seen.has(current)) {
      seen.add(current)
      const entry = this.subagents.get(current)
      if (!entry) break
      if (entry.cwd) return entry.cwd
      current = entry.parentSessionId
    }
    return rootCwd
  }
  private requireSession(sessionId: string) {
    if (!this.isOwnedSession(sessionId) || this.closed || this.abort.signal.aborted)
      throw acpHostError.invalidRequest('Inactive ACP session')
  }
  private resetPlans() {
    this.legacyPlanKey = undefined
    this.plans.clear()
  }
  private upsertPlan(planKey: string, data: LocalAgentPlan) {
    const existing = this.plans.get(planKey)
    const id = existing?.id ?? randomUUID()
    const part = this.putData({ type: 'data-agent-plan', id, data }, existing?.part)
    if (!existing) this.plans.set(planKey, { part, id })
  }
  private clearSubagentState() {
    this.subagents.clear()
    this.subagentToolLinks.clear()
    this.subagentFlows.clear()
    this.pendingSubagentUpdates.clear()
    this.sessionMessages.clear()
    this.sessionMessageAliases.clear()
    this.sessionMessageParts.clear()
    this.pendingSessionMessages.clear()
    this.harnessBackgroundTasks = []
    this.lateTools.clear()
    this.publishedCommandTasks.clear()
    this.failedCommandTaskIds.clear()
    this.stoppedCommandTaskIds.clear()
    this.publishBackgroundTasks()
  }
  private publishBackgroundTasks() {
    const tasks: AgentSessionBackgroundTask[] = []
    const nextCommandTasks = new Map<string, { task: AgentSessionBackgroundTask; outputFile?: string }>()
    const seenIds = new Set<string>()
    const seenToolCallIds = new Set<string>()
    for (const subagent of this.subagents.values()) {
      if (subagent.state?.state !== 'running' && subagent.state?.state !== 'requires_action') continue
      const toolCallId = this.subagentToolLinks.get(subagent.sessionId)
      seenIds.add(subagent.sessionId)
      if (toolCallId) seenToolCallIds.add(toolCallId)
      tasks.push({
        id: subagent.sessionId,
        type: 'subagent',
        ...(subagent.state.state === 'requires_action' && { requiresAction: true }),
        description: subagent.title ?? subagent.description ?? subagent.sessionId,
        ...(toolCallId && { toolCallId })
      })
    }
    for (const task of this.harnessBackgroundTasks) {
      if (seenIds.has(task.id) || (task.toolCallId && seenToolCallIds.has(task.toolCallId))) continue
      seenIds.add(task.id)
      if (task.toolCallId) seenToolCallIds.add(task.toolCallId)
      const entry: AgentSessionBackgroundTask = {
        id: task.id,
        type: task.type,
        description: task.description,
        ...(task.toolCallId && { toolCallId: task.toolCallId })
      }
      tasks.push(entry)
      if (task.type !== 'subagent') {
        nextCommandTasks.set(task.id, { task: entry, ...(task.outputFile && { outputFile: task.outputFile }) })
      }
    }
    for (const [id, late] of this.lateTools) {
      if (!isDetachedAcpBackgroundTool(late.tool) || seenIds.has(id) || seenToolCallIds.has(id)) continue
      seenIds.add(id)
      seenToolCallIds.add(id)
      const task: AgentSessionBackgroundTask = {
        id,
        type: 'local_bash',
        description: late.tool.title?.trim() || late.tool.name?.trim() || id,
        toolCallId: id
      }
      tasks.push(task)
      nextCommandTasks.set(id, { task })
    }
    for (const [terminalId, terminal] of this.terminals) {
      if (!terminal.detached || terminal.exitStatus) continue
      const toolCallId = [...terminal.tools][0] ?? terminal.lastToolCallId
      if (seenIds.has(terminalId) || (toolCallId && seenToolCallIds.has(toolCallId))) continue
      seenIds.add(terminalId)
      if (toolCallId) seenToolCallIds.add(toolCallId)
      const task: AgentSessionBackgroundTask = {
        id: terminalId,
        type: 'local_bash',
        description: terminal.command.trim() || terminalId,
        ...(toolCallId && { toolCallId })
      }
      tasks.push(task)
      nextCommandTasks.set(terminalId, { task })
    }
    if (!isDeepStrictEqual(tasks, this.publishedBackgroundTasks)) {
      this.publishedBackgroundTasks = tasks
      this.events.push({ type: 'background-tasks', tasks })
    }
    for (const [id, next] of nextCommandTasks) {
      const prev = this.publishedCommandTasks.get(id)
      if (!prev) {
        this.events.push({
          type: 'background-task-event',
          data: {
            event: 'started',
            taskId: id,
            ...(next.task.toolCallId && { toolUseId: next.task.toolCallId }),
            taskType: next.task.type,
            title: next.task.description,
            activeText: next.task.description,
            ...(next.outputFile && { outputFile: next.outputFile }),
            status: 'in_progress',
            isBackgrounded: true,
            canStop: this.canStopCommandTask(id)
          }
        })
      } else if (!isDeepStrictEqual(prev, next)) {
        this.events.push({
          type: 'background-task-event',
          data: {
            event: 'updated',
            taskId: id,
            ...(next.task.toolCallId && { toolUseId: next.task.toolCallId }),
            taskType: next.task.type,
            title: next.task.description,
            activeText: next.task.description,
            ...(next.outputFile && { outputFile: next.outputFile }),
            status: 'in_progress',
            isBackgrounded: true,
            canStop: this.canStopCommandTask(id)
          }
        })
      }
    }
    for (const [id, prev] of this.publishedCommandTasks) {
      if (nextCommandTasks.has(id)) continue
      const stopped =
        this.stoppedCommandTaskIds.has(id) ||
        Boolean(prev.task.toolCallId && this.stoppedCommandTaskIds.has(prev.task.toolCallId))
      const failed =
        this.failedCommandTaskIds.has(id) ||
        Boolean(prev.task.toolCallId && this.failedCommandTaskIds.has(prev.task.toolCallId))
      this.stoppedCommandTaskIds.delete(id)
      this.failedCommandTaskIds.delete(id)
      if (prev.task.toolCallId) {
        this.stoppedCommandTaskIds.delete(prev.task.toolCallId)
        this.failedCommandTaskIds.delete(prev.task.toolCallId)
      }
      this.events.push({
        type: 'background-task-event',
        data: {
          event: 'notification',
          taskId: id,
          ...(prev.task.toolCallId && { toolUseId: prev.task.toolCallId }),
          taskType: prev.task.type,
          title: prev.task.description,
          ...(prev.outputFile && { outputFile: prev.outputFile }),
          status: stopped ? 'stopped' : failed ? 'error' : 'completed',
          isBackgrounded: true,
          canStop: false
        }
      })
    }
    this.publishedCommandTasks.clear()
    for (const [id, entry] of nextCommandTasks) this.publishedCommandTasks.set(id, entry)
    const active = tasks.length > 0
    if (active !== this.publishedBackgroundWorkActive) {
      this.publishedBackgroundWorkActive = active
      this.events.push({ type: 'background-work-state', active, awaitingReply: false })
    }
  }
  private canStopCommandTask(id: string): boolean {
    const terminal = this.terminals.get(id)
    return Boolean(terminal?.detached && !terminal.exitStatus)
  }

  private publishSubagentEvent(sessionId: string, eventKind?: AgentTaskEventPartData['event']) {
    const entry = this.subagents.get(sessionId)
    if (!entry) return
    const status = acpSubagentStatus(entry.state)
    if (!status) return
    const event =
      eventKind ?? (!entry.publishedStarted ? 'started' : status === 'in_progress' ? 'updated' : 'notification')
    entry.publishedStarted = true
    const toolUseId = this.subagentToolLinks.get(sessionId)
    this.events.push({
      type: 'background-task-event',
      data: {
        event,
        taskId: sessionId,
        taskType: 'subagent',
        ...(toolUseId && { toolUseId }),
        ...(entry.title && { title: entry.title }),
        ...(entry.description && { description: entry.description }),
        ...(entry.activeText && { activeText: entry.activeText }),
        ...(entry.summary && { summary: entry.summary }),
        ...(entry.prompt && { prompt: entry.prompt }),
        ...(entry.lastToolName && { lastToolName: entry.lastToolName }),
        ...(entry.usage && { usage: entry.usage }),
        status,
        isBackgrounded: true,
        canStop: entry.capabilities?.cancel != null
      }
    })
  }
  private getOrOpenSubagentFlow(childSessionId: string, parentToolCallId: string): SubagentFlow | undefined {
    const existing = this.subagentFlows.get(childSessionId)
    if (existing) {
      if (existing.parentToolCallId === parentToolCallId) return existing
      this.closeSubagentFlowContent(existing)
    }
    if (!this.contextId) return undefined
    const source = this.openSource({ toolCallId: parentToolCallId, detached: true })
    const flow: SubagentFlow = { source, parentToolCallId, tools: new Map() }
    this.subagentFlows.set(childSessionId, flow)
    return flow
  }
  private closeSubagentFlowContent(flow: SubagentFlow) {
    if (!flow.contentPart) return
    this.editPart({ type: 'finish', part: flow.contentPart.part }, flow.source)
    flow.contentPart = undefined
  }
  private closeAllSubagentFlowContents() {
    for (const flow of this.subagentFlows.values()) this.closeSubagentFlowContent(flow)
  }
  private flushLinkedSubagents(childSessionIds: readonly string[]) {
    let linkedTask = false
    for (const childSessionId of childSessionIds) {
      if (this.subagents.has(childSessionId)) {
        linkedTask = true
        this.publishSubagentEvent(childSessionId, 'updated')
      }
      const pendingUpdates = this.pendingSubagentUpdates.get(childSessionId)
      if (pendingUpdates) {
        this.pendingSubagentUpdates.delete(childSessionId)
        for (const item of pendingUpdates) this.applySubagentUpdate(childSessionId, item, true)
      }
      const pendingMsgs = this.pendingSessionMessages.get(childSessionId)
      if (pendingMsgs) {
        this.pendingSessionMessages.delete(childSessionId)
        for (const canonicalKey of pendingMsgs) {
          const entry = this.sessionMessages.get(canonicalKey)
          if (entry) this.publishSessionMessage(entry, entry.sourceSessionId)
        }
      }
    }
    if (linkedTask) this.publishBackgroundTasks()
  }
  private applySubagentUpdate(childSessionId: string, update: AcpSessionUpdate, buffered = false) {
    const rootSessionId = this.session?.thread.id
    if (update.sessionUpdate === 'usage_update') {
      if (update.used >= 0) {
        const subagent = this.subagents.get(childSessionId) ?? {
          sessionId: childSessionId,
          parentSessionId: rootSessionId ?? ''
        }
        subagent.usage = { totalTokens: update.used }
        this.subagents.set(childSessionId, subagent)
        this.publishSubagentEvent(childSessionId, 'progress')
      }
      return
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const subagent = this.subagents.get(childSessionId)
      const toolLabel = update.title?.trim() || update.name?.trim()
      if (subagent && toolLabel) {
        subagent.lastToolName = toolLabel
        subagent.activeText = toolLabel
        this.publishSubagentEvent(childSessionId, 'progress')
      }
    }
    const parentToolCallId = this.subagentToolLinks.get(childSessionId)
    if (!parentToolCallId) {
      if (!buffered) {
        const queue = this.pendingSubagentUpdates.get(childSessionId) ?? []
        if (queue.length < MAX_PENDING_SUBAGENT_UPDATES) {
          queue.push(update)
          this.pendingSubagentUpdates.set(childSessionId, queue)
        }
      }
      return
    }
    const flow = this.getOrOpenSubagentFlow(childSessionId, parentToolCallId)
    if (!flow) return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const kind = update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : 'text'
        const messageId = update.messageId ?? undefined
        if (update.content.type === 'text') {
          if (flow.contentPart && (flow.contentPart.type !== kind || flow.contentPart.messageId !== messageId)) {
            this.closeSubagentFlowContent(flow)
          }
          if (!flow.contentPart) {
            const part = flow.source.nextPart++
            flow.contentPart = { type: kind, part, messageId }
            this.editPart(
              {
                type: 'open',
                kind,
                part,
                providerMetadata: {
                  cherry: { parentToolCallId },
                  ...(messageId !== undefined && { acp: { messageId } })
                }
              },
              flow.source
            )
          }
          if (update.content.text) {
            this.editPart({ type: 'append', part: flow.contentPart.part, text: update.content.text }, flow.source)
          }
        } else {
          this.closeSubagentFlowContent(flow)
          const providerMetadata: SharedV3ProviderMetadata = {
            cherry: { parentToolCallId },
            ...(messageId !== undefined && { acp: { messageId } })
          }
          const projected = projectContentBlockToStandardPart(update.content, {
            reasoning: kind === 'reasoning',
            providerMetadata
          })
          if (projected) this.emitStandardContentPart(projected, flow.source)
        }
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        this.closeSubagentFlowContent(flow)
        const scopedId = `${childSessionId}:${update.toolCallId}`
        const slot = flow.tools.get(update.toolCallId)
        const { title, name, kind, status, content, locations, rawInput, rawOutput, _meta } = update
        const patch: Record<string, unknown> = {
          ...(title != null && { title }),
          ...(name != null && { name }),
          ...(kind != null && { kind }),
          ...(status != null && { status }),
          ...(content != null && { content }),
          ...(locations != null && { locations }),
          ...(rawInput != null && { rawInput }),
          ...(rawOutput != null && { rawOutput }),
          ...(_meta != null && { _meta })
        }
        const newlyLinked: string[] = []
        const merged = mergeAcpTool(slot?.tool, patch)
        const tool = this.applyToolContentTerminals(scopedId, slot?.tool, merged, merged.content, newlyLinked)
        const part = slot?.part ?? flow.source.nextPart++
        flow.tools.set(update.toolCallId, { part, tool })
        const built = this.buildToolPart(scopedId, tool)
        this.editPart(
          {
            type: 'put',
            part,
            value: {
              ...built,
              callProviderMetadata: {
                ...built.callProviderMetadata,
                cherry: { ...built.callProviderMetadata?.cherry, parentToolCallId }
              }
            }
          },
          flow.source
        )
        if (newlyLinked.length) this.flushLinkedSubagents(newlyLinked)
        return
      }
      default:
        return
    }
  }
  private emitStandardContentPart(projected: StandardContentPart, source = this.source, existingPart?: number): number {
    const part = existingPart ?? source.nextPart++
    if (projected.type === 'file') {
      this.putData(projected, part, source)
      return part
    }
    if (existingPart !== undefined) {
      this.editPart(
        {
          type: 'correct',
          kind: projected.type,
          part,
          text: projected.text,
          state: 'done',
          ...(projected.providerMetadata && { providerMetadata: projected.providerMetadata })
        },
        source
      )
      return part
    }
    this.editPart(
      {
        type: 'open',
        kind: projected.type,
        part,
        ...(projected.providerMetadata && { providerMetadata: projected.providerMetadata })
      },
      source
    )
    if (projected.text) this.editPart({ type: 'append', part, text: projected.text }, source)
    this.editPart({ type: 'finish', part }, source)
    return part
  }

  private publishSessionMessage(entry: SessionMessageEntry, sourceSessionId: string, flushUnlinkedRoot = false) {
    const rootSessionId = this.session?.thread.id
    const participants = [entry.recipientSessionId, entry.senderSessionId, sourceSessionId].filter((id): id is string =>
      Boolean(id && id !== rootSessionId)
    )
    const linkedChildId = participants.find((id) => this.subagentToolLinks.has(id))
    const parentToolCallId = linkedChildId ? this.subagentToolLinks.get(linkedChildId) : undefined
    const existingSlot = this.sessionMessageParts.get(entry.key)
    if (!entry.content.length && !existingSlot) return

    const senderTitle = entry.senderSessionId ? this.subagents.get(entry.senderSessionId)?.title : undefined
    const recipientTitle = entry.recipientSessionId ? this.subagents.get(entry.recipientSessionId)?.title : undefined
    const direction: CherrySubagentMessageMeta['direction'] =
      rootSessionId && entry.recipientSessionId === rootSessionId && entry.senderSessionId !== rootSessionId
        ? 'incoming'
        : rootSessionId && entry.senderSessionId === rootSessionId && entry.recipientSessionId !== rootSessionId
          ? 'outgoing'
          : entry.senderSessionId && entry.recipientSessionId
            ? 'peer'
            : undefined
    const effectiveParentToolCallId = parentToolCallId ?? existingSlot?.parentToolCallId
    const subagentMessage: CherrySubagentMessageMeta = {
      messageId: entry.messageId,
      ...(direction && { direction }),
      ...(entry.senderSessionId && { senderSessionId: entry.senderSessionId }),
      ...(senderTitle && { senderTitle }),
      ...(entry.recipientSessionId && { recipientSessionId: entry.recipientSessionId }),
      ...(recipientTitle && { recipientTitle })
    }
    const providerMetadata: SharedV3ProviderMetadata = {
      cherry: {
        ...(effectiveParentToolCallId && { parentToolCallId: effectiveParentToolCallId }),
        subagentMessage
      } as unknown as Record<string, never>
    }
    const projected = projectContentBlocksToStandardParts(entry.content, { providerMetadata })
    if (!projected.length && !existingSlot) return

    const retireSlot = (targetSource: LocalSource, slot: { part: number; type: StandardContentPart['type'] }) => {
      if (slot.type === 'text' || slot.type === 'reasoning') {
        this.editPart(
          {
            type: 'correct',
            kind: slot.type,
            part: slot.part,
            text: '',
            state: 'done',
            providerMetadata: { cherry: { hidden: true } }
          },
          targetSource
        )
      } else {
        this.putData(
          {
            type: 'file',
            mediaType: 'application/octet-stream',
            url: '',
            providerMetadata: { cherry: { hidden: true } }
          },
          slot.part,
          targetSource
        )
      }
    }

    const emitIntoSource = (
      targetSource: LocalSource,
      prevSlots?: Array<{ part: number; type: StandardContentPart['type'] }>
    ) => {
      const nextSlots = projected.map((partValue, index) => {
        const prev = prevSlots?.[index]
        if (prev && prev.type !== partValue.type) {
          retireSlot(targetSource, prev)
        }
        const part = this.emitStandardContentPart(
          partValue,
          targetSource,
          prev && prev.type === partValue.type ? prev.part : undefined
        )
        return { part, type: partValue.type }
      })
      if (prevSlots && prevSlots.length > projected.length) {
        for (let index = projected.length; index < prevSlots.length; index += 1) {
          retireSlot(targetSource, prevSlots[index])
        }
      }
      return nextSlots
    }

    if (parentToolCallId && (!existingSlot || existingSlot.parentToolCallId === parentToolCallId)) {
      const flow = linkedChildId ? this.getOrOpenSubagentFlow(linkedChildId, parentToolCallId) : undefined
      if (!flow) return
      this.closeSubagentFlowContent(flow)
      const slots = emitIntoSource(flow.source, existingSlot?.slots)
      this.sessionMessageParts.set(entry.key, { slots, source: flow.source, parentToolCallId })
      return
    }

    if (existingSlot) {
      const slots = emitIntoSource(existingSlot.source, existingSlot.slots)
      this.sessionMessageParts.set(entry.key, { ...existingSlot, slots })
      return
    }

    const unlinkedChildId = participants[0]
    if (unlinkedChildId && !flushUnlinkedRoot) {
      const pending = this.pendingSessionMessages.get(unlinkedChildId) ?? new Set<string>()
      pending.add(entry.key)
      this.pendingSessionMessages.set(unlinkedChildId, pending)
      return
    }

    if (this.active && (!rootSessionId || sourceSessionId === rootSessionId)) {
      this.openCommandReply()
      this.endContent()
      const slots = emitIntoSource(this.source)
      this.sessionMessageParts.set(entry.key, { slots, source: this.source })
    }
  }
  private terminal(id: string): Terminal {
    const terminal = this.terminals.get(id)
    if (!terminal) throw new Error('Unknown session terminal')
    return terminal
  }
  private readonly liveEvents: AcpSessionEvents = {
    opened: (session, configuration) => {
      this.session = session
      this.clearSubagentState()
      this.readConfigOptions(configuration)
    },
    backgroundTasks: (tasks) => {
      this.harnessBackgroundTasks = [...tasks]
      this.publishBackgroundTasks()
    },
    nativeTurn: (event) => {
      if (event.state === 'started') {
        if (this.headless || this.active || this.closed || !this.attachLocalContext(event.sessionId)) return false
        this.publishSessionResumeToken()
        this.resetPlans()
        this.events.push({ type: 'autonomous-turn-state', state: 'started', origin: { kind: 'native-turn' } })
        this.begin(event.id)
      } else {
        if (event.usage)
          this.publishTurnUsage(event.usage, event.sessionId, this.localSessionInfo.activeModel?.id ?? null)
        this.finish(event.error ? new Error(event.error) : undefined, event.cancelled ? 'cancelled' : 'stop')
        this.events.push({ type: 'autonomous-turn-state', state: 'finished' })
      }
      return true
    },
    compaction: (event) => {
      if (event.type === 'compaction-complete' && event.compacted) {
        // A silent slash command gets a history owner once it has a confirmed marker to publish.
        this.openCommandReply()
        this.events.push({
          type: 'compaction-complete',
          anchor: { phase: 'agent-session', status: 'done', ...(event.summary && { summary: event.summary }) }
        })
      } else this.events.push(event)
    },
    notice: (notice) => this.events.push({ type: 'notice', notice }),
    title: (title) => {
      if (!isLocalAgentPlaceholderTitle(title, () => this.config.presetId))
        this.events.push({ type: 'session-title', title })
    },
    sessionInfo: (info) => {
      if (info.title === null || info.updatedAt !== undefined) {
        this.events.push({
          type: 'session-info',
          ...(info.title === null && { title: null }),
          ...(info.updatedAt !== undefined && { updatedAt: info.updatedAt })
        })
      }
    },
    options: (configOptions, modes) => this.readConfigOptions({ configOptions, modes }),
    commands: (commands) => this.publishCommands(commands),
    usage: ({ used, size, cost }) => {
      if (cost && this.session) {
        const nextCost = {
          nativeSessionId: this.session.thread.id,
          amount: cost.amount,
          currency: cost.currency
        }
        if (
          !this.lastPublishedCost ||
          this.lastPublishedCost.nativeSessionId !== nextCost.nativeSessionId ||
          this.lastPublishedCost.amount !== nextCost.amount ||
          this.lastPublishedCost.currency !== nextCost.currency
        ) {
          const snapshot = AgentSessionCostSnapshotSchema.safeParse({
            nativeSessionId: this.session.thread.id,
            reportedAt: Date.now(),
            cost: { amount: cost.amount, currency: cost.currency }
          })
          if (snapshot.success) {
            this.lastPublishedCost = nextCost
            this.events.push({ type: 'session-cost', snapshot: snapshot.data })
          }
        }
      }
      if (used < 0) return
      const model = this.localSessionInfo.activeModel?.id ?? ''
      const contextWindow =
        size > 0
          ? size
          : this.localSessionInfo.activeModel?.id === this.config.nativeModel
            ? this.gatewayContextWindow
            : undefined
      this.hasContextUsageReading = true
      this.contextUsageModel = model
      if (
        this.lastPublishedUsage &&
        this.lastPublishedUsage.model === model &&
        this.lastPublishedUsage.used === used &&
        this.lastPublishedUsage.contextWindow === contextWindow
      ) {
        return
      }
      this.lastPublishedUsage = { model, used, contextWindow }
      this.events.push({
        type: 'context-usage',
        result: {
          status: 'confirmed',
          value: {
            model,
            revision: String(++this.usageRevision),
            ...(contextWindow === undefined ? {} : { contextWindow }),
            basis: 'current-context',
            used: { tokens: used, precision: 'reported' }
          }
        }
      })
    },
    content: (kind, content, messageId) => {
      this.openCommandReply()
      if (messageId !== this.messageId) this.endContent()
      this.messageId = messageId
      if (content.type === 'text') {
        this.content(content.text, kind, messageId === undefined ? undefined : { acp: { messageId } })
      } else {
        this.endContent()
        const projected = projectContentBlockToStandardPart(content, {
          reasoning: kind === 'reasoning',
          ...(messageId !== undefined && { providerMetadata: { acp: { messageId } } })
        })
        if (projected) this.emitStandardContentPart(projected, this.source)
      }
    },
    plan: (entries) => {
      this.openCommandReply()
      this.endContent()
      this.upsertPlan((this.legacyPlanKey ??= randomUUID()), { entries })
    },
    planUpdate: (plan) => {
      this.openCommandReply()
      this.endContent()
      this.upsertPlan(
        plan.planId,
        plan.type === 'items'
          ? { entries: plan.entries }
          : { markdown: { content: plan.content, ...(plan.path != null && { path: plan.path }) } }
      )
    },
    planRemoved: (planId) => {
      const existing = this.plans.get(planId)
      if (!existing) return
      this.plans.delete(planId)
      this.putData({ type: 'data-agent-plan', id: existing.id, data: { removed: true } }, existing.part)
    },
    subagent: (update, parentSessionId) => {
      const existing = this.subagents.get(update.sessionId)
      const entry: SubagentEntry = existing ?? { sessionId: update.sessionId, parentSessionId }
      const previousCanStop = entry.capabilities?.cancel != null
      entry.parentSessionId = parentSessionId
      if (update.title !== undefined) entry.title = update.title ?? undefined
      if (update.description !== undefined) entry.description = update.description ?? undefined
      if (update.cwd !== undefined) entry.cwd = update.cwd ?? undefined
      if (update.capabilities !== undefined) entry.capabilities = update.capabilities ?? undefined
      if (update.state !== undefined) entry.state = update.state ?? undefined
      const nextCanStop = entry.capabilities?.cancel != null
      this.subagents.set(update.sessionId, entry)
      this.publishBackgroundTasks()
      if (update.state !== undefined) {
        if (update.state?.state === 'idle') {
          entry.activeText = undefined
          const flow = this.subagentFlows.get(update.sessionId)
          if (flow) this.closeSubagentFlowContent(flow)
        }
        const status = acpSubagentStatus(entry.state)
        if (status) {
          const eventKind = !entry.publishedStarted ? 'started' : status === 'in_progress' ? 'updated' : 'notification'
          this.publishSubagentEvent(update.sessionId, eventKind)
        }
      } else if (
        previousCanStop !== nextCanStop &&
        (entry.state?.state === 'running' || entry.state?.state === 'requires_action')
      ) {
        this.publishSubagentEvent(update.sessionId, 'updated')
      }
    },
    subagentUpdate: (sessionId, update) => {
      this.applySubagentUpdate(sessionId, update)
    },
    sessionMessage: (update, sessionId) => {
      const viewKey = `${sessionId}:${update.messageId}`
      let canonicalKey = this.sessionMessageAliases.get(viewKey)
      if (!canonicalKey && update.sessionUpdate === 'session_message') {
        const candidates = [
          update.senderSessionId && update.senderMessageId
            ? `${update.senderSessionId}:${update.senderMessageId}`
            : undefined,
          update.recipientSessionId && update.recipientMessageId
            ? `${update.recipientSessionId}:${update.recipientMessageId}`
            : undefined
        ].filter((candidate): candidate is string => Boolean(candidate))
        for (const candidate of candidates) {
          canonicalKey =
            this.sessionMessageAliases.get(candidate) ?? (this.sessionMessages.has(candidate) ? candidate : undefined)
          if (canonicalKey) break
        }
      }
      canonicalKey ??= viewKey
      this.sessionMessageAliases.set(viewKey, canonicalKey)

      let entry = this.sessionMessages.get(canonicalKey)
      if (!entry) {
        entry = {
          key: canonicalKey,
          messageId: update.messageId,
          primaryViewKey: viewKey,
          sourceSessionId: sessionId,
          content: []
        }
        this.sessionMessages.set(canonicalKey, entry)
      }

      if (update.sessionUpdate === 'session_message') {
        if (update.senderSessionId !== undefined) entry.senderSessionId = update.senderSessionId ?? undefined
        if (update.recipientSessionId !== undefined) entry.recipientSessionId = update.recipientSessionId ?? undefined
        if (update.senderMessageId !== undefined) entry.senderMessageId = update.senderMessageId ?? undefined
        if (update.recipientMessageId !== undefined) entry.recipientMessageId = update.recipientMessageId ?? undefined
        if (update._meta !== undefined) entry._meta = update._meta ?? undefined
        if (update.senderSessionId && update.senderMessageId) {
          this.sessionMessageAliases.set(`${update.senderSessionId}:${update.senderMessageId}`, canonicalKey)
        }
        if (update.recipientSessionId && update.recipientMessageId) {
          this.sessionMessageAliases.set(`${update.recipientSessionId}:${update.recipientMessageId}`, canonicalKey)
        }
        if (update.content !== undefined && (viewKey === entry.primaryViewKey || entry.content.length === 0)) {
          entry.content = update.content ? [...update.content] : []
        }
      } else if (viewKey === entry.primaryViewKey || entry.content.length === 0) {
        if (viewKey !== entry.primaryViewKey) entry.primaryViewKey = viewKey
        entry.content.push(update.content)
      } else {
        return
      }

      const rootSessionId = this.session?.thread.id
      const text = extractAcpContentText(entry.content)
      if (text) {
        if (
          entry.senderSessionId &&
          entry.senderSessionId !== rootSessionId &&
          this.subagents.has(entry.senderSessionId)
        ) {
          const sender = this.subagents.get(entry.senderSessionId)!
          if (!entry.recipientSessionId || entry.recipientSessionId === rootSessionId) {
            sender.summary = text
            this.publishSubagentEvent(entry.senderSessionId, 'updated')
          }
        }
        if (
          entry.recipientSessionId &&
          entry.recipientSessionId !== rootSessionId &&
          this.subagents.has(entry.recipientSessionId)
        ) {
          const recipient = this.subagents.get(entry.recipientSessionId)!
          if (!recipient.prompt) {
            recipient.prompt = text
            this.publishSubagentEvent(entry.recipientSessionId, 'updated')
          }
        }
      }

      this.publishSessionMessage(entry, entry.sourceSessionId)
    },
    tool: (id, patch) => {
      if (this.active) {
        this.openCommandReply()
        if (this.interactiveToolIds.has(id)) return
        this.endContent()
      }
      const previous = this.toolInputs.get(id) ?? this.lateTools.get(id)?.tool
      if (!this.active && !previous) return
      const newlyLinked: string[] = []
      const tool = this.applyToolContentTerminals(
        id,
        previous,
        mergeAcpTool(previous, patch),
        patch.content,
        newlyLinked
      )
      this.publishTool(id, tool)
      if (newlyLinked.length) this.flushLinkedSubagents(newlyLinked)
    }
  }

  private applyToolContentTerminals(
    id: string,
    previous: AcpToolCallState | undefined,
    tool: AcpToolCallState,
    content: AcpToolCallState['content'],
    newlyLinked?: string[]
  ): AcpToolCallState {
    const linkedSessionIds = previous?.linkedSessionIds ? [...previous.linkedSessionIds] : []
    if (!content) {
      return linkedSessionIds.length > 0 && !tool.linkedSessionIds?.length ? { ...tool, linkedSessionIds } : tool
    }
    this.detachToolTerminals(id, previous?.content)
    let next: AcpToolCallState = { ...tool }
    delete next.terminals
    delete next.terminalDetails
    for (const item of content) {
      if (!item || typeof item !== 'object' || !('type' in item)) continue
      if (item.type === 'session' && 'sessionId' in item && typeof item.sessionId === 'string') {
        const linkedId = item.sessionId.trim()
        if (linkedId && !linkedSessionIds.includes(linkedId)) linkedSessionIds.push(linkedId)
        if (this.subagentToolLinks.get(item.sessionId) !== id) {
          this.subagentToolLinks.set(item.sessionId, id)
          newlyLinked?.push(item.sessionId)
        }
        continue
      }
      if (item.type !== 'terminal' || !('terminalId' in item) || typeof item.terminalId !== 'string') continue
      const terminal = this.terminals.get(item.terminalId)
      if (terminal) {
        terminal.tools.add(id)
        terminal.lastToolCallId = id
        next = this.withTerminal(next, item.terminalId, terminal)
      } else if (previous?.terminals?.[item.terminalId] !== undefined && previous.terminalDetails?.[item.terminalId]) {
        ;(next.terminals ??= {})[item.terminalId] = previous.terminals[item.terminalId]
        ;(next.terminalDetails ??= {})[item.terminalId] = previous.terminalDetails[item.terminalId]
      }
    }
    if (linkedSessionIds.length > 0) next.linkedSessionIds = linkedSessionIds
    return next
  }

  private detachToolTerminals(id: string, content: AcpToolCallState['content']) {
    for (const item of content ?? []) {
      if (typeof item === 'object' && item !== null && 'terminalId' in item && typeof item.terminalId === 'string')
        this.terminals.get(item.terminalId)?.tools.delete(id)
    }
  }

  private withTerminal(tool: AcpToolCallState, id: string, terminal: Terminal): AcpToolCallState {
    return {
      ...tool,
      terminals: { ...tool.terminals, [id]: terminal.output },
      terminalDetails: { ...tool.terminalDetails, [id]: { truncated: terminal.truncated, ...terminal.exitStatus } }
    }
  }

  private projectTool(tool: AcpToolCallState, output?: unknown): CanonicalToolCall {
    const rawWireName = resolveAcpToolName(tool)
    const wireName = rawWireName ? this.normalizeInjectedMcpToolName(rawWireName) : undefined
    const specialized =
      this.harness?.projectToolCall?.(tool, output) ??
      (wireName ? projectBuiltinToolCall(wireName, tool.rawInput, output) : undefined)
    const rawProjected = projectAcpToolCall(tool, output, specialized)
    const projected: CanonicalToolCall = {
      ...rawProjected,
      ...(rawProjected.status === undefined && tool.status && { status: tool.status }),
      ...(rawProjected.turnEnded === undefined && tool.turnEnded !== undefined && { turnEnded: tool.turnEnded })
    }
    const linkedSessionId = resolveAcpSubagentSessionId(tool, output)
    if (!linkedSessionId) return projected
    if (projected.kind === 'subagent') {
      return projected.sessionId ? projected : { ...projected, sessionId: linkedSessionId }
    }
    if (projected.kind === 'generic') {
      return {
        kind: 'subagent',
        rawName: projected.name ?? tool.name ?? tool.title,
        title: projected.title,
        ...(projected.status && { status: projected.status }),
        ...(projected.turnEnded !== undefined && { turnEnded: projected.turnEnded }),
        sessionId: linkedSessionId,
        ...(projected.output !== undefined && { output: projected.output })
      }
    }
    return projected
  }

  private buildToolPart(id: string, tool: AcpToolCallState): DynamicToolUIPart {
    const actualOutput = tool.rawOutput ?? tool.content
    const canonicalTool = this.projectTool(tool, actualOutput)
    const isTerminal = tool.status === 'completed' || tool.status === 'failed'
    const storedCanonical = isTerminal ? stripCanonicalToolOutput(canonicalTool) : canonicalTool
    const callProviderMetadata = buildCherryProviderMetadata({ canonicalTool: storedCanonical })

    if (canonicalTool.kind === 'ask_user_question') {
      const identity = {
        type: 'dynamic-tool' as const,
        toolCallId: id,
        toolName: 'AskUserQuestion',
        callProviderMetadata
      }
      const askInput = {
        questions: canonicalTool.questions,
        ...(canonicalTool.answers && { answers: canonicalTool.answers })
      }
      if (tool.status === 'failed') {
        const errorOutput = tool.rawOutput ?? tool.content ?? tool.status
        return {
          ...identity,
          state: 'output-error',
          input: askInput,
          errorText: typeof errorOutput === 'string' ? errorOutput : JSON.stringify(errorOutput)
        }
      }
      if (tool.status === 'completed') {
        return {
          ...identity,
          state: 'output-available',
          input: askInput,
          output: canonicalTool.answers ? { answers: canonicalTool.answers } : (tool.rawOutput ?? askInput)
        }
      }
      return { ...identity, state: 'input-available', input: askInput }
    }

    const identity = {
      type: 'dynamic-tool' as const,
      toolCallId: id,
      toolName: this.normalizeInjectedMcpToolName(externalToolName(tool.name)),
      callProviderMetadata
    }
    const cleanInput = tool.rawInput ?? {}
    if (tool.status === 'completed' || tool.status === 'failed') {
      const resolvedOutput = tool.rawOutput ?? tool.content ?? tool.status
      return tool.status === 'failed'
        ? {
            ...identity,
            state: 'output-error',
            input: cleanInput,
            errorText: typeof resolvedOutput === 'string' ? resolvedOutput : JSON.stringify(resolvedOutput)
          }
        : { ...identity, state: 'output-available', input: cleanInput, output: resolvedOutput }
    }
    return { ...identity, state: 'input-available', input: cleanInput }
  }

  private publishTool(id: string, tool: AcpToolCallState) {
    if (tool.status === 'failed') this.failedCommandTaskIds.add(id)
    else if (tool.status === 'completed') this.failedCommandTaskIds.delete(id)
    if (this.active) {
      this.toolInputs.set(id, tool)
      let backgroundChanged = (tool.status === 'completed' || tool.status === 'failed') && this.lateTools.delete(id)
      if (tool.status === 'completed') {
        for (const item of tool.content ?? []) {
          if (!item || typeof item !== 'object' || !('terminalId' in item) || typeof item.terminalId !== 'string')
            continue
          const terminal = this.terminals.get(item.terminalId)
          if (terminal && !terminal.exitStatus && !terminal.detached) {
            terminal.detached = true
            backgroundChanged = true
          }
        }
      }
      if (backgroundChanged) {
        this.publishBackgroundTasks()
      }
      this.publishToolPart(this.buildToolPart(id, tool))
      return
    }
    const late = this.lateTools.get(id)
    if (!late) return
    if (tool.status !== 'completed' && tool.status !== 'failed') {
      const linkedGrew = (tool.linkedSessionIds?.length ?? 0) > (late.tool.linkedSessionIds?.length ?? 0)
      if (!linkedGrew) return
      late.tool = tool
      this.editPart({ type: 'put', part: late.part, value: this.buildToolPart(id, tool) }, late.source)
      return
    }
    this.lateTools.delete(id)
    this.editPart({ type: 'put', part: late.part, value: this.buildToolPart(id, tool) }, late.source)
    this.publishBackgroundTasks()
  }

  private publishTerminal(terminalId: string, delta?: Pick<ToolTerminalDelta, 'append' | 'drop' | 'truncated'>) {
    const terminal = this.terminals.get(terminalId)
    if (!terminal || !this.active) return
    for (const id of terminal.tools) {
      const tool = this.toolInputs.get(id)
      if (!tool || (delta && (tool.status === 'completed' || tool.status === 'failed'))) continue
      const next = this.withTerminal(tool, terminalId, terminal)
      if (!delta) {
        this.publishTool(id, next)
        continue
      }
      this.toolInputs.set(id, next)
      const slot = this.tools.get(id)
      if (slot) {
        this.events.push({
          type: 'local-tool-terminal',
          contextId: this.source.contextId,
          itemId: this.source.ref.id,
          part: slot.part,
          delta: { toolCallId: id, terminalId, ...delta }
        })
      }
    }
  }

  private async userPrompt(input: AgentRuntimeUserInput) {
    const expanded = await expandCustomLocalSkillPrompt(
      input.message,
      this.attachedSkills,
      this.useSkillBridge,
      this.mountedSkillsDir
    )
    if (expanded !== input.message) {
      return acpContent({ ...input, message: expanded }, this.promptCapabilities)
    }
    const declaration = getLocalAgentPreset(this.config.presetId)?.skillCommands
    const { message } = input
    const parts = message.data.parts
    if (declaration?.source === 'cli' && declaration.invocation === 'skill-tool' && !message.delivery && parts) {
      const first = parts.find((part) => part.type === 'text')
      const invocation = first && parseAgentSlashCommand(first.text)
      if (invocation && isAgentSkillName(invocation.name)) {
        const commands = await this.getSupportedCommands()
        if (commands?.some(({ name, skill }) => skill && name === invocation.name)) {
          const id = invocation.name.slice('skill:'.length)
          const instruction = `Load the skill named "${id}" using the skill tool and follow its instructions.`
          const text = [instruction, invocation.args].filter(Boolean).join('\n\n')
          return acpContent(
            {
              ...input,
              message: {
                ...message,
                data: { ...message.data, parts: parts.map((part) => (part === first ? { ...first, text } : part)) }
              }
            },
            this.promptCapabilities
          )
        }
      }
    }
    return acpContent(input, this.promptCapabilities)
  }

  async send(input: AgentRuntimeUserInput) {
    const prompt = await this.userPrompt(input)
    const fallbackPrompt = this.pendingFallbackSystemPrompt
    if (fallbackPrompt) {
      prompt.unshift({ type: 'text', text: fallbackPrompt.block })
    }
    await this.runPrompt({ inputId: runtimeId(input.message.id), content: prompt }, input, fallbackPrompt?.nextHash)
  }

  async executeCommand({ command, args, requestId, branchHead }: RuntimeSlashCommand) {
    return this.runSlashCommand(command.name, args, requestId, branchHead)
  }

  async runSlashCommand(name: string, args: string, requestId: string, branchHead: string) {
    if (this.active || this.commandReply) throw new Error('ACP session is busy')
    const reply = { opened: false }
    this.commandReply = reply
    try {
      await this.runPrompt({ inputId: runtimeId(requestId), name, args }, branchHead)
    } finally {
      this.commandReply = undefined
      if (reply.opened) this.events.push({ type: 'autonomous-turn-state', state: 'finished' })
    }
  }

  private openCommandReply() {
    if (!this.commandReply || this.commandReply.opened || !this.active) return
    this.commandReply.opened = true
    this.events.push({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: { kind: 'native-turn' },
      interactive: true
    })
    this.continueSource()
  }

  private async runPrompt(
    draft: AcpInputDraft | RuntimeCommandInvocation,
    input: string | AgentRuntimeUserInput,
    fallbackPromptHashToCommit?: string
  ) {
    await this.configChange?.catch(() => {})
    while (this.configChange) await this.configChange.catch(() => {})
    this.begin(input)
    this.resetPlans()
    try {
      if (!this.session) throw new Error('ACP session is not connected')
      this.publishSessionResumeToken()
      const model = this.localSessionInfo.activeModel?.id ?? null
      const { stopReason, usage, context } = await ('content' in draft
        ? this.session.acp.runPrompt(draft)
        : this.session.acp.executeCommand(draft))
      if (fallbackPromptHashToCommit !== undefined && stopReason !== 'cancelled') {
        this.pendingFallbackSystemPrompt = undefined
        this.commitFallbackSystemPromptHash(fallbackPromptHashToCommit)
      }
      if (context) {
        this.hasContextUsageReading = true
        this.contextUsageModel = model ?? ''
        this.events.push({ type: 'context-usage', result: { status: 'confirmed', value: context } })
      } else if (!this.hasContextUsageReading) {
        this.hasContextUsageReading = true
        this.events.push({
          type: 'context-usage',
          result: {
            status: 'unsupported',
            error: {
              operation: 'contextUsage',
              code: 'unsupported',
              message: 'This agent does not report context usage'
            }
          }
        })
      }
      if (usage) this.publishTurnUsage(usage, this.session.thread.id, model)
      if (!this.localSessionInfo.protocolInfo?.verified.includes('prompt'))
        this.localSessionInfo.protocolInfo?.verified.push('prompt')
      const truncated = stopReason === 'max_tokens' || stopReason === 'max_turn_requests'
      if (this.headless && truncated) {
        this.finish(new Error(t('local_agent.scheduled_output_limit')))
        return
      }
      if (this.headless && stopReason === 'refusal') {
        this.finish(new Error(t('local_agent.scheduled_refusal')))
        return
      }
      if (stopReason === 'refusal') {
        this.events.push({
          type: 'notice',
          notice: {
            severity: 'warning',
            title: t('local_agent.refusal')
          }
        })
      }
      this.finish(
        undefined,
        stopReason === 'cancelled'
          ? 'cancelled'
          : stopReason === 'refusal'
            ? 'content-filter'
            : truncated
              ? 'length'
              : stopReason === 'end_turn'
                ? 'stop'
                : 'other',
        this.commandReply?.opened ?? true
      )
    } catch (error) {
      const publish = this.commandReply?.opened ?? true
      this.finish(error, 'stop', publish)
      if (!publish) throw error
    } finally {
      this.session?.acp.drainNativeTurn()
    }
  }
  private publishTurnUsage(usage: AcpTurnUsage, nativeSessionId: string, model: string | null): void {
    // ACP totals already include cached tokens.
    const cachedRead = usage.cachedReadTokens ?? 0
    const cachedWrite = usage.cachedWriteTokens ?? 0
    const summary = LocalAgentTurnUsageSchema.safeParse({
      nativeSessionId,
      model,
      reportedAt: Date.now(),
      correlation: this.gatewayLease ? 'gateway' : 'unknown',
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        noCacheTokens: Math.max(0, usage.inputTokens - cachedRead - cachedWrite),
        ...(usage.thoughtTokens != null ? { reasoningTokens: usage.thoughtTokens } : {}),
        ...(usage.cachedReadTokens != null ? { cacheReadTokens: usage.cachedReadTokens } : {}),
        ...(usage.cachedWriteTokens != null ? { cacheWriteTokens: usage.cachedWriteTokens } : {})
      }
    })
    if (summary.success) this.events.push({ type: 'local-turn-usage', summary: summary.data })
  }

  async stopTask(taskId: string): Promise<boolean> {
    const terminal = this.terminals.get(taskId)
    if (terminal?.detached && !terminal.exitStatus) {
      this.stoppedCommandTaskIds.add(taskId)
      try {
        await stopLocalAgentProcess(terminal.child)
        return true
      } catch (error) {
        this.stoppedCommandTaskIds.delete(taskId)
        logger.warn('Failed to stop ACP terminal task', { sessionId: this.sessionId, taskId, error })
        return false
      }
    }
    const entry = this.subagents.get(taskId)
    if (
      !this.session ||
      this.closed ||
      this.abort.signal.aborted ||
      !entry ||
      entry.capabilities?.cancel == null ||
      (entry.state?.state !== 'running' && entry.state?.state !== 'requires_action')
    ) {
      return false
    }
    try {
      return await this.session.acp.cancelSubagent(taskId)
    } catch (error) {
      logger.warn('Failed to cancel ACP subagent', { sessionId: this.sessionId, taskId, error })
      return false
    }
  }

  protected override finish(error?: unknown, finishReason: FinishReason | 'cancelled' = 'stop', publish = true) {
    this.approvedWrites.length = 0
    this.closeAllSubagentFlowContents()
    if (this.active) {
      for (const [childId, keys] of [...this.pendingSessionMessages]) {
        if (this.subagents.has(childId) || this.subagentToolLinks.has(childId)) continue
        this.pendingSessionMessages.delete(childId)
        for (const key of keys) {
          const entry = this.sessionMessages.get(key)
          if (entry) this.publishSessionMessage(entry, entry.sourceSessionId, true)
        }
      }
      for (const [id, tool] of this.toolInputs) {
        let final = tool
        for (const item of tool.content ?? []) {
          if (!item || typeof item !== 'object' || !('terminalId' in item) || typeof item.terminalId !== 'string')
            continue
          const terminal = this.terminals.get(item.terminalId)
          if (!terminal) continue
          terminal.tools.delete(id)
          if (
            tool.terminals?.[item.terminalId] !== terminal.output ||
            tool.terminalDetails?.[item.terminalId]?.truncated !== terminal.truncated
          )
            final = this.withTerminal(final, item.terminalId, terminal)
        }
        if (tool.status !== 'completed' && tool.status !== 'failed') {
          this.publishTool(id, { ...final, turnEnded: true })
          const slot = this.tools.get(id)
          if (slot) this.lateTools.set(id, { part: slot.part, source: slot.source, tool: final })
        } else if (final !== tool) this.publishTool(id, final)
      }
      this.toolInputs.clear()
      this.interactiveToolIds.clear()
      for (const terminal of this.terminals.values()) {
        if (!terminal.exitStatus) terminal.detached = true
      }
    }
    super.finish(acpError(error, this.process.stderr), finishReason, publish)
    this.publishBackgroundTasks()
  }
  private releaseSkillOverlay(): Promise<void> {
    const lease = this.skillOverlayLease
    this.skillOverlayLease = undefined
    return lease ? lease.dispose().catch(() => {}) : Promise.resolve()
  }
  protected override dispose() {
    this.clearSubagentState()
    void this.browserLease?.dispose().catch(() => {})
    this.browserLease = undefined
    void this.redactionLease?.dispose().catch(() => {})
    this.redactionLease = undefined
    void this.capabilityLeases?.dispose().catch(() => {})
    this.capabilityLeases = undefined
    void this.gatewayLease?.dispose()
    this.gatewayLease = undefined
    void this.releaseSkillOverlay()
    super.dispose()
  }
  protected async stop() {
    try {
      await Promise.all([
        ...[...this.skillProcesses].map((child) => child.closeAndJoin().then(() => child.closed)),
        ...[...this.terminals.values()].map((terminal) => stopLocalAgentProcess(terminal.child)),
        this.shutdownRuntime?.() ?? this.process.close()
      ])
      await this.waitForTurn()
    } finally {
      await this.session?.release()
      await this.releaseSkillOverlay()
      this.terminals.clear()
      this.plans.clear()
      this.clearSubagentState()
    }
  }
}

function isDetachedAcpBackgroundTool(tool: AcpToolCallState): boolean {
  if (tool.status === 'completed' || tool.status === 'failed') return false
  return tool.kind === 'execute' || tool.name === 'run_command' || tool.name === 'schedule'
}

function isMissingAcpSessionMessage(message: string, sessionId: string): boolean {
  if (
    /\b(?:session (?:was )?not found|unknown session|no such session|session (?:does not|doesn't) exist|session (?:has )?expired)\b/i.test(
      message
    )
  )
    return true
  if (!message.includes(sessionId)) return false
  const escapedId = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(
    `\\bsession\\s+["'\`]?${escapedId}["'\`]?\\s+(?:(?:was|is)\\s+)?(?:not found|unknown|missing|expired|(?:does not|doesn't) exist)\\b`,
    'i'
  ).test(message)
}
