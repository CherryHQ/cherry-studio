import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'

import { appStateTable } from '@data/db/schemas/appState'
import type { DbOrTx } from '@data/db/types'
import type { PaQuietHours } from '@shared/data/api/schemas/paSettings'
import type { AssistantEntry, QuietHoursBriefItem } from '@shared/data/api/schemas/personalAssistant'

export const PA_QUIET_HOURS_BUFFER_KEY = 'pa.quiet_hours.buffer'
export const PA_QUIET_HOURS_BRIEFS_KEY = 'pa.quiet_hours.briefs'

const MAX_QUIET_HOURS_BRIEFS = 20
const MAX_QUIET_HOURS_OVERRIDES_PER_HOUR = 3
const QUIET_HOURS_OVERRIDE_WINDOW_MS = 60 * 60 * 1000

export type BufferedQuietHoursItem = QuietHoursBriefItem & { sessionId: string }

export type QuietHoursBriefRecord = {
  id: string
  sessionId: string
  createdAt: number
  items: QuietHoursBriefItem[]
}

const overrideTimestamps = new Map<string, number[]>()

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
