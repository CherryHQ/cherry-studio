/**
 * Reads the failed message a doctor analysis is bound to. Everything returned here is headed for a
 * model prompt, so it is redacted and treated as untrusted text.
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { hasCoordinatedHistoryTx } from '@data/services/coordinatedMessageVisibility'
import { messageService } from '@data/services/MessageService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { temporaryChatService } from '@data/services/TemporaryChatService'
import { topicService } from '@data/services/TopicService'
import { conversationPartEvidence } from '@main/ai/messages/conversationEvidence'
import { readConversation } from '@main/ai/messages/readConversation'
import { resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { defangSystemReminderTags, sanitizeUntrustedText } from '@main/ai/untrustedContent'
import { logFileOverlaps, parseLogFileName } from '@main/core/logger/logFileName'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { Message } from '@shared/data/types/message'
import { parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { DoctorAgentIncident } from '@shared/types/doctorAgent'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { redactForModel } from './doctorWrites'

const BODY_LIMIT = 4 * 1024
const ATTEMPT_MESSAGE_LIMIT = 300
const PART_TEXT_LIMIT = 500
const LOG_LINE_LIMIT = 1000
const RAW_SESSION_EVIDENCE_UNAVAILABLE = 'raw diagnostic evidence is unavailable for this session'
const DAY_MS = 24 * 60 * 60 * 1000
/** Upper bound on one tool result, so a long conversation cannot flood the doctor's context. */
const OUTPUT_LIMIT = 16 * 1024
/** Request-body keys that carry conversation content; only their counts and roles reach the model. */
const CONTENT_KEYS = new Set(['messages', 'input', 'contents', 'system', 'prompt', 'instructions', 'systemInstruction'])
const ERROR_FIELDS = [
  'name',
  'message',
  'code',
  'statusCode',
  'statusText',
  'url',
  'isRetryable',
  'finishReason',
  'providerId',
  'modelId',
  'toolName',
  'reason',
  'cause'
] as const

export type IncidentMessage = Message | AgentSessionMessageEntity

export function truncateText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const end = clampSurrogateBoundary(text, limit)
  return `${text.slice(0, end)}… [${text.length - end} more chars]`
}

/** Redacts secrets, then neutralizes prompt-boundary tricks in every string. */
export function untrustedForModel(value: unknown): unknown {
  const walk = (val: unknown): unknown => {
    if (typeof val === 'string') return defangSystemReminderTags(sanitizeUntrustedText(val))
    if (Array.isArray(val)) return val.map(walk)
    if (typeof val === 'object' && val !== null) {
      return Object.fromEntries(Object.entries(val).map(([key, item]) => [key, walk(item)]))
    }
    return val
  }
  return walk(redactForModel(value))
}

/** `readConversation` id: the topic id for chats, the bare session id for Agent sessions. */
export function conversationIdOf(topicId: string): string {
  return isAgentSessionTopic(topicId) ? extractAgentSessionId(topicId) : topicId
}

function ordinaryAgentSession(sessionId: string) {
  try {
    return agentSessionService.getById(sessionId, { ordinaryOnly: true })
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) return undefined
    throw error
  }
}

function hasPrivateHistory(sessionId: string): boolean {
  return hasCoordinatedHistoryTx(application.get('DbService').getDb(), sessionId)
}

function canReadRawSessionEvidence(sessionId: string): boolean {
  return Boolean(ordinaryAgentSession(sessionId)) && !hasPrivateHistory(sessionId)
}

export function canReadIncidentLogs(incident: DoctorAgentIncident): boolean {
  return !isAgentSessionTopic(incident.topicId) || canReadRawSessionEvidence(conversationIdOf(incident.topicId))
}

/** The initial prompt and all Doctor tools read the same permitted parts. */
export function readIncidentMessage(incident: DoctorAgentIncident): IncidentMessage | undefined {
  const conversationId = conversationIdOf(incident.topicId)
  try {
    if (isAgentSessionTopic(incident.topicId) && !ordinaryAgentSession(conversationId)) return undefined
    if (temporaryChatService.hasTopic(conversationId)) {
      return temporaryChatService.listMessages(conversationId).find((message) => message.id === incident.messageId)
    }
    const result = readConversation({ sessionId: conversationId, messageId: incident.messageId })
    if (!('message' in result) || !result.message) return undefined
    if ((result.source === 'agent') !== isAgentSessionTopic(incident.topicId)) return undefined
    if (result.source === 'agent' && hasPrivateHistory(conversationId)) {
      return { ...result.message, data: { parts: [] } }
    }
    return result.message
  } catch {
    return undefined
  }
}

function projectError(data: Record<string, unknown>): Record<string, unknown> {
  const projected: Record<string, unknown> = {}
  for (const field of ERROR_FIELDS) {
    if (data[field] !== undefined && data[field] !== null) projected[field] = data[field]
  }
  if (typeof data.responseBody === 'string') projected.responseBody = truncateText(data.responseBody, BODY_LIMIT)
  if (Array.isArray(data.errors)) {
    projected.attempts = data.errors.map((attempt) => {
      const { statusCode, message } = (attempt ?? {}) as { statusCode?: unknown; message?: unknown }
      return {
        statusCode,
        message: typeof message === 'string' ? truncateText(message, ATTEMPT_MESSAGE_LIMIT) : undefined
      }
    })
  }
  return projected
}

/** Every `data-error` part of the message, projected for the model. */
export function incidentErrors(message: IncidentMessage): unknown[] {
  return (message.data.parts ?? []).flatMap((part) =>
    part.type === 'data-error' ? [untrustedForModel(projectError(part.data as Record<string, unknown>))] : []
  )
}

function conversationKind(incident: DoctorAgentIncident): 'agent' | 'temporary' | 'topic' {
  if (isAgentSessionTopic(incident.topicId)) return 'agent'
  return temporaryChatService.hasTopic(incident.topicId) ? 'temporary' : 'topic'
}

function compactPart(part: Parameters<typeof conversationPartEvidence>[0]): unknown {
  const evidence = conversationPartEvidence(part)
  if (!evidence) return null
  return Object.fromEntries(
    Object.entries(evidence).map(([key, value]) => {
      if (value === undefined || key === 'type' || key === 'state' || key === 'toolName') return [key, value]
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return [key, truncateText(text, PART_TEXT_LIMIT)]
    })
  )
}

function compactMessage(message: IncidentMessage, includeParts = true): unknown {
  return {
    id: message.id,
    role: message.role,
    status: message.status,
    createdAt: message.createdAt,
    modelId: message.modelId,
    parts: includeParts ? (message.data.parts ?? []).map(compactPart).filter((part) => part !== null) : []
  }
}

/** Where the failed message lives, which Agent or assistant produced it, and its errors. */
export function incidentOverview(incident: DoctorAgentIncident): unknown {
  const kind = conversationKind(incident)
  const conversationId = conversationIdOf(incident.topicId)
  const session = kind === 'agent' ? ordinaryAgentSession(conversationId) : undefined
  if (kind === 'agent' && !session) return { missing: true }
  const message = readIncidentMessage(incident)
  let owner: unknown
  try {
    if (session) {
      const agent = session.agentId ? agentService.getAgent(session.agentId) : null
      owner = {
        workspaceType: session.workspace.type,
        agent: agent && {
          id: agent.id,
          type: agent.type,
          model: agent.model,
          mcps: agent.mcps,
          configuration: agent.configuration
        }
      }
    } else if (kind === 'topic') {
      owner = { assistantId: topicService.getById(conversationId).assistantId }
    }
  } catch {
    owner = { missing: true }
  }
  return untrustedForModel({
    conversation: { kind, id: conversationId },
    owner,
    message: message ? compactMessage(message) : { missing: true },
    errors: message ? incidentErrors(message) : []
  })
}

function precedingMessages(incident: DoctorAgentIncident, count: number): IncidentMessage[] {
  const conversationId = conversationIdOf(incident.topicId)
  const kind = conversationKind(incident)
  if (kind === 'topic') return messageService.getPathToNode(incident.messageId, { last: count + 1 })
  if (kind === 'agent') {
    if (!ordinaryAgentSession(conversationId)) return []
    const { items } = agentSessionMessageService.listSessionMessages(conversationId, {
      messageId: incident.messageId,
      limit: count + 1,
      visibility: 'external'
    })
    return items[0]?.id === incident.messageId ? items.toReversed() : []
  }
  const chronological = temporaryChatService.listMessages(conversationId)
  const index = chronological.findIndex((message) => message.id === incident.messageId)
  return index < 0 ? [] : chronological.slice(Math.max(0, index - count), index + 1)
}

/** The failed message and the `before` messages leading up to it, oldest first. */
export function incidentMessages(incident: DoctorAgentIncident, before: number): unknown {
  let messages: unknown[]
  try {
    const history = precedingMessages(incident, before)
    const mixed =
      history.length > 0 &&
      isAgentSessionTopic(incident.topicId) &&
      hasPrivateHistory(conversationIdOf(incident.topicId))
    // An ordinary assistant reply can repeat provider errors or tool data from a private native turn.
    messages = history.map((message) => compactMessage(message, !mixed || message.role === 'user'))
  } catch {
    messages = []
  }
  while (messages.length > 1 && JSON.stringify(messages).length > OUTPUT_LIMIT) messages.shift()
  return untrustedForModel({ messages, ...(messages.length === 0 ? { missing: true } : {}) })
}

function truncateStrings(value: unknown): unknown {
  if (typeof value === 'string') return truncateText(value, LOG_LINE_LIMIT)
  if (Array.isArray(value)) return value.map(truncateStrings)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncateStrings(item)]))
  }
  return value
}

/** Every shard of the incident's day and the next one, or of the newest day once the message is gone. */
function incidentLogFiles(incident: DoctorAgentIncident, logsDir: string): string[] {
  const files = fs.readdirSync(logsDir).flatMap((name) => {
    const logFile = parseLogFileName(name)
    return logFile ? [{ name, logFile }] : []
  })
  const createdAt = Date.parse(readIncidentMessage(incident)?.createdAt ?? '')
  if (Number.isNaN(createdAt)) {
    const newestDay = files.reduce((day, { logFile }) => (logFile.date > day ? logFile.date : day), '')
    return files.filter(({ logFile }) => logFile.date === newestDay).map(({ name }) => name)
  }
  return files.filter(({ logFile }) => logFileOverlaps(logFile, createdAt, createdAt + DAY_MS)).map(({ name }) => name)
}

/**
 * App log entries (oldest first) that name this conversation, from the log files of the incident's day. Entries stay
 * parsed: text redaction on a raw JSON line treats a leading `agentSessionId` key as a secret and eats the line.
 */
export async function incidentLogs(incident: DoctorAgentIncident, limit: number): Promise<unknown> {
  const conversationId = conversationIdOf(incident.topicId)
  if (!canReadIncidentLogs(incident)) return { unavailable: RAW_SESSION_EVIDENCE_UNAVAILABLE }
  const ids = new Set([incident.topicId, conversationId])
  const logsDir = application.getPath('app.logs')
  const files = fs.existsSync(logsDir) ? incidentLogFiles(incident, logsDir) : []
  const matches: Record<string, unknown>[] = []
  let skippedFileCount = 0
  for (const file of files) {
    const input = fs.createReadStream(path.join(logsDir, file), 'utf-8')
    const lines = readline.createInterface({ input, crlfDelay: Infinity })
    try {
      for await (const line of lines) {
        if (!line.startsWith('{')) continue
        let entry: Record<string, unknown>
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }
        if (![entry.topicId, entry.sessionId, entry.agentSessionId].some((id) => typeof id === 'string' && ids.has(id)))
          continue
        matches.push({ file, ...(truncateStrings(entry) as Record<string, unknown>) })
      }
    } catch (error) {
      if (error !== input.errored) throw error
      skippedFileCount += 1
    }
  }
  if (!canReadIncidentLogs(incident)) return { unavailable: RAW_SESSION_EVIDENCE_UNAVAILABLE }
  matches.sort((a, b) => String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')))
  let entries = matches.slice(-limit)
  while (entries.length > 1 && JSON.stringify(entries).length > OUTPUT_LIMIT) entries = entries.slice(1)
  return untrustedForModel({ count: matches.length, entries, ...(skippedFileCount > 0 && { skippedFileCount }) })
}

function requestShape(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const shape: Record<string, unknown> = { keys: Object.keys(body) }
  const params: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (CONTENT_KEYS.has(key)) {
      if (Array.isArray(value)) {
        const roles: Record<string, number> = {}
        for (const item of value) {
          const role = (item as { role?: unknown })?.role
          if (typeof role === 'string') roles[role] = (roles[role] ?? 0) + 1
        }
        shape[key] = { count: value.length, roles }
      } else if (typeof value === 'string') {
        shape[key] = { chars: value.length }
      }
    } else if (key === 'tools' && Array.isArray(value)) {
      shape.tools = value.map((tool) => {
        const entry = tool as { name?: unknown; type?: unknown; function?: { name?: unknown } }
        return entry.name ?? entry.function?.name ?? entry.type
      })
    } else {
      const text = JSON.stringify(value)
      params[key] = text !== undefined && text.length > PART_TEXT_LIMIT ? truncateText(text, PART_TEXT_LIMIT) : value
    }
  }
  shape.params = params
  return shape
}

function originOf(url: unknown): string | undefined {
  try {
    return typeof url === 'string' ? new URL(url).origin : undefined
  } catch {
    return undefined
  }
}

/** Where the request went (now and at error time) and what it asked for, without any conversation text. */
export function incidentRequest(incident: DoctorAgentIncident): unknown {
  const message = readIncidentMessage(incident)
  if (!message) return { missing: true }
  if (isAgentSessionTopic(incident.topicId) && hasPrivateHistory(conversationIdOf(incident.topicId)))
    return { unavailable: RAW_SESSION_EVIDENCE_UNAVAILABLE }
  let route: { endpointType?: string; baseUrl?: string; optionsNamespace?: string; providerId: string } | undefined
  try {
    if (message.modelId) {
      // Pure resolution only: resolveSdkConfig would advance multi-key rotation and may refresh OAuth.
      const { providerId, modelId } = parseUniqueModelId(message.modelId as UniqueModelId)
      const { endpointType, baseUrl, providerOptionsKey } = resolveEffectiveEndpoint(
        providerService.getByProviderId(providerId),
        modelService.getByKey(providerId, modelId)
      )
      // Renamed: key-name redaction masks any field containing "Key".
      route = { providerId, endpointType, baseUrl, optionsNamespace: providerOptionsKey }
    }
  } catch {
    route = undefined
  }
  const requests = (message.data.parts ?? []).flatMap((part) => {
    if (part.type !== 'data-error') return []
    const data = part.data as Record<string, unknown>
    const errorOrigin = originOf(data.url)
    const routeOrigin = originOf(route?.baseUrl)
    return [
      {
        atError: { url: data.url, statusCode: data.statusCode },
        configChangedSinceError: errorOrigin && routeOrigin ? errorOrigin !== routeOrigin : undefined,
        requestShape: requestShape(data.requestBodyValues)
      }
    ]
  })
  return untrustedForModel({ modelId: message.modelId, route: route ?? { unresolved: true }, requests })
}

/** The Agent runtime's own transcript around the failure: API errors, retries, failing tools, hook errors. */
export async function incidentTranscript(incident: DoctorAgentIncident, maxEntries: number): Promise<unknown> {
  if (conversationKind(incident) !== 'agent') return { unavailable: 'only Agent sessions keep a runtime transcript' }
  const sessionId = conversationIdOf(incident.topicId)
  const session = ordinaryAgentSession(sessionId)
  if (!session || hasPrivateHistory(sessionId)) return { unavailable: RAW_SESSION_EVIDENCE_UNAVAILABLE }
  const agent = session.agentId ? agentService.getAgent(session.agentId) : null
  const driver = agent ? runtimeDriverRegistry.getAgentSessionDriver(agent.type) : undefined
  if (!agent || !driver?.readTranscriptEvidence) {
    return { unavailable: `the ${agent?.type ?? 'unknown'} runtime keeps no readable transcript` }
  }
  const message = readIncidentMessage(incident)
  const token = agentSessionMessageService.getNativeSessionId(sessionId, message?.id)
  const events = token ? await driver.readTranscriptEvidence(token, maxEntries) : undefined
  if (!canReadRawSessionEvidence(sessionId)) return { unavailable: RAW_SESSION_EVIDENCE_UNAVAILABLE }
  if (!events) return { unavailable: 'no transcript for this session (Claude-login sessions keep theirs in ~/.claude)' }
  let kept = events
  while (kept.length > 1 && JSON.stringify(kept).length > OUTPUT_LIMIT) kept = kept.slice(1)
  return untrustedForModel({ runtime: agent.type, events: kept })
}
