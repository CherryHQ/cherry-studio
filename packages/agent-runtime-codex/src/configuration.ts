import type * as z from 'zod'

import type { RuntimeEffortControl, RuntimeModelOption } from '@cherrystudio/agent-runtime'

import { CodexRequestError, type CodexAppServerClient, type CodexRequestParams } from './appServerClient'
import { CODEX_PERMISSION_MODES } from './cli'
import type { responses } from './responses'

export type CodexThreadRestore = { threadId: string; kind: 'required' | 'empty-prewarm' }

export interface SessionOptions {
  cwd: string
  restore?: CodexThreadRestore
  model?: string
  modelProvider?: string | null
  headless: boolean
  signal: AbortSignal
  mcp?: { name: string; url: string; tokenEnv: string; approvedTools: readonly string[] }
  /** HTTP MCP scoped to this thread. Mutually exclusive with process-level MCP. */
  threadMcp?: {
    name: string
    url: string
    headers: Readonly<Record<string, string>>
    approvedTools: readonly string[]
  }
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

export function chatArgs({ headless, mcp }: Pick<SessionOptions, 'headless' | 'mcp'>): string[] {
  if (headless)
    return ['-c', 'web_search="disabled"', '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks']
  if (!mcp) return []
  const prefix = `mcp_servers.${mcp.name}`
  return [
    '-c',
    `${prefix}.url=${JSON.stringify(mcp.url)}`,
    '-c',
    `${prefix}.bearer_token_env_var=${JSON.stringify(mcp.tokenEnv)}`,
    '-c',
    `${prefix}.enabled=true`,
    ...mcp.approvedTools.flatMap((name) => ['-c', `${prefix}.tools.${name}.approval_mode="approve"`])
  ]
}

export async function openThread(
  server: CodexAppServerClient,
  options: SessionOptions & { checkLoadedThread: boolean },
  bind: (thread: OpenThread) => void
) {
  const { cwd, model, modelProvider, restore, headless, mcp } = options
  const { threadMcp } = options
  if (threadMcp && (mcp || headless)) throw new Error('Thread MCP requires an interactive session without process MCP')
  const models = await server.listModels()
  const params: CodexRequestParams['thread/start'] = {
    cwd,
    ...(model && { model }),
    ...(modelProvider && { modelProvider })
  }
  if (headless) {
    options.signal.throwIfAborted()
    const { config } = await server.request('config/read', { cwd })
    params.approvalPolicy = 'never'
    params.sandbox = 'read-only'
    params.config = Object.fromEntries(
      Object.keys(config.mcp_servers ?? {}).map((name) => [`mcp_servers.${name}.enabled`, false])
    )
  } else if (threadMcp) {
    const prefix = `mcp_servers.${threadMcp.name}`
    params.config = {
      [prefix + '.url']: threadMcp.url,
      [prefix + '.enabled']: true,
      [prefix + '.http_headers']: { ...threadMcp.headers },
      ...Object.fromEntries(threadMcp.approvedTools.map((tool) => [`${prefix}.tools.${tool}.approval_mode`, 'approve']))
    }
  } else if (mcp) {
    const prefix = `mcp_servers.${mcp.name}`
    params.config = {
      [prefix + '.url']: mcp.url,
      [prefix + '.bearer_token_env_var']: mcp.tokenEnv,
      [prefix + '.enabled']: true
    }
  }
  options.signal.throwIfAborted()
  const supportsTurnFork = server.atLeast(145)
  const bindReply = (thread: ThreadResponse, configuredReviewer?: ThreadResponse['approvalsReviewer']) => {
    options.signal.throwIfAborted()
    if (headless && (thread.approvalPolicy !== 'never' || thread.sandbox?.type !== 'readOnly'))
      throw new Error('Codex could not establish a read-only scheduled task session')
    bind(describeThread(params, models, headless, thread, configuredReviewer, supportsTurnFork))
  }
  if (restore) {
    // Resume returns the previously applied reviewer. Read the workspace configuration independently.
    const configuredReviewer = headless
      ? undefined
      : ((await server.request('config/read', { cwd })).config.approvals_reviewer ?? 'user')
    options.signal.throwIfAborted()
    bind(describeThread(params, models, headless, { thread: { id: restore.threadId } }, undefined, supportsTurnFork))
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
  configuredReviewer = thread.approvalsReviewer,
  supportsTurnFork = true
) {
  const selected = models.find((m) => (m.model ?? m.id) === thread.model)
  const supportsReviewer = thread.approvalsReviewer != null
  const info = {
    resume: true,
    fork: true,
    forkTurn: supportsTurnFork,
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
      : codexEffortControl(thread.model, selected?.supportedReasoningEfforts, thread.reasoningEffort)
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
