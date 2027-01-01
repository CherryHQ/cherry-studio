import type * as z from 'zod'

import type { RuntimeEffortControl, RuntimeModelOption } from '@cherrystudio/agent-runtime'

import { CodexRequestError, type CodexAppServerClient, type CodexRequestParams } from './appServerClient'
import { CODEX_PERMISSION_MODES } from './cli'
import type { JsonValue } from './protocol'
import type { responses } from './responses'

export type CodexThreadRestore = { threadId: string; kind: 'required' | 'empty-prewarm' }

export interface CodexHttpMcpServerConfig {
  name: string
  url: string
  tokenEnv: string
  approvedTools: readonly string[]
}

export interface CodexStdioMcpServerConfig {
  name: string
  command: string
  args: readonly string[]
  env?: Readonly<Record<string, string>>
  envVars?: readonly string[]
  approvedTools: readonly string[]
}

function formatTomlKeySegment(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
}

function formatTomlInlineTable(record: Readonly<Record<string, string>>): string {
  const entries = Object.entries(record).map(([key, value]) => `${formatTomlKeySegment(key)}=${JSON.stringify(value)}`)
  return `{${entries.join(', ')}}`
}

export type CodexMcpServerConfig = CodexHttpMcpServerConfig | CodexStdioMcpServerConfig

export interface CodexThreadHttpMcpServerConfig {
  name: string
  url: string
  headers: Readonly<Record<string, string>>
  approvedTools: readonly string[]
}

export type CodexThreadMcpServerConfig = CodexThreadHttpMcpServerConfig | CodexStdioMcpServerConfig

function isStdioMcpServer(
  server: CodexMcpServerConfig | CodexThreadMcpServerConfig
): server is CodexStdioMcpServerConfig {
  return 'command' in server
}

export interface SessionOptions {
  cwd: string
  restore?: CodexThreadRestore
  model?: string
  modelProvider?: string | null
  developerInstructions?: string
  headless: boolean
  signal: AbortSignal
  mcp?: CodexMcpServerConfig
  mcps?: readonly CodexMcpServerConfig[]
  /** HTTP or stdio MCP scoped to this thread. Mutually exclusive with process-level MCP. */
  threadMcp?: CodexThreadMcpServerConfig
  threadMcps?: readonly CodexThreadMcpServerConfig[]
  /** JSON Schema object the final answer of every prompt turn must match; slash commands are exempt. */
  outputSchema?: object
}
export type CodexMode = (typeof CODEX_PERMISSION_MODES.options)[number]['value']

const WORKSPACE_TURN_PARAMS = {
  approvalPolicy: 'on-request',
  sandboxPolicy: {
    type: 'workspaceWrite',
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false
  }
} satisfies Pick<CodexRequestParams['turn/start'], 'approvalPolicy' | 'sandboxPolicy'>

export const CODEX_TURN_MODE_PARAMS = {
  readOnly: {
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'readOnly', networkAccess: false }
  },
  workspace: WORKSPACE_TURN_PARAMS,
  manualReview: {
    ...WORKSPACE_TURN_PARAMS,
    approvalsReviewer: 'user'
  },
  autoReview: {
    ...WORKSPACE_TURN_PARAMS,
    // The legacy wire value is accepted by both old and current Codex releases.
    approvalsReviewer: 'guardian_subagent'
  },
  fullAccess: {
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'dangerFullAccess' }
  }
} satisfies Record<
  CodexMode,
  Pick<CodexRequestParams['turn/start'], 'approvalPolicy' | 'approvalsReviewer' | 'sandboxPolicy'>
>

export const UNATTENDED_TURN_MODE = {
  approvalPolicy: 'never' as const,
  sandboxPolicy: CODEX_TURN_MODE_PARAMS.readOnly.sandboxPolicy
}
const CODEX_EFFORT_LABELS: Record<string, string> = {
  default: 'Default',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra'
}

function codexEffortOptions(efforts: Array<{ reasoningEffort: string; description?: string }> | undefined) {
  const seen = new Set<string>()
  const options: RuntimeEffortControl['options'] = []
  for (const entry of efforts ?? []) {
    if (!entry.reasoningEffort || seen.has(entry.reasoningEffort)) continue
    seen.add(entry.reasoningEffort)
    options.push({
      value: entry.reasoningEffort,
      name: Object.hasOwn(CODEX_EFFORT_LABELS, entry.reasoningEffort)
        ? CODEX_EFFORT_LABELS[entry.reasoningEffort]
        : entry.reasoningEffort,
      ...(entry.description ? { description: entry.description } : {})
    })
  }
  return options
}

export function describeCodexModel(
  model: Awaited<ReturnType<CodexAppServerClient['listModels']>>[number]
): RuntimeModelOption {
  const options = codexEffortOptions(model.supportedReasoningEfforts)
  const defaultValue = options.find(({ value }) => value === model.defaultReasoningEffort)?.value
  return {
    id: model.model ?? model.id,
    name: model.displayName,
    ...(options.length && { effort: { options, defaultValue } })
  }
}

function codexEffortControl(
  modelId: string | undefined,
  efforts: Array<{ reasoningEffort: string; description?: string }> | undefined,
  currentValue: string | null | undefined
): RuntimeEffortControl | undefined {
  if (!modelId) return
  const options = codexEffortOptions(efforts).filter(({ value }) => value !== 'default')
  if (!options.length) return
  return {
    id: 'codex-effort',
    application: 'next-turn',
    modelId,
    currentValue: options.find((option) => option.value === currentValue)?.value ?? 'default',
    options: [{ value: 'default', name: 'Default' }, ...options]
  }
}

export function chatArgs({ headless, mcp, mcps }: Pick<SessionOptions, 'headless' | 'mcp' | 'mcps'>): string[] {
  const servers = [...(mcp ? [mcp] : []), ...(mcps ?? [])]
  const mcpArgs = servers.flatMap((server) => {
    const prefix = `mcp_servers.${server.name}`
    const transportArgs = isStdioMcpServer(server)
      ? [
          '-c',
          `${prefix}.command=${JSON.stringify(server.command)}`,
          '-c',
          `${prefix}.args=${JSON.stringify(server.args)}`,
          ...(server.env && Object.keys(server.env).length > 0
            ? ['-c', `${prefix}.env=${formatTomlInlineTable(server.env)}`]
            : []),
          ...(server.envVars?.length ? ['-c', `${prefix}.env_vars=${JSON.stringify(server.envVars)}`] : [])
        ]
      : [
          '-c',
          `${prefix}.url=${JSON.stringify(server.url)}`,
          '-c',
          `${prefix}.bearer_token_env_var=${JSON.stringify(server.tokenEnv)}`
        ]
    return [
      ...transportArgs,
      '-c',
      `${prefix}.enabled=true`,
      ...server.approvedTools.flatMap((name) => ['-c', `${prefix}.tools.${name}.approval_mode="approve"`])
    ]
  })
  if (headless) {
    return [
      '-c',
      'web_search="disabled"',
      '--disable',
      'plugins',
      '--disable',
      'apps',
      '--disable',
      'hooks',
      ...mcpArgs
    ]
  }
  return mcpArgs
}

export async function openThread(
  server: CodexAppServerClient,
  options: SessionOptions & { checkLoadedThread: boolean },
  bind: (thread: OpenThread) => void
) {
  const { cwd, model, modelProvider, developerInstructions, restore, headless, mcp, mcps } = options
  const { threadMcp, threadMcps } = options
  const processMcps = [...(mcp ? [mcp] : []), ...(mcps ?? [])]
  const scopedThreadMcps = [...(threadMcp ? [threadMcp] : []), ...(threadMcps ?? [])]
  if (scopedThreadMcps.length > 0 && (processMcps.length > 0 || headless))
    throw new Error('Thread MCP requires an interactive session without process MCP')
  const models = await server.listModels()
  const params: CodexRequestParams['thread/start'] = {
    cwd,
    ...(model && { model }),
    ...(modelProvider && { modelProvider }),
    ...(developerInstructions?.trim() && { developerInstructions })
  }
  const assignMcpServerConfig = (
    target: Record<string, JsonValue>,
    entry: CodexMcpServerConfig | CodexThreadMcpServerConfig,
    options?: { readonly includeApprovedTools?: boolean }
  ) => {
    const prefix = `mcp_servers.${entry.name}`
    if (isStdioMcpServer(entry)) {
      target[`${prefix}.command`] = entry.command
      target[`${prefix}.args`] = [...entry.args]
      if (entry.env && Object.keys(entry.env).length > 0) target[`${prefix}.env`] = { ...entry.env }
      if (entry.envVars?.length) target[`${prefix}.env_vars`] = [...entry.envVars]
    } else if ('headers' in entry) {
      target[`${prefix}.url`] = entry.url
      target[`${prefix}.http_headers`] = { ...entry.headers }
    } else {
      target[`${prefix}.url`] = entry.url
      target[`${prefix}.bearer_token_env_var`] = entry.tokenEnv
    }
    target[`${prefix}.enabled`] = true
    if (options?.includeApprovedTools && 'approvedTools' in entry) {
      for (const tool of entry.approvedTools) {
        target[`${prefix}.tools.${tool}.approval_mode`] = 'approve'
      }
    }
  }
  if (headless) {
    options.signal.throwIfAborted()
    const { config } = await server.request('config/read', { cwd })
    const processMcpNames = new Set(processMcps.map((entry) => entry.name))
    const nextConfig: Record<string, JsonValue> = Object.fromEntries(
      Object.keys(config.mcp_servers ?? {})
        .filter((name) => !processMcpNames.has(name))
        .map((name) => [`mcp_servers.${name}.enabled`, false])
    )
    for (const entry of processMcps) assignMcpServerConfig(nextConfig, entry)
    params.approvalPolicy = 'never'
    params.sandbox = 'read-only'
    params.config = nextConfig
  } else if (scopedThreadMcps.length > 0) {
    const config: Record<string, JsonValue> = {}
    for (const entry of scopedThreadMcps) assignMcpServerConfig(config, entry, { includeApprovedTools: true })
    params.config = config
  } else if (processMcps.length > 0) {
    const config: Record<string, JsonValue> = {}
    for (const entry of processMcps) assignMcpServerConfig(config, entry)
    params.config = config
  }
  options.signal.throwIfAborted()
  const bindReply = (thread: ThreadResponse, configuredReviewer?: ThreadResponse['approvalsReviewer']) => {
    options.signal.throwIfAborted()
    if (headless && (thread.approvalPolicy !== 'never' || thread.sandbox?.type !== 'readOnly'))
      throw new Error('Codex could not establish a read-only scheduled task session')
    bind(describeThread(params, models, headless, thread, configuredReviewer))
  }
  if (restore) {
    // Resume returns the previously applied reviewer. Read the workspace configuration independently.
    const configuredReviewer = headless
      ? undefined
      : ((await server.request('config/read', { cwd })).config.approvals_reviewer ?? 'user')
    options.signal.throwIfAborted()
    bind(describeThread(params, models, headless, { thread: { id: restore.threadId } }))
    // A loaded thread keeps its old MCP client even when resume supplies new credentials.
    if (options.checkLoadedThread) {
      const { status } = await server
        .request('thread/unsubscribe', { threadId: restore.threadId })
        .catch((error: unknown) => {
          if (error instanceof CodexRequestError && error.code === -32601)
            throw new CodexThreadReloadRequired('Cannot verify thread MCP state')
          throw error
        })
      if (status !== 'notLoaded') throw new CodexThreadReloadRequired('Resume this thread on a fresh server')
      options.signal.throwIfAborted()
    }
    try {
      await server.request(
        'thread/resume',
        {
          ...params,
          threadId: restore.threadId,
          ...(server.atLeast(125) && { excludeTurns: true })
        },
        (thread) => {
          if (thread.thread.id !== restore.threadId) throw new Error('Codex resumed a different thread')
          bindReply(thread, configuredReviewer)
        }
      )
      return
    } catch (error) {
      if (isMissingThread(error, restore.threadId) || isModelProviderMismatch(error)) {
        if (restore.kind === 'required')
          throw new CodexRestoreError('Codex could not restore the original conversation')
        options.signal.throwIfAborted()
      } else throw error
    }
  }
  await server.request('thread/start', params, bindReply)
}

export class CodexThreadReloadRequired extends Error {}

export class CodexRestoreError extends Error {}

function isMissingThread(error: unknown, threadId: string) {
  if (!(error instanceof CodexRequestError) || error.code !== -32600) return false
  const missing = 'no rollout found for thread id ' + threadId
  return error.message === missing || error.message === 'resume failed: ' + missing
}

function isModelProviderMismatch(error: unknown) {
  if (!(error instanceof CodexRequestError)) return false
  const message = error.message.toLowerCase()
  return message.includes('model_provider') || message.includes('modelprovider') || message.includes('model provider')
}

type ThreadResponse = z.output<(typeof responses)['thread/start']>

function initialPermissionMode(
  thread: ThreadResponse,
  headless: boolean,
  configuredReviewer: ThreadResponse['approvalsReviewer']
): CodexMode {
  if (headless || thread.sandbox?.type === 'readOnly') return 'readOnly'
  if (thread.sandbox?.type === 'dangerFullAccess' && thread.approvalPolicy === 'never') return 'fullAccess'
  if (thread.sandbox?.type === 'workspaceWrite' && thread.approvalPolicy !== 'never') {
    if (thread.approvalsReviewer === 'auto_review' || thread.approvalsReviewer === 'guardian_subagent')
      return 'autoReview'
    if (thread.approvalsReviewer === 'user' && configuredReviewer && configuredReviewer !== 'user')
      return 'manualReview'
  }
  return CODEX_PERMISSION_MODES.currentValue
}

function describeThread(
  params: CodexRequestParams['thread/start'],
  models: Awaited<ReturnType<CodexAppServerClient['listModels']>>,
  headless: boolean,
  thread: ThreadResponse,
  configuredReviewer = thread.approvalsReviewer
) {
  const selected = models.find((m) => (m.model ?? m.id) === thread.model)
  let effortModel = selected
  if (!effortModel && params.modelProvider === 'cherry-studio' && thread.model?.includes(':')) {
    const sourceModel = thread.model.slice(thread.model.indexOf(':') + 1)
    effortModel = models.find((m) => (m.model ?? m.id) === sourceModel)
    if (!effortModel) {
      const matches = models.filter((m) => sourceModel.endsWith(`/${m.model ?? m.id}`))
      if (matches.length === 1) effortModel = matches[0]
    }
  }
  const supportsReviewer = thread.approvalsReviewer != null
  const info = {
    resume: true,
    images: (selected?.inputModalities ?? ['text', 'image']).includes('image'),
    models: models.map((m) => ({ id: m.model ?? m.id, name: m.displayName })),
    activeModel: thread.model ? { id: thread.model } : undefined,
    mode: {
      ...CODEX_PERMISSION_MODES,
      currentValue: initialPermissionMode(thread, headless, configuredReviewer),
      options: CODEX_PERMISSION_MODES.options.filter(({ value }) =>
        headless ? value === 'readOnly' : supportsReviewer || (value !== 'manualReview' && value !== 'autoReview')
      )
    },
    thoughtLevel: headless
      ? undefined
      : codexEffortControl(thread.model, effortModel?.supportedReasoningEfforts, thread.reasoningEffort)
  }
  return {
    id: thread.thread.id,
    params,
    info,
    modelContextWindow:
      selected?.contextWindow ?? selected?.context_window ?? selected?.maxContextTokens ?? selected?.max_context_tokens,
    nativeApprovalsReviewer: supportsReviewer ? configuredReviewer : undefined,
    collaboration: thread.collaborationMode?.mode
  }
}
export type OpenThread = ReturnType<typeof describeThread>
export function isMissingRollout(error: unknown) {
  return error instanceof Error && /no rollout found/i.test(error.message)
}
