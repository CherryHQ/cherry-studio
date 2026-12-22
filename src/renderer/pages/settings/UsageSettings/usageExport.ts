import dayjs from 'dayjs'
import type { TFunction } from 'i18next'

import { dataApiService } from '@renderer/data/DataApiService'
import { ipcApi } from '@renderer/ipc'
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

import { displayModelId, getGenerationTokensPerSecond } from './usageAnalytics'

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

export async function exportUsageRecords({
  format,
  query,
  t,
  getProviderInfo,
  isCherryCloudModelFree
}: ExportUsageRecordsOptions): Promise<ExportUsageRecordsResult> {
  const entries = await fetchAllUsageEntries(query)
  if (entries.length === 0) {
    return { savedPath: null, count: 0 }
  }

  const hasUnresolvedCherryCloud = entries.some(
    (entry) =>
      entry.costSource !== 'provider' &&
      entry.pricingSnapshot?.isFreeQuota === undefined &&
      entry.providerId !== null &&
      isManagedCherryCloudModel(entry.providerId)
  )
  let resolvedClassifier = isCherryCloudModelFree
  if (hasUnresolvedCherryCloud) {
    const needsReceiptLookup =
      !resolvedClassifier ||
      entries.some(
        (entry) =>
          entry.costSource !== 'provider' &&
          entry.pricingSnapshot?.isFreeQuota === undefined &&
          entry.providerId !== null &&
          isManagedCherryCloudModel(entry.providerId) &&
          entry.modelId !== null &&
          resolvedClassifier?.(entry.modelId as UniqueModelId) === undefined
      )
    if (needsReceiptLookup) {
      try {
        const receipt = await ipcApi.request('cherry_cloud.account.get')
        const receiptClassifier = createCherryCloudModelFreeClassifier(receipt)
        const baseClassifier = resolvedClassifier
        resolvedClassifier = (uniqueModelId) => baseClassifier?.(uniqueModelId) ?? receiptClassifier(uniqueModelId)
      } catch {
        // Keep export usable when account receipt lookup is unavailable.
      }
    }
  }

  const { headers, rows } = buildUsageExportRows(entries, {
    t,
    getProviderInfo,
    isCherryCloudModelFree: resolvedClassifier
  })
  const timestamp = dayjs().format('YYYY-MM-DD_HHmmss')

  if (format === 'csv') {
    const fileName = `cherry-usage-${timestamp}.csv`
    const csv = formatUsageExportCsv(headers, rows)
    const savedPath = await ipcApi.request('file.save', {
      name: fileName,
      content: csv,
      filters: [{ name: t('settings.usage.export.csvFilter'), extensions: ['csv'] }]
    })
    return { savedPath, count: entries.length }
  }

  // Load xlsx on demand (~0.6 MB) to keep it out of the window's initial bundle.
  const XLSX = await import('@e965/xlsx')
  const sheetData: UsageExportCell[][] = [headers, ...rows]
  const worksheet = XLSX.utils.aoa_to_sheet(sheetData)
  worksheet['!cols'] = headers.map((_, colIndex) => {
    const maxWidth = sheetData.reduce((best, row) => Math.max(best, getDisplayWidth(row[colIndex] ?? null)), 0)
    return { wch: Math.min(Math.max(maxWidth + 2, 10), 48) }
  })

  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, worksheet, sanitizeSheetName(t('settings.usage.explore.entries')))

  const buffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })
  const uint8Array = new Uint8Array(buffer)
  const fileName = `cherry-usage-${timestamp}.xlsx`
  const savedPath = await ipcApi.request('file.save', {
    name: fileName,
    content: uint8Array,
    filters: [{ name: t('settings.usage.export.excelFilter'), extensions: ['xlsx'] }]
  })

  return { savedPath, count: entries.length }
}
