import dayjs from 'dayjs'
import type { TFunction } from 'i18next'

import { dataApiService } from '@renderer/data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import { getGenerationTokensPerSecond } from '@renderer/utils/generationSpeed'
import { AI_USAGE_RECORD_MAX_LIMIT, type AiUsageRecordListQueryParams } from '@shared/data/api/schemas/aiUsageRecords'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import {
  type AiUsageRecordEntry,
  type AiUsageRecordEntryKind,
  type AiUsageRecordModality,
  getAiUsageRecordTotalTokens
} from '@shared/data/types/aiUsageRecord'
import type { UniqueModelId } from '@shared/data/types/model'
import type { CherryCloudAccountReceipt } from '@shared/ipc/schemas/cherryCloud'
import { isFreeUsageRecord } from '@shared/utils/usagePricing'

import { displayModelId } from './usageAnalytics'

// Matches FILE_IPC_MAX_SAVE_CHUNK_BYTES in @shared/ipc/schemas/file without pulling zod into the renderer bundle.
const MAX_SAVE_CHUNK_BYTES = 4 * 1024 * 1024

export type UsageExportFormat = 'xlsx' | 'csv'
export type UsageExportCell = string | number | null

const MODALITY_LABEL_KEYS = {
  language: 'common.language',
  embedding: 'models.type.embedding',
  image: 'models.type.image',
  rerank: 'models.type.rerank'
} as const satisfies Record<AiUsageRecordModality, string>

const RECORD_TYPE_LABEL_KEYS = {
  invocation: 'settings.usage.export.recordTypeInvocation',
  'legacy-aggregate': 'settings.usage.export.recordTypeLegacyAggregate',
  'local-turn': 'settings.usage.export.recordTypeLocalTurn'
} as const satisfies Record<AiUsageRecordEntryKind, string>

export function createCherryCloudModelFreeClassifier(
  receipt: CherryCloudAccountReceipt | undefined
): (uniqueModelId: UniqueModelId) => boolean | undefined {
  return (uniqueModelId) => {
    const modelsFact = receipt?.models
    if (!modelsFact || modelsFact.freshness === 'unknown') return undefined
    if (modelsFact.value.freeModelIds.includes(uniqueModelId)) return true
    if (
      modelsFact.value.entitledModelIds.includes(uniqueModelId) ||
      modelsFact.value.catalogModelIds?.includes(uniqueModelId)
    ) {
      return false
    }
    return undefined
  }
}

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/
const EXCEL_SHEET_INVALID_CHARS_RE = /[\\/?*[\]:]/g

export interface BuildUsageExportRowsOptions {
  t: TFunction
  getProviderInfo: (id: string, snapshotName?: string | null) => { id: string; name: string }
  isCherryCloudModelFree?: (uniqueModelId: UniqueModelId) => boolean | undefined
}

export interface ExportUsageRecordsOptions extends BuildUsageExportRowsOptions {
  format: UsageExportFormat
  query: Omit<AiUsageRecordListQueryParams, 'cursor' | 'limit'>
}

export interface ExportUsageRecordsResult {
  savedPath: string | null
  count: number
}

function getDisplayWidth(value: UsageExportCell): number {
  if (value === null || value === undefined) return 0
  const text = String(value)
  let width = 0
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0xff ? 2 : 1
  }
  return width
}

function sanitizeSheetName(name: string): string {
  const cleaned = name.replace(EXCEL_SHEET_INVALID_CHARS_RE, ' ').trim().slice(0, 31)
  return cleaned || 'Usage'
}

function escapeCsvCell(value: UsageExportCell): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : ''
  }
  const safeText = FORMULA_PREFIX_RE.test(value) ? `'${value}` : value
  if (/[",\r\n]/.test(safeText)) {
    return `"${safeText.replace(/"/g, '""')}"`
  }
  return safeText
}

export function buildUsageExportRows(
  entries: AiUsageRecordEntry[],
  { t, getProviderInfo, isCherryCloudModelFree }: BuildUsageExportRowsOptions
): { headers: string[]; rows: UsageExportCell[][] } {
  const headers = [
    t('settings.usage.table.date'),
    t('settings.usage.export.recordType'),
    t('settings.usage.table.model'),
    t('settings.usage.groupBy.provider'),
    t('settings.usage.table.source'),
    t('settings.usage.local.inputTokens'),
    t('settings.usage.local.outputTokens'),
    t('settings.usage.export.cacheReadTokens'),
    t('settings.usage.export.cacheWriteTokens'),
    t('settings.usage.local.totalTokens'),
    t('settings.usage.table.cost'),
    t('settings.usage.currency'),
    t('settings.usage.export.costSource'),
    t('settings.usage.export.ttftMs'),
    t('settings.usage.export.tps')
  ]

  const rows: UsageExportCell[][] = entries.map((entry) => {
    const modelName = entry.modelName || displayModelId(entry.modelId) || ''
    const providerName = getProviderInfo(entry.providerId ?? '', entry.providerName).name || ''
    const sourceName = entry.sourceId ? entry.sourceName || entry.sourceId : t(MODALITY_LABEL_KEYS[entry.modality])
    const totalTokens = getAiUsageRecordTotalTokens(entry)
    const tps = getGenerationTokensPerSecond(entry)
    const isFree = isFreeUsageRecord(entry, { isCherryCloudModelFree })
    const hasCost = entry.cost !== null && entry.cost !== undefined
    const costValue = isFree ? 0 : hasCost ? entry.cost : null
    const costNote = isFree
      ? t('settings.usage.table.free')
      : hasCost
        ? entry.costSource === 'computed'
          ? t('settings.usage.table.localEstimate')
          : t('settings.usage.export.providerCost')
        : t('settings.usage.table.unpriced')

    return [
      dayjs(entry.createdAt).format('YYYY-MM-DD HH:mm:ss'),
      t(RECORD_TYPE_LABEL_KEYS[entry.recordKind]),
      modelName,
      providerName,
      sourceName,
      entry.inputTokens,
      entry.outputTokens,
      entry.cacheReadTokens,
      entry.cacheWriteTokens,
      totalTokens,
      costValue,
      entry.costCurrency ?? '',
      costNote,
      entry.timeFirstTokenMs,
      tps !== undefined ? Math.round(tps) : null
    ]
  })

  return { headers, rows }
}

export function formatUsageExportCsv(headers: string[], rows: UsageExportCell[][]): string {
  const lines = [headers, ...rows].map((row) => row.map(escapeCsvCell).join(','))
  // UTF-8 BOM ensures Excel/Numbers detect Chinese headers and values correctly.
  return `\uFEFF${lines.join('\r\n')}`
}

export async function fetchAllUsageEntries(
  query: Omit<AiUsageRecordListQueryParams, 'cursor' | 'limit'>
): Promise<AiUsageRecordEntry[]> {
  const entries: AiUsageRecordEntry[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined

  while (true) {
    const page = await dataApiService.get('/ai-usage-records', {
      query: {
        ...query,
        limit: AI_USAGE_RECORD_MAX_LIMIT,
        ...(cursor ? { cursor } : {})
      }
    })
    entries.push(...page.items)
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
      break
    }
    seenCursors.add(page.nextCursor)
    cursor = page.nextCursor
  }

  return entries
}

interface ExportClassifierState {
  receiptLookedUp: boolean
  synced: boolean
}

async function resolveExportCherryCloudClassifier(
  entries: AiUsageRecordEntry[],
  currentClassifier: ((uniqueModelId: UniqueModelId) => boolean | undefined) | undefined,
  state: ExportClassifierState
): Promise<((uniqueModelId: UniqueModelId) => boolean | undefined) | undefined> {
  if (state.receiptLookedUp) return currentClassifier
  const needsReceiptLookup = entries.some(
    (entry) =>
      entry.costSource !== 'provider' &&
      entry.pricingSnapshot?.isFreeQuota === undefined &&
      entry.providerId !== null &&
      isManagedCherryCloudModel(entry.providerId) &&
      (entry.modelId === null || currentClassifier?.(entry.modelId as UniqueModelId) === undefined)
  )
  if (!needsReceiptLookup) return currentClassifier
  state.receiptLookedUp = true
  try {
    let receipt = await ipcApi.request('cherry_cloud.account.get')
    if ((!receipt?.models || receipt.models.freshness === 'unknown') && !state.synced) {
      state.synced = true
      await ipcApi.request('cherry_cloud.models.sync')
      receipt = await ipcApi.request('cherry_cloud.account.get')
    }
    const receiptClassifier = createCherryCloudModelFreeClassifier(receipt)
    const baseClassifier = currentClassifier
    return (uniqueModelId) => baseClassifier?.(uniqueModelId) ?? receiptClassifier(uniqueModelId)
  } catch {
    // Keep export usable when account receipt lookup or catalog sync is unavailable.
    return currentClassifier
  }
}

async function writeChunks(streamId: string, bytes: Uint8Array): Promise<void> {
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_SAVE_CHUNK_BYTES) {
    await ipcApi.request('file.save_stream.write', {
      streamId,
      chunk: bytes.subarray(offset, offset + MAX_SAVE_CHUNK_BYTES)
    })
  }
}

async function fetchUsagePage(query: Omit<AiUsageRecordListQueryParams, 'cursor' | 'limit'>, cursor?: string) {
  return dataApiService.get('/ai-usage-records', {
    query: {
      ...query,
      limit: AI_USAGE_RECORD_MAX_LIMIT,
      ...(cursor ? { cursor } : {})
    }
  })
}

export async function exportUsageRecords({
  format,
  query,
  t,
  getProviderInfo,
  isCherryCloudModelFree
}: ExportUsageRecordsOptions): Promise<ExportUsageRecordsResult> {
  const firstPage = await fetchUsagePage(query)
  if (firstPage.items.length === 0) {
    return { savedPath: null, count: 0 }
  }

  const timestamp = dayjs().format('YYYY-MM-DD_HHmmss')
  const isCsv = format === 'csv'
  const fileName = `cherry-usage-${timestamp}.${isCsv ? 'csv' : 'xlsx'}`
  const opened = await ipcApi.request('file.save_stream.open', {
    name: fileName,
    filters: [
      {
        name: t(isCsv ? 'settings.usage.export.csvFilter' : 'settings.usage.export.excelFilter'),
        extensions: [isCsv ? 'csv' : 'xlsx']
      }
    ]
  })
  if (!opened) {
    return { savedPath: null, count: 0 }
  }

  const { streamId } = opened
  const classifierState: ExportClassifierState = { receiptLookedUp: false, synced: false }
  let resolvedClassifier = isCherryCloudModelFree

  try {
    if (isCsv) {
      const encoder = new TextEncoder()
      const seenCursors = new Set<string>()
      let page = firstPage
      let count = 0
      let isFirstPage = true

      while (true) {
        resolvedClassifier = await resolveExportCherryCloudClassifier(page.items, resolvedClassifier, classifierState)
        const { headers, rows } = buildUsageExportRows(page.items, {
          t,
          getProviderInfo,
          isCherryCloudModelFree: resolvedClassifier
        })
        if (isFirstPage) {
          await writeChunks(streamId, encoder.encode(formatUsageExportCsv(headers, rows)))
          isFirstPage = false
        } else if (rows.length > 0) {
          const lines = rows.map((row) => row.map(escapeCsvCell).join(','))
          await writeChunks(streamId, encoder.encode(`\r\n${lines.join('\r\n')}`))
        }
        count += page.items.length

        if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
          break
        }
        seenCursors.add(page.nextCursor)
        page = await fetchUsagePage(query, page.nextCursor)
      }

      const savedPath = await ipcApi.request('file.save_stream.finish', { streamId })
      return { savedPath, count }
    }

    const entries = [...firstPage.items]
    const seenCursors = new Set<string>()
    let cursor = firstPage.nextCursor
    while (cursor && !seenCursors.has(cursor)) {
      seenCursors.add(cursor)
      const page = await fetchUsagePage(query, cursor)
      entries.push(...page.items)
      cursor = page.nextCursor
    }

    resolvedClassifier = await resolveExportCherryCloudClassifier(entries, resolvedClassifier, classifierState)
    const { headers, rows } = buildUsageExportRows(entries, {
      t,
      getProviderInfo,
      isCherryCloudModelFree: resolvedClassifier
    })

    // Load xlsx on demand (~0.6 MB) to keep it out of the window's initial bundle.
    const XLSX = await import('@e965/xlsx')
    const sheetData: UsageExportCell[][] = [headers, ...rows]
    const worksheet = XLSX.utils.aoa_to_sheet(sheetData)
    worksheet['!cols'] = headers.map((_, colIndex) => {
      const maxWidth = sheetData.reduce((best, row) => Math.max(best, getDisplayWidth(row[colIndex] ?? null)), 0)
      return { wch: Math.min(Math.max(maxWidth + 2, 10), 48) }
    })

    const workbook = XLSX.utils.book_new()
    const sheetLabel = query.scope === 'local-agent' ? 'settings.usage.local.turns' : 'settings.usage.explore.entries'
    XLSX.utils.book_append_sheet(workbook, worksheet, sanitizeSheetName(t(sheetLabel)))

    const buffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })
    await writeChunks(streamId, new Uint8Array(buffer))

    const savedPath = await ipcApi.request('file.save_stream.finish', { streamId })
    return { savedPath, count: entries.length }
  } catch (error) {
    await ipcApi.request('file.save_stream.abort', { streamId }).catch(() => undefined)
    throw error
  }
}
