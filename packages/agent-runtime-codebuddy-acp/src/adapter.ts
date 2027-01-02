import { acpConfigRecord, type AcpJsonModelProfile } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpBackgroundTask, AcpHarnessAdapter, AcpTurnUsage } from '@cherrystudio/agent-runtime-acp/v1'

import { codeBuddyCli } from './cli'
import { projectCodeBuddyToolCall } from './tools'

function isIdleCodeBuddyState(state: unknown): boolean {
  if (state === 'idle') return true
  const record = acpConfigRecord(state)
  return record?.state === 'idle'
}

interface ParsedSessionUpdateEnvelope {
  readonly sessionId: string
  readonly update: Record<string, unknown>
}

function parseSessionUpdateEnvelope(params: unknown): ParsedSessionUpdateEnvelope | undefined {
  const record = acpConfigRecord(params)
  const update = acpConfigRecord(record?.update)
  if (typeof record?.sessionId !== 'string' || !update) return undefined
  return { sessionId: record.sessionId, update }
}

interface CodeBuddyUsageEntry {
  readonly requestId?: string
  readonly messageId?: string
  readonly usage: AcpTurnUsage
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function maxTokenCount(values: readonly (number | undefined)[]): number | undefined {
  let result: number | undefined
  for (const value of values) {
    if (value !== undefined && (result === undefined || value > result)) result = value
  }
  return result
}

function parseCodeBuddyUsage(raw: unknown): AcpTurnUsage | undefined {
  const usage = acpConfigRecord(raw)
  if (!usage) return undefined
  const inputTokens = nonNegativeInt(usage.prompt_tokens)
  const outputTokens = nonNegativeInt(usage.completion_tokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const totalTokens = nonNegativeInt(usage.total_tokens) ?? inputTokens + outputTokens
  const promptDetails = acpConfigRecord(usage.prompt_tokens_details)
  const completionDetails = acpConfigRecord(usage.completion_tokens_details)
  const cachedReadTokens = maxTokenCount([
    nonNegativeInt(usage.prompt_cache_hit_tokens),
    nonNegativeInt(promptDetails?.cached_tokens),
    nonNegativeInt(usage.cache_read_input_tokens),
    nonNegativeInt(usage.cached_tokens)
  ])
  const cachedWriteTokens = maxTokenCount([
    nonNegativeInt(usage.prompt_cache_write_tokens),
    nonNegativeInt(usage.cache_creation_input_tokens)
  ])
  const thoughtTokens = maxTokenCount([
    nonNegativeInt(usage.completion_thinking_tokens),
    nonNegativeInt(completionDetails?.reasoning_tokens)
  ])
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined && { cachedReadTokens }),
    ...(cachedWriteTokens !== undefined && { cachedWriteTokens }),
    ...(thoughtTokens !== undefined && { thoughtTokens })
  }
}

function sumTurnUsage(entries: readonly AcpTurnUsage[]): AcpTurnUsage | undefined {
  if (entries.length === 0) return undefined
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let cachedReadTokens: number | undefined
  let cachedWriteTokens: number | undefined
  let thoughtTokens: number | undefined
  for (const entry of entries) {
    inputTokens += entry.inputTokens
    outputTokens += entry.outputTokens
    totalTokens += entry.totalTokens
    if (entry.cachedReadTokens != null) cachedReadTokens = (cachedReadTokens ?? 0) + entry.cachedReadTokens
    if (entry.cachedWriteTokens != null) cachedWriteTokens = (cachedWriteTokens ?? 0) + entry.cachedWriteTokens
    if (entry.thoughtTokens != null) thoughtTokens = (thoughtTokens ?? 0) + entry.thoughtTokens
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

function createCodeBuddyProtocol(): AcpHarnessAdapter {
  const terminalsBySession = new Map<string, Map<string, AcpBackgroundTask>>()
  const activeUsageBySession = new Map<string, CodeBuddyUsageEntry[]>()
  return {
    projectToolCall: projectCodeBuddyToolCall,
    registerProtocol(host) {
      host.onSessionUpdate('session_end', { parse: parseSessionUpdateEnvelope }, (envelope) => {
        if (!envelope) return
        host.nativeTurn({ state: 'finished', sessionId: envelope.sessionId, id: '*' })
      })
      host.onSessionUpdate('state_update', { parse: parseSessionUpdateEnvelope }, (envelope) => {
        if (!envelope) return
        if (isIdleCodeBuddyState(envelope.update.state)) {
          host.nativeTurn({ state: 'finished', sessionId: envelope.sessionId, id: '*' })
        }
      })
      host.onSessionUpdate('terminal_update', { parse: parseSessionUpdateEnvelope }, (envelope) => {
        if (!envelope) return
        const { sessionId, update } = envelope
        if (typeof update.terminalId !== 'string' || !update.terminalId) return
        const meta = acpConfigRecord(acpConfigRecord(update._meta)?.['codebuddy.ai'])
        const ended = update.exitStatus != null || meta?.end === true
        let map = terminalsBySession.get(sessionId)
        if (meta?.background === true && !ended) {
          if (!map) {
            map = new Map()
            terminalsBySession.set(sessionId, map)
          }
          const prev = map.get(update.terminalId)
          const command =
            typeof update.command === 'string' && update.command.trim() ? update.command.trim() : undefined
          const next: AcpBackgroundTask = {
            id: update.terminalId,
            type: 'local_bash',
            description: command ?? prev?.description ?? update.terminalId
          }
          if (prev?.description === next.description) return
          map.set(update.terminalId, next)
          host.backgroundTasks(sessionId, [...map.values()])
        } else if (ended && map?.delete(update.terminalId)) {
          if (map.size === 0) terminalsBySession.delete(sessionId)
          host.backgroundTasks(sessionId, map.size ? [...map.values()] : [])
        }
      })
      host.onSessionUpdate('terminal_output_chunk', { parse: (params) => params }, () => {})
      return (sessionId) => {
        const entries: CodeBuddyUsageEntry[] = []
        activeUsageBySession.set(sessionId, entries)
        return {
          read(response) {
            const responseMeta = acpConfigRecord(response._meta)
            const requestId =
              typeof responseMeta?.['codebuddy.ai/requestId'] === 'string'
                ? responseMeta['codebuddy.ai/requestId']
                : undefined
            const matched = requestId ? entries.filter((entry) => entry.requestId === requestId) : []
            const selected = matched.length > 0 ? matched : entries
            return sumTurnUsage(selected.map((entry) => entry.usage))
          },
          release() {
            if (activeUsageBySession.get(sessionId) === entries) activeUsageBySession.delete(sessionId)
          }
        }
      }
    },
    bind: ({ agent, sessionId, nativeTurn }) => ({
      describeCommand: ({ name, _meta }) => {
        if (_meta?.type === 'skill') return { skill: true }
        if (name === 'compact' || name === '_compact') return { argsAsMessage: true }
        return codeBuddyMessageCommands.has(name) ? { submitAsMessage: true } : undefined
      },
      postSettleContinuation: true,
      observeUpdate: (update) => {
        if (update.sessionUpdate === 'usage_update') {
          const entries = activeUsageBySession.get(sessionId)
          const meta = acpConfigRecord(update._meta)
          const parsed = entries && meta ? parseCodeBuddyUsage(meta.usage) : undefined
          if (entries && parsed) {
            const requestId =
              typeof meta?.['codebuddy.ai/requestId'] === 'string' ? meta['codebuddy.ai/requestId'] : undefined
            const messageId =
              typeof meta?.['codebuddy.ai/messageId'] === 'string' ? meta['codebuddy.ai/messageId'] : undefined
            if (!messageId || !entries.some((entry) => entry.messageId === messageId)) {
              entries.push({ ...(requestId && { requestId }), ...(messageId && { messageId }), usage: parsed })
            }
          }
          return
        }
        if (update.sessionUpdate !== 'session_info_update') return
        const agentPhase = acpConfigRecord(acpConfigRecord(update._meta)?.['codebuddy.ai/agentPhase'])
        if (agentPhase?.phase === 'idle') {
          nativeTurn?.({ state: 'finished', sessionId, id: '*' })
        }
      },
      close: () => {
        terminalsBySession.delete(sessionId)
        activeUsageBySession.delete(sessionId)
      },
      steer: {
        whenIdle: 'reject',
        async submit({ inputId, content }) {
          try {
            const response = acpConfigRecord(
              await agent.request('session/steer', {
                sessionId,
                contentBlocks: content,
                clientUserMessageId: inputId
              })
            )
            if (response?.steered === true) {
              return { status: 'acknowledged', inputId, facts: ['accepted', 'queued'] }
            }
            if (response?.steered === false) {
              if (response.reason === 'idle') {
                return {
                  status: 'rejected',
                  inputId,
                  error: { operation: 'steer', code: 'no-active-turn', message: 'CodeBuddy turn is idle' }
                }
              }
              return {
                status: 'rejected',
                inputId,
                error: {
                  operation: 'steer',
                  code: 'refused',
                  message:
                    typeof response.reason === 'string' && response.reason
                      ? `CodeBuddy refused steer (${response.reason})`
                      : 'CodeBuddy refused steer'
                }
              }
            }
          } catch (error) {
            if (error instanceof Error && 'code' in error && (error.code === -32601 || error.code === -32602))
              return {
                status: 'rejected',
                inputId,
                error: { operation: 'steer', code: 'refused', message: error.message }
              }
          }
          return {
            status: 'unknown',
            inputId,
            error: { operation: 'steer', code: 'missing-receipt', message: 'CodeBuddy did not confirm steer admission' }
          }
        }
      }
    })
  }
}

const owner = 'x-cherry-studio'

function modelEntries(doc: Record<string, unknown>): unknown[] {
  if (doc.models === undefined) return []
  if (!Array.isArray(doc.models)) throw new Error('CodeBuddy models must be an array')
  return doc.models
}

function findModel(entries: readonly unknown[], matches: (model: Record<string, unknown>) => boolean) {
  for (const entry of entries) {
    const model = acpConfigRecord(entry)
    if (model && matches(model)) return model
  }
}

export function clearCodeBuddyModels(doc: Record<string, unknown>) {
  return { ...doc, models: modelEntries(doc).filter((entry) => acpConfigRecord(entry)?.[owner] !== true) }
}

export function writeCodeBuddyModel(
  doc: Record<string, unknown>,
  input: {
    id: string
    name: string
    vendor: string
    apiKey: string
    baseUrl: string
    responses: boolean
    supportsImages: boolean
    supportsReasoning: boolean
    maxInputTokens?: number
    maxOutputTokens?: number
  }
) {
  const retained = clearCodeBuddyModels(doc)
  if (findModel(retained.models, (model) => model.id === input.id)) {
    throw new Error('CodeBuddy already has a custom model with this ID. Edit its CLI configuration first.')
  }
  retained.models.push({
    id: input.id,
    name: input.name,
    vendor: input.vendor,
    apiKey: input.apiKey,
    url: input.responses ? input.baseUrl : input.baseUrl.replace(/\/$/, '') + '/chat/completions',
    api: input.responses ? 'openai-responses' : 'openai-completions',
    supportsToolCall: true,
    supportsImages: input.supportsImages,
    supportsReasoning: input.supportsReasoning,
    ...(input.maxInputTokens ? { maxInputTokens: input.maxInputTokens } : {}),
    ...(input.maxOutputTokens ? { maxOutputTokens: input.maxOutputTokens } : {}),
    [owner]: true
  })
  return retained
}

export function readCodeBuddyConnection(doc: Record<string, unknown>, id: unknown) {
  const entry = findModel(modelEntries(doc), (model) => model.id === id)
  if (!entry) return
  return {
    apiKey: entry.apiKey,
    baseUrl: typeof entry.url === 'string' ? entry.url.replace(/\/chat\/completions\/?$/, '') : undefined,
    model: entry.id,
    path: entry.api === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions'
  }
}

function activeModel(settings: Record<string, unknown>) {
  return typeof settings.model === 'string' && settings.model ? settings.model : undefined
}

const profile = {
  format: 'json',
  target: codeBuddyCli.modelConfig.target,
  relatedTarget: 'codebuddy-models',
  readModel: activeModel,
  writeModel: (_doc, model) => [[['model'], model]],
  launch(doc, env, _get, related) {
    const active = activeModel(doc)
    const entry = findModel(
      Array.isArray(related?.models) ? related.models : [],
      (model) => model[owner] === true && (!active || model.id === active)
    )
    if (typeof entry?.apiKey === 'string' && entry.apiKey) env.CODEBUDDY_API_KEY = entry.apiKey
    return active
  }
} satisfies AcpJsonModelProfile<'codebuddy-settings' | 'codebuddy-models'>

const codeBuddyMessageCommands = new Set([
  'btw',
  'code-review',
  'commit',
  'commit-push-pr',
  'deep-research',
  'init',
  'insights',
  'pr-comments',
  'review',
  'security-review',
  'simplify',
  'verify'
])

export const codeBuddyPreset = {
  id: codeBuddyCli.id,
  profile,
  protocol: createCodeBuddyProtocol(),
  automationName(name: string, input: unknown) {
    if (name !== 'DeferExecuteTool') return
    const toolName = acpConfigRecord(input)?.toolName
    return typeof toolName === 'string' ? toolName.trim() : undefined
  }
}

export const codeBuddyWebUi = {
  launch(port: number, password: string, model?: string) {
    return {
      url: `http://127.0.0.1:${port}/?password=${password}`,
      args: [
        '--serve',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--auth',
        'password',
        ...(model ? ['--model', model] : [])
      ],
      env: { CODEBUDDY_GATEWAY_PASSWORD: password }
    }
  },
  addresses(data: unknown) {
    const record = acpConfigRecord(data)
    const ports: unknown[] = Array.isArray(record?.ports) ? record.ports.slice(0, 4) : [record?.port]
    return ports.flatMap((port) =>
      typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
        ? [`http://127.0.0.1:${port}/`]
        : []
    )
  },
  matchesTitle(title: string) {
    return /^\s*(?:CodeBuddy|WorkBuddy)\s+Code\b/i.test(title)
  }
}
