import { and, eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { appStateTable } from '@data/db/schemas/appState'
import { personalAssistantTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import type { PaQuietHours } from '@shared/data/api/schemas/paSettings'
import type {
  AssistantEntry,
  PaEventSubscriptionReceipt,
  QuietHoursBriefItem,
  WorkArtifact
} from '@shared/data/api/schemas/personalAssistant'

export const PA_QUIET_HOURS_BUFFER_KEY = 'pa.quiet_hours.buffer'
export const PA_QUIET_HOURS_BRIEFS_KEY = 'pa.quiet_hours.briefs'
export const PA_MCP_EVENTS_STATE_KEY = 'pa.mcp_events.state'

const MAX_QUIET_HOURS_BRIEFS_PER_SESSION = 50
const MAX_QUIET_HOURS_OVERRIDES_PER_HOUR = 3
const QUIET_HOURS_OVERRIDE_WINDOW_MS = 60 * 60 * 1000
const MAX_HANDLED_EVENT_WAKE_DELIVERIES = 200
const QUIET_HOURS_FLUSH_BUFFER_MS = 1_000
const MAX_QUIET_HOURS_FLUSH_DELAY_MS = 24 * 60 * 60 * 1000

export type PaEventSubscriptionOutcome = NonNullable<PaEventSubscriptionReceipt['lastOutcome']>

export type PaEventSubscriptionPersistedState = {
  notifyDuringQuietHours: boolean
  receipt: PaEventSubscriptionReceipt
}

type DbServiceLike = {
  getDb(): DbOrTx
  withWriteTx<T>(fn: (tx: DbOrTx) => T): T
}

function isDbServiceLike(value: DbServiceLike | DbOrTx): value is DbServiceLike {
  return (
    typeof (value as Partial<DbServiceLike>).withWriteTx === 'function' &&
    typeof (value as Partial<DbServiceLike>).getDb === 'function'
  )
}

export type BufferedQuietHoursItem = QuietHoursBriefItem & { sessionId: string }

export type QuietHoursBriefRecord = {
  id: string
  sessionId: string
  createdAt: number
  items: QuietHoursBriefItem[]
  pendingTargets?: string[]
}

const overrideTimestamps = new Map<string, number[]>()
const quietHoursFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()

function msUntilQuietHoursEnd(quietHours: PaQuietHours, nowMs: number): number | null {
  if (!quietHours.enabled || quietHours.start === quietHours.end) return null
  const [hourStr, minStr] = quietHours.end.split(':')
  const endHour = Number(hourStr)
  const endMin = Number(minStr)
  if (
    !Number.isInteger(endHour) ||
    !Number.isInteger(endMin) ||
    endHour < 0 ||
    endHour > 23 ||
    endMin < 0 ||
    endMin > 59
  ) {
    return null
  }
  const target = new Date(nowMs)
  target.setHours(endHour, endMin, 0, 0)
  if (target.getTime() <= nowMs) {
    target.setDate(target.getDate() + 1)
    target.setHours(endHour, endMin, 0, 0)
  }
  const delta = target.getTime() - nowMs + QUIET_HOURS_FLUSH_BUFFER_MS
  return Math.min(Math.max(delta, QUIET_HOURS_FLUSH_BUFFER_MS), MAX_QUIET_HOURS_FLUSH_DELAY_MS)
}

/** Schedule a single auto-flush timer per session for the next local quietHours.end boundary. */
export function scheduleQuietHoursFlush(
  sessionId: string,
  quietHours: PaQuietHours,
  onFlush: () => void,
  nowMs = Date.now()
): void {
  const existing = quietHoursFlushTimers.get(sessionId)
  if (existing) {
    clearTimeout(existing)
    quietHoursFlushTimers.delete(sessionId)
  }
  const delayMs = msUntilQuietHoursEnd(quietHours, nowMs)
  if (delayMs === null) return
  const timer = setTimeout(() => {
    if (quietHoursFlushTimers.get(sessionId) === timer) {
      quietHoursFlushTimers.delete(sessionId)
    }
    onFlush()
  }, delayMs)
  timer.unref?.()
  quietHoursFlushTimers.set(sessionId, timer)
}

export function cancelQuietHoursFlushTimer(sessionId: string): void {
  const existing = quietHoursFlushTimers.get(sessionId)
  if (existing) {
    clearTimeout(existing)
    quietHoursFlushTimers.delete(sessionId)
  }
}

export function listArmedQuietHoursTimerSessionIds(): string[] {
  return [...quietHoursFlushTimers.keys()]
}

export function clearQuietHoursFlushTimersForTest(): void {
  for (const timer of quietHoursFlushTimers.values()) {
    clearTimeout(timer)
  }
  quietHoursFlushTimers.clear()
}

function formatLocalTime(nowMs: number, timeZone?: string): string {
  const baseOptions: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hour12: false }
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-GB', timeZone ? { ...baseOptions, timeZone } : baseOptions)
  } catch {
    formatter = new Intl.DateTimeFormat('en-GB', baseOptions)
  }
  const formatted = formatter.format(new Date(nowMs))
  return formatted.startsWith('24:') ? `00:${formatted.slice(3)}` : formatted
}

export function isWithinQuietHours(quietHours: PaQuietHours, nowMs: number, timeZone?: string): boolean {
  if (!quietHours.enabled || quietHours.start === quietHours.end) return false
  const local = formatLocalTime(nowMs, timeZone)
  if (quietHours.start > quietHours.end) {
    return local >= quietHours.start || local < quietHours.end
  }
  return local >= quietHours.start && local < quietHours.end
}

/** Anti-spam guard: at most 3 immediate quiet-hours override alerts per rolling hour per source. */
export function allowQuietHoursOverride(sourceKey: string, nowMs = Date.now()): boolean {
  const existing = overrideTimestamps.get(sourceKey) ?? []
  const recent = existing.filter((ts) => ts <= nowMs && nowMs - ts < QUIET_HOURS_OVERRIDE_WINDOW_MS)
  if (recent.length >= MAX_QUIET_HOURS_OVERRIDES_PER_HOUR) {
    overrideTimestamps.set(sourceKey, recent)
    return false
  }
  recent.push(nowMs)
  overrideTimestamps.set(sourceKey, recent)
  return true
}

export function resetQuietHoursOverridesForTest(): void {
  overrideTimestamps.clear()
  clearQuietHoursFlushTimersForTest()
}

function parseBriefAttachments(raw: unknown): WorkArtifact[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const attachments: WorkArtifact[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    if (
      typeof obj.fileEntryId !== 'string' ||
      !obj.fileEntryId ||
      typeof obj.name !== 'string' ||
      !obj.name ||
      typeof obj.mediaType !== 'string' ||
      !obj.mediaType
    ) {
      continue
    }
    attachments.push({
      fileEntryId: obj.fileEntryId,
      name: obj.name,
      mediaType: obj.mediaType,
      ...(typeof obj.position === 'number' && Number.isFinite(obj.position) ? { position: obj.position } : {})
    })
  }
  return attachments.length > 0 ? attachments : undefined
}

function parseBriefItem(raw: unknown): QuietHoursBriefItem | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  if (typeof item.id !== 'string' || !item.id || typeof item.text !== 'string' || typeof item.createdAt !== 'number') {
    return null
  }
  const attachments = parseBriefAttachments(item.attachments)
  return {
    id: item.id,
    ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
    text: item.text,
    ...(typeof item.workspaceId === 'string' && item.workspaceId ? { workspaceId: item.workspaceId } : {}),
    ...(attachments ? { attachments } : {}),
    createdAt: item.createdAt
  }
}

function readBufferTx(tx: DbOrTx): BufferedQuietHoursItem[] {
  const row = tx
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, PA_QUIET_HOURS_BUFFER_KEY))
    .get()
  if (!Array.isArray(row?.value)) return []
  return row.value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || typeof (entry as Record<string, unknown>).sessionId !== 'string') {
      return []
    }
    const parsed = parseBriefItem(entry)
    return parsed ? [{ ...parsed, sessionId: (entry as Record<string, unknown>).sessionId as string }] : []
  })
}

function parseStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
}

function readChannelAllowlistFromConfig(config: unknown): string[] {
  if (!config || typeof config !== 'object') return []
  const record = config as Record<string, unknown>
  const chatIds = parseStringList(record.allowed_chat_ids)
  if (chatIds.length > 0) return chatIds
  return parseStringList(record.allowed_channel_ids)
}

function resolvePendingBriefChannelTargetsTx(tx: DbOrTx, sessionId: string): string[] {
  const globalRow = tx
    .select({ agentId: personalAssistantTable.agentId })
    .from(personalAssistantTable)
    .where(eq(personalAssistantTable.mainSessionId, sessionId))
    .get()
  if (!globalRow?.agentId) return []
  const channels = tx
    .select({ id: agentChannelTable.id, config: agentChannelTable.config })
    .from(agentChannelTable)
    .where(and(eq(agentChannelTable.agentId, globalRow.agentId), eq(agentChannelTable.isActive, true)))
    .all()
  const targets = new Set<string>()
  for (const channel of channels) {
    for (const chatId of readChannelAllowlistFromConfig(channel.config)) {
      targets.add(`${channel.id}:${chatId}`)
    }
  }
  return [...targets]
}

function readBriefsTx(tx: DbOrTx): QuietHoursBriefRecord[] {
  const row = tx
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, PA_QUIET_HOURS_BRIEFS_KEY))
    .get()
  if (!Array.isArray(row?.value)) return []
  return row.value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const record = entry as Record<string, unknown>
    if (
      typeof record.id !== 'string' ||
      !record.id ||
      typeof record.sessionId !== 'string' ||
      typeof record.createdAt !== 'number' ||
      !Array.isArray(record.items)
    ) {
      return []
    }
    const items = record.items.flatMap((item) => {
      const parsed = parseBriefItem(item)
      return parsed ? [parsed] : []
    })
    const pendingTargets = parseStringList(record.pendingTargets)
    return items.length > 0
      ? [
          {
            id: record.id,
            sessionId: record.sessionId,
            createdAt: record.createdAt,
            items,
            ...(pendingTargets.length > 0 && { pendingTargets })
          }
        ]
      : []
  })
}

function writeAppStateTx(tx: DbOrTx, key: string, value: unknown, nowMs: number): void {
  tx.insert(appStateTable)
    .values({ key, value, createdAt: nowMs, updatedAt: nowMs })
    .onConflictDoUpdate({ target: appStateTable.key, set: { value, updatedAt: nowMs } })
    .run()
}

export function hasBufferedQuietHoursItemsTx(tx: DbOrTx, sessionId: string): boolean {
  return readBufferTx(tx).some((item) => item.sessionId === sessionId)
}

export function listBufferedQuietHoursSessionIdsTx(tx: DbOrTx): string[] {
  return [...new Set(readBufferTx(tx).map((item) => item.sessionId))]
}

export function readPendingQuietHoursBriefTargetsTx(tx: DbOrTx, sessionId: string): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const brief of readBriefsTx(tx)) {
    if (brief.sessionId === sessionId && brief.pendingTargets?.length) {
      map.set(brief.id, new Set(brief.pendingTargets))
    }
  }
  return map
}

export function markQuietHoursBriefTargetDelivered(
  dbService: DbServiceLike | DbOrTx,
  briefId: string,
  targetKey: string,
  nowMs = Date.now()
): void {
  const apply = (tx: DbOrTx) => {
    const briefs = readBriefsTx(tx)
    let changed = false
    const updated = briefs.map((brief) => {
      if (brief.id !== briefId || !brief.pendingTargets?.includes(targetKey)) return brief
      changed = true
      const remaining = brief.pendingTargets.filter((target) => target !== targetKey)
      const { pendingTargets: _ignored, ...rest } = brief
      return remaining.length > 0 ? { ...rest, pendingTargets: remaining } : rest
    })
    if (changed) {
      writeAppStateTx(tx, PA_QUIET_HOURS_BRIEFS_KEY, updated, nowMs)
    }
  }
  if (isDbServiceLike(dbService)) {
    dbService.withWriteTx(apply)
  } else {
    apply(dbService)
  }
}

export function bufferQuietHoursItemTx(tx: DbOrTx, sessionId: string, item: QuietHoursBriefItem): void {
  const buffer = readBufferTx(tx)
  if (buffer.some((existing) => existing.sessionId === sessionId && existing.id === item.id)) return
  const attachments = parseBriefAttachments(item.attachments)
  const entry: BufferedQuietHoursItem = {
    id: item.id,
    ...(item.title ? { title: item.title } : {}),
    text: item.text,
    ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
    ...(attachments ? { attachments } : {}),
    createdAt: item.createdAt,
    sessionId
  }
  buffer.push(entry)
  writeAppStateTx(tx, PA_QUIET_HOURS_BUFFER_KEY, buffer, item.createdAt)
}

export function flushQuietHoursBriefsTx(
  tx: DbOrTx,
  sessionId: string,
  quietHours: PaQuietHours,
  nowMs = Date.now(),
  timeZone?: string
): boolean {
  if (quietHours.enabled && isWithinQuietHours(quietHours, nowMs, timeZone)) return false
  const buffer = readBufferTx(tx)
  const matched: QuietHoursBriefItem[] = []
  const remaining: BufferedQuietHoursItem[] = []
  for (const entry of buffer) {
    if (entry.sessionId === sessionId) {
      const { sessionId: _ignored, ...item } = entry
      matched.push(item)
    } else {
      remaining.push(entry)
    }
  }
  if (matched.length === 0) return false
  matched.sort((a, b) => a.createdAt - b.createdAt)
  writeAppStateTx(tx, PA_QUIET_HOURS_BUFFER_KEY, remaining, nowMs)
  const pendingTargets = resolvePendingBriefChannelTargetsTx(tx, sessionId)
  const briefs = readBriefsTx(tx)
  briefs.push({
    id: uuidv7(),
    sessionId,
    createdAt: nowMs,
    items: matched,
    ...(pendingTargets.length > 0 && { pendingTargets })
  })
  const countsBySession = new Map<string, number>()
  const retained: QuietHoursBriefRecord[] = []
  for (let i = briefs.length - 1; i >= 0; i -= 1) {
    const record = briefs[i]
    const seen = countsBySession.get(record.sessionId) ?? 0
    if (seen >= MAX_QUIET_HOURS_BRIEFS_PER_SESSION) continue
    countsBySession.set(record.sessionId, seen + 1)
    retained.push(record)
  }
  retained.reverse()
  writeAppStateTx(tx, PA_QUIET_HOURS_BRIEFS_KEY, retained, nowMs)
  return true
}

function formatBriefSummary(items: readonly QuietHoursBriefItem[]): string {
  return items.map((item) => (item.title ? `${item.title}: ${item.text}` : item.text)).join('\n')
}

export function listQuietHoursBriefEntriesTx(
  tx: DbOrTx,
  sessionId: string,
  coordinatorWorkspaceId?: string
): AssistantEntry[] {
  return readBriefsTx(tx).flatMap((brief) => {
    if (brief.sessionId !== sessionId) return []
    const items =
      coordinatorWorkspaceId === undefined
        ? brief.items
        : brief.items.filter((item) => item.workspaceId === undefined || item.workspaceId === coordinatorWorkspaceId)
    if (items.length === 0) return []
    const seenFileIds = new Set<string>()
    const attachments: WorkArtifact[] = []
    for (const item of items) {
      for (const file of item.attachments ?? []) {
        if (seenFileIds.has(file.fileEntryId)) continue
        seenFileIds.add(file.fileEntryId)
        attachments.push(file)
      }
    }
    return [
      {
        id: brief.id,
        kind: 'notice' as const,
        text: formatBriefSummary(items),
        createdAt: brief.createdAt,
        attachments,
        ...(coordinatorWorkspaceId && { workspaceId: coordinatorWorkspaceId }),
        briefItems: items
      }
    ]
  })
}

const VALID_EVENT_OUTCOMES = new Set<PaEventSubscriptionOutcome>(['notified', 'quiet_hours', 'no_change', 'failed'])

export function createDefaultPaEventSubscriptionReceipt(): PaEventSubscriptionReceipt {
  return { notifiedCount: 0, quietHoursCount: 0, suppressedCount: 0 }
}

export function createDefaultPaEventSubscriptionState(): PaEventSubscriptionPersistedState {
  return {
    notifyDuringQuietHours: false,
    receipt: createDefaultPaEventSubscriptionReceipt()
  }
}

function parseNonNegativeInt(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 0
}

function parseEventSubscriptionReceipt(raw: unknown): PaEventSubscriptionReceipt {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultPaEventSubscriptionReceipt()
  }
  const obj = raw as Record<string, unknown>
  const lastTriggeredAt =
    typeof obj.lastTriggeredAt === 'number' && Number.isFinite(obj.lastTriggeredAt) ? obj.lastTriggeredAt : undefined
  const lastOutcome =
    typeof obj.lastOutcome === 'string' && VALID_EVENT_OUTCOMES.has(obj.lastOutcome as PaEventSubscriptionOutcome)
      ? (obj.lastOutcome as PaEventSubscriptionOutcome)
      : undefined
  return {
    ...(lastTriggeredAt !== undefined ? { lastTriggeredAt } : {}),
    ...(lastOutcome !== undefined ? { lastOutcome } : {}),
    notifiedCount: parseNonNegativeInt(obj.notifiedCount),
    quietHoursCount: parseNonNegativeInt(obj.quietHoursCount),
    suppressedCount: parseNonNegativeInt(obj.suppressedCount)
  }
}

type PaMcpEventsPersistedState = {
  subscriptions: Record<string, PaEventSubscriptionPersistedState>
  handledDeliveries: string[]
}

function appendHandledDeliveryId(existing: readonly string[], deliveryId: string): string[] {
  if (!deliveryId) return existing.slice(-MAX_HANDLED_EVENT_WAKE_DELIVERIES)
  const next = existing.filter((id) => id !== deliveryId)
  next.push(deliveryId)
  return next.slice(-MAX_HANDLED_EVENT_WAKE_DELIVERIES)
}

function readPaMcpEventsStateTx(tx: DbOrTx): PaMcpEventsPersistedState {
  const row = tx
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, PA_MCP_EVENTS_STATE_KEY))
    .get()
  if (!row?.value || typeof row.value !== 'object' || Array.isArray(row.value)) {
    return { subscriptions: {}, handledDeliveries: [] }
  }
  const payload = row.value as Record<string, unknown>
  const subscriptions: Record<string, PaEventSubscriptionPersistedState> = {}
  const subscriptionsRaw = payload.subscriptions
  if (subscriptionsRaw && typeof subscriptionsRaw === 'object' && !Array.isArray(subscriptionsRaw)) {
    for (const [id, entry] of Object.entries(subscriptionsRaw as Record<string, unknown>)) {
      if (!id || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const record = entry as Record<string, unknown>
      subscriptions[id] = {
        notifyDuringQuietHours: record.notifyDuringQuietHours === true,
        receipt: parseEventSubscriptionReceipt(record.receipt)
      }
    }
  }
  const handledDeliveries: string[] = []
  if (Array.isArray(payload.handledDeliveries)) {
    const seen = new Set<string>()
    for (const id of payload.handledDeliveries) {
      if (typeof id === 'string' && id && !seen.has(id)) {
        seen.add(id)
        handledDeliveries.push(id)
      }
    }
  }
  return {
    subscriptions,
    handledDeliveries: handledDeliveries.slice(-MAX_HANDLED_EVENT_WAKE_DELIVERIES)
  }
}

function writePaMcpEventsStateTx(tx: DbOrTx, state: PaMcpEventsPersistedState, nowMs: number): void {
  const handledDeliveries = state.handledDeliveries.slice(-MAX_HANDLED_EVENT_WAKE_DELIVERIES)
  writeAppStateTx(
    tx,
    PA_MCP_EVENTS_STATE_KEY,
    {
      subscriptions: state.subscriptions,
      ...(handledDeliveries.length > 0 ? { handledDeliveries } : {})
    },
    nowMs
  )
}

export function hasHandledEventWakeDeliveryTx(tx: DbOrTx, deliveryId: string): boolean {
  if (!deliveryId) return false
  return readPaMcpEventsStateTx(tx).handledDeliveries.includes(deliveryId)
}

export function hasHandledEventWakeDelivery(db: DbServiceLike | DbOrTx, deliveryId: string): boolean {
  if (!deliveryId) return false
  const reader = isDbServiceLike(db) ? db.getDb() : db
  return hasHandledEventWakeDeliveryTx(reader, deliveryId)
}

export function notifyPaEventSubscriptionsChanged(subscriptionId?: string): void {
  notifyDataApiDataChange([
    {
      endpoint: '/pa/event-subscriptions',
      kind: 'membership',
      ...(subscriptionId ? { entityIds: [subscriptionId] } : {})
    }
  ])
}

export function getAllPaEventSubscriptionStates(
  db: DbServiceLike | DbOrTx = application.get('DbService')
): Record<string, PaEventSubscriptionPersistedState> {
  const reader = isDbServiceLike(db) ? db.getDb() : db
  return readPaMcpEventsStateTx(reader).subscriptions
}

export function getPaEventSubscriptionState(
  db: DbServiceLike | DbOrTx,
  subscriptionId: string
): PaEventSubscriptionPersistedState {
  const all = getAllPaEventSubscriptionStates(db)
  return all[subscriptionId] ?? createDefaultPaEventSubscriptionState()
}

export function setPaEventSubscriptionNotifyDuringQuietHours(
  db: DbServiceLike,
  subscriptionId: string,
  notifyDuringQuietHours: boolean,
  nowMs = Date.now()
): PaEventSubscriptionPersistedState {
  const next = db.withWriteTx((tx) => {
    const state = readPaMcpEventsStateTx(tx)
    const current = state.subscriptions[subscriptionId] ?? createDefaultPaEventSubscriptionState()
    const updated: PaEventSubscriptionPersistedState = {
      notifyDuringQuietHours,
      receipt: current.receipt
    }
    state.subscriptions[subscriptionId] = updated
    writePaMcpEventsStateTx(tx, state, nowMs)
    return updated
  })
  notifyPaEventSubscriptionsChanged(subscriptionId)
  return next
}

export function recordPaEventSubscriptionReceiptTx(
  tx: DbOrTx,
  subscriptionId: string,
  outcome: PaEventSubscriptionOutcome,
  nowMs = Date.now(),
  deliveryId?: string
): PaEventSubscriptionPersistedState {
  const state = readPaMcpEventsStateTx(tx)
  const current = state.subscriptions[subscriptionId] ?? createDefaultPaEventSubscriptionState()
  const nextReceipt: PaEventSubscriptionReceipt = {
    lastTriggeredAt: nowMs,
    lastOutcome: outcome,
    notifiedCount: current.receipt.notifiedCount + (outcome === 'notified' ? 1 : 0),
    quietHoursCount: current.receipt.quietHoursCount + (outcome === 'quiet_hours' ? 1 : 0),
    suppressedCount: current.receipt.suppressedCount + (outcome === 'no_change' || outcome === 'failed' ? 1 : 0)
  }
  const updated: PaEventSubscriptionPersistedState = {
    notifyDuringQuietHours: current.notifyDuringQuietHours,
    receipt: nextReceipt
  }
  state.subscriptions[subscriptionId] = updated
  if (deliveryId) {
    state.handledDeliveries = appendHandledDeliveryId(state.handledDeliveries, deliveryId)
  }
  writePaMcpEventsStateTx(tx, state, nowMs)
  return updated
}

export function recordPaEventSubscriptionReceipt(
  db: DbServiceLike,
  subscriptionId: string,
  outcome: PaEventSubscriptionOutcome,
  nowMs = Date.now(),
  deliveryId?: string
): PaEventSubscriptionPersistedState {
  const next = db.withWriteTx((tx) =>
    recordPaEventSubscriptionReceiptTx(tx, subscriptionId, outcome, nowMs, deliveryId)
  )
  notifyPaEventSubscriptionsChanged(subscriptionId)
  return next
}

export function deletePaEventSubscriptionStateTx(tx: DbOrTx, subscriptionId: string, nowMs = Date.now()): boolean {
  const state = readPaMcpEventsStateTx(tx)
  if (!Object.hasOwn(state.subscriptions, subscriptionId)) return false
  delete state.subscriptions[subscriptionId]
  writePaMcpEventsStateTx(tx, state, nowMs)
  return true
}

export function deletePaEventSubscriptionState(db: DbServiceLike, subscriptionId: string, nowMs = Date.now()): boolean {
  const deleted = db.withWriteTx((tx) => deletePaEventSubscriptionStateTx(tx, subscriptionId, nowMs))
  notifyPaEventSubscriptionsChanged(subscriptionId)
  return deleted
}
