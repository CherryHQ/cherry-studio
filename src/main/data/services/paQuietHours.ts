import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { appStateTable } from '@data/db/schemas/appState'
import type { DbOrTx } from '@data/db/types'
import type { PaQuietHours } from '@shared/data/api/schemas/paSettings'
import type {
  AssistantEntry,
  PaEventSubscriptionReceipt,
  QuietHoursBriefItem
} from '@shared/data/api/schemas/personalAssistant'

export const PA_QUIET_HOURS_BUFFER_KEY = 'pa.quiet_hours.buffer'
export const PA_QUIET_HOURS_BRIEFS_KEY = 'pa.quiet_hours.briefs'
export const PA_MCP_EVENTS_STATE_KEY = 'pa.mcp_events.state'

const MAX_QUIET_HOURS_BRIEFS = 20
const MAX_QUIET_HOURS_OVERRIDES_PER_HOUR = 3
const QUIET_HOURS_OVERRIDE_WINDOW_MS = 60 * 60 * 1000
const MAX_HANDLED_EVENT_WAKE_DELIVERIES = 500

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
}

const overrideTimestamps = new Map<string, number[]>()
const handledEventWakeDeliveries = new Set<string>()

export function markEventWakeDeliveryHandled(deliveryId: string): void {
  if (!deliveryId) return
  if (handledEventWakeDeliveries.size >= MAX_HANDLED_EVENT_WAKE_DELIVERIES) {
    const oldest = handledEventWakeDeliveries.values().next().value
    if (oldest !== undefined) handledEventWakeDeliveries.delete(oldest)
  }
  handledEventWakeDeliveries.add(deliveryId)
}

export function consumeHandledEventWakeDelivery(deliveryId: string): boolean {
  return handledEventWakeDeliveries.delete(deliveryId)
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
  handledEventWakeDeliveries.clear()
}

function parseBriefItem(raw: unknown): QuietHoursBriefItem | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  if (typeof item.id !== 'string' || !item.id || typeof item.text !== 'string' || typeof item.createdAt !== 'number') {
    return null
  }
  return {
    id: item.id,
    ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
    text: item.text,
    ...(typeof item.workspaceId === 'string' && item.workspaceId ? { workspaceId: item.workspaceId } : {}),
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
    return items.length > 0 ? [{ id: record.id, sessionId: record.sessionId, createdAt: record.createdAt, items }] : []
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

export function bufferQuietHoursItemTx(tx: DbOrTx, sessionId: string, item: QuietHoursBriefItem): void {
  const buffer = readBufferTx(tx)
  if (buffer.some((existing) => existing.sessionId === sessionId && existing.id === item.id)) return
  const entry: BufferedQuietHoursItem = {
    id: item.id,
    ...(item.title ? { title: item.title } : {}),
    text: item.text,
    ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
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
  const briefs = readBriefsTx(tx)
  briefs.push({ id: uuidv7(), sessionId, createdAt: nowMs, items: matched })
  writeAppStateTx(tx, PA_QUIET_HOURS_BRIEFS_KEY, briefs.slice(-MAX_QUIET_HOURS_BRIEFS), nowMs)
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
    return [
      {
        id: brief.id,
        kind: 'notice' as const,
        text: formatBriefSummary(items),
        createdAt: brief.createdAt,
        attachments: [],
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

function readAllPaEventSubscriptionStatesTx(tx: DbOrTx): Record<string, PaEventSubscriptionPersistedState> {
  const row = tx
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, PA_MCP_EVENTS_STATE_KEY))
    .get()
  if (!row?.value || typeof row.value !== 'object' || Array.isArray(row.value)) return {}
  const subscriptionsRaw = (row.value as Record<string, unknown>).subscriptions
  if (!subscriptionsRaw || typeof subscriptionsRaw !== 'object' || Array.isArray(subscriptionsRaw)) return {}

  const result: Record<string, PaEventSubscriptionPersistedState> = {}
  for (const [id, entry] of Object.entries(subscriptionsRaw as Record<string, unknown>)) {
    if (!id || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    result[id] = {
      notifyDuringQuietHours: record.notifyDuringQuietHours === true,
      receipt: parseEventSubscriptionReceipt(record.receipt)
    }
  }
  return result
}

function writeAllPaEventSubscriptionStatesTx(
  tx: DbOrTx,
  subscriptions: Record<string, PaEventSubscriptionPersistedState>,
  nowMs: number
): void {
  writeAppStateTx(tx, PA_MCP_EVENTS_STATE_KEY, { subscriptions }, nowMs)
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
  return readAllPaEventSubscriptionStatesTx(reader)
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
    const subscriptions = readAllPaEventSubscriptionStatesTx(tx)
    const current = subscriptions[subscriptionId] ?? createDefaultPaEventSubscriptionState()
    const updated: PaEventSubscriptionPersistedState = {
      notifyDuringQuietHours,
      receipt: current.receipt
    }
    subscriptions[subscriptionId] = updated
    writeAllPaEventSubscriptionStatesTx(tx, subscriptions, nowMs)
    return updated
  })
  notifyPaEventSubscriptionsChanged(subscriptionId)
  return next
}

export function recordPaEventSubscriptionReceiptTx(
  tx: DbOrTx,
  subscriptionId: string,
  outcome: PaEventSubscriptionOutcome,
  nowMs = Date.now()
): PaEventSubscriptionPersistedState {
  const subscriptions = readAllPaEventSubscriptionStatesTx(tx)
  const current = subscriptions[subscriptionId] ?? createDefaultPaEventSubscriptionState()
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
  subscriptions[subscriptionId] = updated
  writeAllPaEventSubscriptionStatesTx(tx, subscriptions, nowMs)
  return updated
}

export function recordPaEventSubscriptionReceipt(
  db: DbServiceLike,
  subscriptionId: string,
  outcome: PaEventSubscriptionOutcome,
  nowMs = Date.now()
): PaEventSubscriptionPersistedState {
  const next = db.withWriteTx((tx) => recordPaEventSubscriptionReceiptTx(tx, subscriptionId, outcome, nowMs))
  notifyPaEventSubscriptionsChanged(subscriptionId)
  return next
}

export function deletePaEventSubscriptionStateTx(tx: DbOrTx, subscriptionId: string, nowMs = Date.now()): boolean {
  const subscriptions = readAllPaEventSubscriptionStatesTx(tx)
  if (!Object.hasOwn(subscriptions, subscriptionId)) return false
  delete subscriptions[subscriptionId]
  writeAllPaEventSubscriptionStatesTx(tx, subscriptions, nowMs)
  return true
}

export function deletePaEventSubscriptionState(db: DbServiceLike, subscriptionId: string, nowMs = Date.now()): boolean {
  const deleted = db.withWriteTx((tx) => deletePaEventSubscriptionStateTx(tx, subscriptionId, nowMs))
  notifyPaEventSubscriptionsChanged(subscriptionId)
  return deleted
}
