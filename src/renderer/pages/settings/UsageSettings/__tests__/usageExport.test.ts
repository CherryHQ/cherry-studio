import * as XLSX from '@e965/xlsx'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// @vitest-environment jsdom
import { dataApiService } from '@renderer/data/DataApiService'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { AiUsageRecordEntry } from '@shared/data/types/aiUsageRecord'

import { buildUsageExportRows, exportUsageRecords, fetchAllUsageEntries, formatUsageExportCsv } from '../usageExport'

const baseEntry: AiUsageRecordEntry = {
  id: '019c0800-0000-7000-8000-000000000001',
  requestId: 'request-1',
  recordKind: 'invocation',
  requestCount: 1,
  messageKind: 'chat',
  messageId: 'message-1',
  providerId: 'cherryin',
  providerName: 'CherryIN',
  sourceType: 'agent',
  sourceId: 'local-agent:opencode',
  sourceName: 'OpenCode',
  sourceIcon: '🤖',
  modelId: 'openai:gpt-6.1-sol',
  modelName: 'Openai: GPT-6.1 Sol',
  modality: 'language',
  apiKeyId: 'key-1',
  apiKeyLabel: 'Primary key',
  apiKeyMasked: 'sk-****0001',
  apiKeyAttribution: 'explicit',
  authMethod: null,
  inputTokens: 1200,
  outputTokens: 300,
  totalTokens: 1500,
  reasoningTokens: null,
  noCacheTokens: 1000,
  cacheReadTokens: 200,
  cacheWriteTokens: 50,
  imageCount: null,
  cost: 0.024,
  costCurrency: 'USD',
  costSource: 'computed',
  costBreakdown: null,
  pricingSnapshot: null,
  timeFirstTokenMs: 1200,
  timeCompletionMs: 4200,
  timeThinkingMs: null,
  createdAt: '2026-12-17T11:35:00.000Z'
}

describe('usageExport', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('zh-cn')
  })

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('builds spreadsheet rows with numeric metrics and localized cost notes', () => {
    const entries: AiUsageRecordEntry[] = [
      baseEntry,
      {
        ...baseEntry,
        id: 'free-entry',
        sourceId: null,
        sourceName: null,
        sourceType: null,
        modality: 'language',
        cost: 0.01,
        costSource: 'computed',
        pricingSnapshot: { isFreeQuota: true, currency: 'USD', capturedAt: '2026-12-17T11:35:00.000Z' },
        timeFirstTokenMs: null,
        timeCompletionMs: null
      },
      {
        ...baseEntry,
        id: 'unpriced-entry',
        modelName: null,
        modelId: 'gemini-4-neon',
        cost: null,
        costCurrency: null,
        costSource: null
      }
    ]

    const { headers, rows } = buildUsageExportRows(entries, {
      t: i18n.t.bind(i18n),
      getProviderInfo: (id, snapshotName) => ({ id, name: snapshotName ?? id })
    })

    expect(headers).toHaveLength(15)
    expect(rows).toHaveLength(3)

    // Row 0: numeric cells preserved, computed local estimate, TPS = 300 / ((4200 - 1200) / 1000) = 100
    expect(rows[0]?.[1]).toBe('模型请求')
    expect(rows[0]?.[2]).toBe('Openai: GPT-6.1 Sol')
    expect(rows[0]?.[3]).toBe('CherryIN')
    expect(rows[0]?.[4]).toBe('OpenCode')
    expect(rows[0]?.[5]).toBe(1200)
    expect(rows[0]?.[6]).toBe(300)
    expect(rows[0]?.[7]).toBe(200)
    expect(rows[0]?.[8]).toBe(50)
    expect(rows[0]?.[9]).toBe(1500)
    expect(rows[0]?.[10]).toBe(0.024)
    expect(rows[0]?.[11]).toBe('USD')
    expect(rows[0]?.[12]).toBe('本地估算')
    expect(rows[0]?.[13]).toBe(1200)
    expect(rows[0]?.[14]).toBe(100)

    // Row 1: modality fallback when sourceId is null, free quota sets cost to 0
    expect(rows[1]?.[4]).toBe('语言')
    expect(rows[1]?.[10]).toBe(0)
    expect(rows[1]?.[12]).toBe('免费')
    expect(rows[1]?.[13]).toBeNull()
    expect(rows[1]?.[14]).toBeNull()

    // Row 2: unpriced entry
    expect(rows[2]?.[2]).toBe('gemini-4-neon')
    expect(rows[2]?.[10]).toBeNull()
    expect(rows[2]?.[12]).toBe('无法估算')
  })

  it('labels local-turn observations distinctly from provider invocations', () => {
    const { rows } = buildUsageExportRows([{ ...baseEntry, recordKind: 'local-turn', requestCount: 0 }], {
      t: i18n.t.bind(i18n),
      getProviderInfo: (id, snapshotName) => ({ id, name: snapshotName ?? id })
    })
    expect(rows[0]?.[1]).toBe('智能体轮次汇总')
  })

  it('formats CSV with UTF-8 BOM, RFC 4180 escaping, and formula neutralization on strings', () => {
    const csv = formatUsageExportCsv(
      ['Model', 'Note', 'Tokens'],
      [
        ['GPT, "Pro"', '=HYPERLINK("http://evil")', 1200],
        ['Plain', 'line1\nline2', -5]
      ]
    )

    expect(csv.startsWith('\uFEFF')).toBe(true)
    const lines = csv.slice(1).split('\r\n')
    expect(lines[0]).toBe('Model,Note,Tokens')
    expect(lines[1]).toBe('"GPT, ""Pro""","\'=HYPERLINK(""http://evil"")",1200')
    expect(lines[2]).toBe('Plain,"line1\nline2",-5')
  })

  it('paginates through all cursor pages when fetching records for export', async () => {
    const getSpy = vi
      .spyOn(dataApiService, 'get')
      .mockResolvedValueOnce({
        items: [baseEntry],
        total: 2,
        nextCursor: 'cursor-2'
      })
      .mockResolvedValueOnce({
        items: [{ ...baseEntry, id: 'entry-2' }],
        total: 2
      })

    const items = await fetchAllUsageEntries({ scope: 'all', sortBy: 'createdAt', sortOrder: 'desc' })

    expect(items).toHaveLength(2)
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(getSpy).toHaveBeenNthCalledWith(1, '/ai-usage-records', {
      query: { scope: 'all', sortBy: 'createdAt', sortOrder: 'desc', limit: 200 }
    })
    expect(getSpy).toHaveBeenNthCalledWith(2, '/ai-usage-records', {
      query: { scope: 'all', sortBy: 'createdAt', sortOrder: 'desc', limit: 200, cursor: 'cursor-2' }
    })
  })

  it('exports a readable Excel workbook via typed file.save IPC and resolves Cherry Cloud free quota across pages', async () => {
    const freeModelEntry: AiUsageRecordEntry = {
      ...baseEntry,
      id: 'entry-page-2',
      providerId: 'cherryai-subscription',
      providerName: 'Cherry Cloud',
      modelId: 'cherryai-subscription::free-model',
      modelName: 'Free Model',
      cost: 0.5,
      costSource: 'computed',
      pricingSnapshot: null
    }
    vi.spyOn(dataApiService, 'get')
      .mockResolvedValueOnce({ items: [baseEntry], total: 2, nextCursor: 'cursor-2' })
      .mockResolvedValueOnce({ items: [freeModelEntry], total: 2 })

    const mockIpcRequest = async (route: string) => {
      if (route === 'cherry_cloud.account.get') {
        return {
          models: {
            freshness: 'fresh',
            value: {
              freeModelIds: ['cherryai-subscription::free-model'],
              entitledModelIds: [],
              catalogModelIds: []
            }
          }
        }
      }
      if (route === 'file.save') return '/tmp/cherry-usage.xlsx'
      throw new Error(`Unexpected IPC route: ${route}`)
    }
    const ipcRequestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(mockIpcRequest)

    const result = await exportUsageRecords({
      format: 'xlsx',
      query: { scope: 'all', sortBy: 'createdAt', sortOrder: 'desc' },
      t: i18n.t.bind(i18n),
      getProviderInfo: (id, snapshotName) => ({ id, name: snapshotName ?? id })
    })

    expect(result).toEqual({ savedPath: '/tmp/cherry-usage.xlsx', count: 2 })
    const saveCall = ipcRequestSpy.mock.calls.find(([route]) => route === 'file.save')
    expect(saveCall).toBeDefined()
    const payload = saveCall![1] as { name: string; content: Uint8Array; filters: unknown }
    expect(payload.name).toMatch(/^cherry-usage-\d{4}-\d{2}-\d{2}_\d{6}\.xlsx$/)
    expect(payload.content).toBeInstanceOf(Uint8Array)
    expect(payload.filters).toEqual([{ name: 'Excel 工作簿', extensions: ['xlsx'] }])

    const workbook = XLSX.read(payload.content, { type: 'array' })
    expect(workbook.SheetNames).toEqual(['请求'])
    const sheetRows = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets['请求'], { header: 1 })
    expect(sheetRows).toHaveLength(3)
    expect(sheetRows[1]?.[2]).toBe('Openai: GPT-6.1 Sol')
    expect(sheetRows[1]?.[9]).toBe(1500)
    expect(sheetRows[1]?.[10]).toBe(0.024)
    expect(sheetRows[2]?.[10]).toBe(0)
    expect(sheetRows[2]?.[12]).toBe('免费')

    // Verify CSV export and cancellation return null savedPath without throwing
    ipcRequestSpy.mockImplementation(async (route) => {
      if (route === 'file.save') return null
      return mockIpcRequest(route)
    })
    vi.spyOn(dataApiService, 'get').mockResolvedValueOnce({ items: [baseEntry], total: 1 })
    const canceled = await exportUsageRecords({
      format: 'csv',
      query: { scope: 'all', sortBy: 'createdAt', sortOrder: 'desc' },
      t: i18n.t.bind(i18n),
      getProviderInfo: (id, snapshotName) => ({ id, name: snapshotName ?? id })
    })
    expect(canceled).toEqual({ savedPath: null, count: 1 })
    const csvCall = ipcRequestSpy.mock.calls.filter(([route]) => route === 'file.save')[1]
    expect(csvCall).toBeDefined()
    const csvPayload = csvCall[1] as { name: string; content: string }
    expect(csvPayload.name).toMatch(/\.csv$/)
    expect(String(csvPayload.content).startsWith('\uFEFF')).toBe(true)
  })
})
