import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { acpConfigRecord, type AcpJsonModelProfile } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter, AcpHarnessSession, AcpTurnUsage } from '@cherrystudio/agent-runtime-acp/v1'

import { qwenCli, qwenModelId } from './cli'
import { QwenSubagentBridge, type QwenSubagentWatcher } from './subagent'
import { projectQwenToolCall } from './tools'

export {
  QwenSubagentBridge,
  isSafeQwenSessionId,
  sanitizeQwenCwd,
  type QwenSubagentMeta,
  type QwenSubagentWatcher,
  type QwenSubagentWatcherEvent
} from './subagent'

const qwenProfile = {
  format: 'json',
  target: qwenCli.modelConfig.target,
  writeModel: (_doc, model) => [[['model', 'name'], model]],
  readModel(doc) {
    const model = acpConfigRecord(doc.model)?.name
    return typeof model === 'string' && model ? model : undefined
  }
} satisfies AcpJsonModelProfile

type QwenPromptSuggestionNotification = {
  sessionId: string
  suggestion: string
  promptId?: string
}

const qwenSuggestionNotification = {
  parse(value: unknown): QwenPromptSuggestionNotification | undefined {
    const record = acpConfigRecord(value)
    if (!record || typeof record.sessionId !== 'string' || typeof record.suggestion !== 'string') return undefined
    const suggestion = record.suggestion.trim()
    if (!suggestion) return undefined
    return {
      sessionId: record.sessionId,
      suggestion,
      ...(typeof record.promptId === 'string' && record.promptId ? { promptId: record.promptId } : {})
    }
  }
}

/** Tracks post-turn Qwen prompt suggestions pushed asynchronously over ACP notifications. */
class QwenPromptSuggestion {
  private state: 'idle' | 'in-flight' | 'awaiting' | 'ready' = 'idle'
  private text = ''
  private lastPromptId: string | undefined
  private readonly listeners = new Set<(text: string) => void>()

  private settle(text: string): void {
    const waiting = [...this.listeners]
    this.listeners.clear()
    for (const listener of waiting) listener(text)
  }

  clear(): void {
    this.state = 'idle'
    this.text = ''
    this.settle('')
  }

  beginPrompt(): void {
    this.text = ''
    this.settle('')
    this.state = 'in-flight'
  }

  finishPrompt(stopReason: string): void {
    if (stopReason === 'end_turn') {
      this.text = ''
      this.state = 'awaiting'
    } else {
      this.clear()
    }
  }

  abortPrompt(): void {
    if (this.state === 'in-flight') this.clear()
  }

  accept(suggestion: string, promptId?: string): void {
    const trimmed = suggestion.trim()
    if (!trimmed || this.state !== 'awaiting') return
    if (promptId && promptId === this.lastPromptId) return
    this.text = trimmed
    this.state = 'ready'
    if (promptId) this.lastPromptId = promptId
    this.settle(trimmed)
  }

  read(signal: AbortSignal): Promise<string> {
    if (signal.aborted) return Promise.resolve('')
    if (this.state === 'ready') return Promise.resolve(this.text)
    if (this.state !== 'awaiting') return Promise.resolve('')
    return new Promise((resolve) => {
      const finish = (text: string) => {
        signal.removeEventListener('abort', abort)
        this.listeners.delete(finish)
        resolve(text)
      }
      const abort = () => finish('')
      this.listeners.add(finish)
      signal.addEventListener('abort', abort, { once: true })
    })
  }
}

type QwenSteerHandler = NonNullable<AcpHarnessSession['steer']>
type QwenSteerParams = Parameters<QwenSteerHandler['submit']>[0]
type QwenSteerResult = Awaited<ReturnType<QwenSteerHandler['submit']>>

interface QwenPendingSteer {
  readonly inputId: QwenSteerParams['inputId']
  readonly content: QwenSteerParams['content']
  readonly resolve: (result: QwenSteerResult) => void
}

const drainQueueRequest = {
  parse(value: unknown): { sessionId: string } {
    const record = acpConfigRecord(value)
    const sessionId = record && nonEmptyString(record.sessionId)
    if (!sessionId) throw new Error('Invalid Qwen craft/drainMidTurnQueue params: missing sessionId')
    return { sessionId }
  }
}

const messageCommands = new Set(['btw', 'init', 'insight', 'learn', 'summary'])

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function parseQwenChunkUsage(raw: unknown): AcpTurnUsage | undefined {
  const usage = acpConfigRecord(raw)
  if (!usage) return undefined
  const inputTokens = nonNegativeInt(usage.inputTokens)
  const outputTokens = nonNegativeInt(usage.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const totalTokens = nonNegativeInt(usage.totalTokens) ?? inputTokens + outputTokens
  const cachedReadTokens = nonNegativeInt(usage.cachedReadTokens)
  const cachedWriteTokens = nonNegativeInt(usage.cachedWriteTokens)
  const thoughtTokens = nonNegativeInt(usage.thoughtTokens)
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined && { cachedReadTokens }),
    ...(cachedWriteTokens !== undefined && { cachedWriteTokens }),
    ...(thoughtTokens !== undefined && { thoughtTokens })
  }
}

function sumQwenUsage(chunks: readonly AcpTurnUsage[]): AcpTurnUsage | undefined {
  if (chunks.length === 0) return undefined
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let cachedReadTokens: number | undefined
  let cachedWriteTokens: number | undefined
  let thoughtTokens: number | undefined
  for (const chunk of chunks) {
    inputTokens += chunk.inputTokens
    outputTokens += chunk.outputTokens
    totalTokens += chunk.totalTokens
    if (chunk.cachedReadTokens != null) cachedReadTokens = (cachedReadTokens ?? 0) + chunk.cachedReadTokens
    if (chunk.cachedWriteTokens != null) cachedWriteTokens = (cachedWriteTokens ?? 0) + chunk.cachedWriteTokens
    if (chunk.thoughtTokens != null) thoughtTokens = (thoughtTokens ?? 0) + chunk.thoughtTokens
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined && { cachedReadTokens }),
    ...(cachedWriteTokens !== undefined && { cachedWriteTokens }),
    ...(thoughtTokens !== undefined && { thoughtTokens })
  }
}

export function createQwenAcpAdapter(options?: { watchSubagents?: QwenSubagentWatcher }): AcpHarnessAdapter {
  const sessions = new Map<string, QwenPromptSuggestion>()
  const activePrompts = new Map<string, number>()
  const pendingUsage = new Map<string, AcpTurnUsage[]>()
  const pendingSteers = new Map<string, QwenPendingSteer[]>()
  const getSession = (sessionId: string) => {
    let latch = sessions.get(sessionId)
    if (!latch) {
      latch = new QwenPromptSuggestion()
      sessions.set(sessionId, latch)
    }
    return latch
  }
  const rejectPendingSteers = (sessionId: string, message: string) => {
    const queue = pendingSteers.get(sessionId)
    if (!queue || queue.length === 0) return
    pendingSteers.delete(sessionId)
    for (const entry of queue) {
      entry.resolve({
        status: 'rejected',
        inputId: entry.inputId,
        error: { operation: 'steer', code: 'no-active-turn', message }
      })
    }
  }

  return {
    projectToolCall: projectQwenToolCall,
    registerRequests(onRequest) {
      onRequest('craft/drainMidTurnQueue', drainQueueRequest, async ({ sessionId }) => {
        const queue = pendingSteers.get(sessionId)
        if (!queue || queue.length === 0) return { items: [], hasQueuedPrompt: false }
        pendingSteers.delete(sessionId)
        const items = queue.map((entry) => ({ content: entry.content }))
        for (const entry of queue) {
          entry.resolve({ status: 'acknowledged', inputId: entry.inputId, facts: ['accepted', 'placed'] })
        }
        return { items, hasQueuedPrompt: false }
      })
    },
    registerProtocol(host) {
      host.onNotification('qwen/notify/session/prompt-suggestion', qwenSuggestionNotification, (event) => {
        if (event) sessions.get(event.sessionId)?.accept(event.suggestion, event.promptId)
      })
      return (sessionId) => {
        const latch = getSession(sessionId)
        const usageChunks: AcpTurnUsage[] = []
        pendingUsage.set(sessionId, usageChunks)
        activePrompts.set(sessionId, (activePrompts.get(sessionId) ?? 0) + 1)
        latch.beginPrompt()
        let settled = false
        const finishPrompt = () => {
          if (settled) return
          settled = true
          if (pendingUsage.get(sessionId) === usageChunks) pendingUsage.delete(sessionId)
          const remaining = (activePrompts.get(sessionId) ?? 1) - 1
          if (remaining <= 0) {
            activePrompts.delete(sessionId)
            rejectPendingSteers(sessionId, 'Qwen turn ended before draining steer input')
          } else {
            activePrompts.set(sessionId, remaining)
          }
        }
        return {
          read: (response) => {
            finishPrompt()
            latch.finishPrompt(response.stopReason)
            return sumQwenUsage(usageChunks)
          },
          release: () => {
            finishPrompt()
            latch.abortPrompt()
          }
        }
      }
    },
    bind({ agent, sessionId, cwd, emitUpdate }) {
      const latch = getSession(sessionId)
      const subagents =
        cwd && options?.watchSubagents
          ? new QwenSubagentBridge(sessionId, cwd, emitUpdate, options.watchSubagents)
          : undefined
      return {
        describeCommand({ name, _meta }) {
          const source = _meta?.source
          const aliases = Array.isArray(_meta?.altNames)
            ? _meta.altNames.filter((alias): alias is string => typeof alias === 'string' && /^[^/\s]+$/.test(alias))
            : []
          const isSkill = source === 'skill-dir-command' || source === 'bundled-skill'
          const isMessage =
            !isSkill && (messageCommands.has(name) || (typeof source === 'string' && source !== 'builtin-command'))
          const argsAsMessage = !isSkill && !isMessage && name === 'compress'
          return {
            ...(isSkill ? { skill: true } : {}),
            ...(isMessage ? { submitAsMessage: true } : {}),
            ...(argsAsMessage ? { argsAsMessage: true } : {}),
            ...(aliases.length > 0 && { aliases })
          }
        },
        steer: {
          whenIdle: 'reject',
          submit({ inputId, content }) {
            if (!activePrompts.has(sessionId)) {
              return Promise.resolve({
                status: 'rejected',
                inputId,
                error: { operation: 'steer', code: 'no-active-turn', message: 'Qwen turn is not active' }
              })
            }
            return new Promise<QwenSteerResult>((resolve) => {
              const entry: QwenPendingSteer = { inputId, content, resolve }
              const queue = pendingSteers.get(sessionId) ?? []
              queue.push(entry)
              pendingSteers.set(sessionId, queue)
              void agent.request('craft/midTurnSendNow', { sessionId }).catch((error: unknown) => {
                const current = pendingSteers.get(sessionId)
                const index = current?.indexOf(entry) ?? -1
                if (!current || index < 0) return
                current.splice(index, 1)
                if (current.length === 0) pendingSteers.delete(sessionId)
                const message = error instanceof Error ? error.message : 'Qwen refused mid-turn steer'
                const refused =
                  error instanceof Error && 'code' in error && (error.code === -32601 || error.code === -32602)
                resolve({
                  status: refused ? 'rejected' : 'unknown',
                  inputId,
                  error: { operation: 'steer', code: refused ? 'refused' : 'missing-receipt', message }
                })
              })
            })
          }
        },
        observeUpdate(update) {
          subagents?.observeUpdate(update)
          if (update.sessionUpdate === 'agent_message_chunk') {
            const chunks = pendingUsage.get(sessionId)
            const parsed = chunks ? parseQwenChunkUsage(acpConfigRecord(update._meta)?.usage) : undefined
            if (chunks && parsed) chunks.push(parsed)
          }
        },
        predictPrompt: (signal) => latch.read(signal),
        close() {
          subagents?.close()
          pendingUsage.delete(sessionId)
          activePrompts.delete(sessionId)
          rejectPendingSteers(sessionId, 'Qwen session closed before draining steer input')
          latch.clear()
          sessions.delete(sessionId)
        }
      }
    }
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

async function readJsonFile(filePath: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(filePath, { encoding: 'utf8', signal })
    return acpConfigRecord(JSON.parse(raw))
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}

function hasValidToken(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false
  const target = acpConfigRecord(record.tokens) ?? record
  const refresh = nonEmptyString(target.refresh_token) ?? nonEmptyString(target.refreshToken)
  if (refresh) return true
  const access =
    nonEmptyString(target.access_token) ?? nonEmptyString(target.accessToken) ?? nonEmptyString(target.token)
  if (!access) return false
  const rawExpiry = target.expiry_date ?? target.expiresAt ?? target.expires_at
  if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry)) {
    const expiryMs = rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry
    return expiryMs > Date.now()
  }
  return true
}

function formatEndpointHost(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    return new URL(rawUrl).hostname || undefined
  } catch {
    return undefined
  }
}

export async function readQwenAccount(
  launch: { readonly env: Readonly<Record<string, string>> },
  _spawn: unknown,
  signal: AbortSignal
): Promise<{ status: 'signed-in'; account: { displayName: string } } | { status: 'signed-out' }> {
  signal.throwIfAborted()
  const home = nonEmptyString(launch.env.HOME) ?? nonEmptyString(launch.env.USERPROFILE) ?? os.homedir()
  const qwenDir = nonEmptyString(launch.env.QWEN_HOME) ?? path.join(home, '.qwen')
  const settings = await readJsonFile(path.join(qwenDir, 'settings.json'), signal)
  const settingsEnv = acpConfigRecord(settings?.env)
  const security = acpConfigRecord(settings?.security)
  const auth = acpConfigRecord(security?.auth)
  const selectedType = nonEmptyString(auth?.selectedType)

  const hasEnvValue = (...keys: (string | undefined)[]) =>
    keys.some((key) => Boolean(key && (nonEmptyString(launch.env[key]) || nonEmptyString(settingsEnv?.[key]))))

  const activeProviderConfig = (providerKey: string) => {
    const modelRecord = acpConfigRecord(settings?.model)
    const modelName = nonEmptyString(modelRecord?.name)
    const modelBaseUrl = nonEmptyString(modelRecord?.baseUrl)
    const providersRecord = acpConfigRecord(settings?.modelProviders)
    const rawList = providersRecord?.[providerKey]
    const list = Array.isArray(rawList)
      ? rawList.map((entry) => acpConfigRecord(entry)).filter((entry): entry is Record<string, unknown> => !!entry)
      : []
    const matched = (modelName && list.find((entry) => nonEmptyString(entry.id) === modelName)) || list[0]
    return {
      envKey: matched ? nonEmptyString(matched.envKey) : undefined,
      baseUrl: (matched ? nonEmptyString(matched.baseUrl) : undefined) ?? modelBaseUrl
    }
  }

  switch (selectedType) {
    case 'qwen-oauth': {
      const creds = await readJsonFile(path.join(qwenDir, 'oauth_creds.json'), signal)
      return hasValidToken(creds)
        ? { status: 'signed-in', account: { displayName: 'Qwen OAuth' } }
        : { status: 'signed-out' }
    }
    case 'qwen-subscription': {
      const creds = await readJsonFile(path.join(qwenDir, 'subscription_credentials.json'), signal)
      return hasValidToken(creds)
        ? { status: 'signed-in', account: { displayName: 'Qwen Subscription' } }
        : { status: 'signed-out' }
    }
    case 'openai':
    case 'openai-responses': {
      const { envKey, baseUrl } = activeProviderConfig(selectedType)
      if (!hasEnvValue(envKey, 'OPENAI_API_KEY', 'DASHSCOPE_API_KEY')) return { status: 'signed-out' }
      const host = formatEndpointHost(nonEmptyString(launch.env.OPENAI_BASE_URL) ?? baseUrl)
      return {
        status: 'signed-in',
        account: { displayName: host ? `OpenAI (${host})` : 'OpenAI API Key' }
      }
    }
    case 'anthropic': {
      const { envKey } = activeProviderConfig(selectedType)
      return hasEnvValue(envKey, 'ANTHROPIC_API_KEY')
        ? { status: 'signed-in', account: { displayName: 'Anthropic' } }
        : { status: 'signed-out' }
    }
    case 'gemini':
    case 'vertex-ai':
      return hasEnvValue('GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT')
        ? { status: 'signed-in', account: { displayName: selectedType === 'vertex-ai' ? 'Vertex AI' : 'Gemini' } }
        : { status: 'signed-out' }
    default:
      return hasEnvValue('OPENAI_API_KEY', 'DASHSCOPE_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY')
        ? { status: 'signed-in', account: { displayName: 'API Key' } }
        : { status: 'signed-out' }
  }
}

export const qwenPreset = {
  id: qwenCli.id,
  profile: qwenProfile,
  catalogId: qwenModelId,
  protocol: createQwenAcpAdapter
} as const
