import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { acpConfigRecord, type AcpJsonModelProfile } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { qwenCli, qwenModelId } from './cli'
import { QwenSubagentBridge, type QwenSubagentWatcher } from './subagent'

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

export function createQwenAcpAdapter(options?: { watchSubagents?: QwenSubagentWatcher }): AcpHarnessAdapter {
  const sessions = new Map<string, QwenPromptSuggestion>()
  const getSession = (sessionId: string) => {
    let latch = sessions.get(sessionId)
    if (!latch) {
      latch = new QwenPromptSuggestion()
      sessions.set(sessionId, latch)
    }
    return latch
  }

  return {
    registerProtocol(host) {
      host.onNotification('qwen/notify/session/prompt-suggestion', qwenSuggestionNotification, (event) => {
        if (event) sessions.get(event.sessionId)?.accept(event.suggestion, event.promptId)
      })
      return (sessionId) => {
        const latch = getSession(sessionId)
        latch.beginPrompt()
        return {
          read: (response) => {
            latch.finishPrompt(response.stopReason)
            return undefined
          },
          release: () => latch.abortPrompt()
        }
      }
    },
    bind({ sessionId, cwd, emitUpdate }) {
      const latch = getSession(sessionId)
      const subagents =
        cwd && options?.watchSubagents
          ? new QwenSubagentBridge(sessionId, cwd, emitUpdate, options.watchSubagents)
          : undefined
      return {
        describeCommand({ _meta }) {
          const source = _meta?.source
          const aliases = Array.isArray(_meta?.altNames)
            ? _meta.altNames.filter((alias): alias is string => typeof alias === 'string' && /^[^/\s]+$/.test(alias))
            : []
          return {
            ...(source === 'skill-dir-command' || source === 'bundled-skill' ? { skill: true } : {}),
            ...(aliases.length > 0 && { aliases })
          }
        },
        observeUpdate: subagents ? (update) => subagents.observeUpdate(update) : undefined,
        predictPrompt: (signal) => latch.read(signal),
        close() {
          subagents?.close()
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
