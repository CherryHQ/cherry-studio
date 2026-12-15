import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type {
  AiUsageRecordGroupBy,
  AiUsageRecordListResponse,
  AiUsageRecordStatsBucket,
  AiUsageRecordStatsResponse,
  AiUsageRecordTimelineBucket,
  AiUsageRecordTimelineResponse
} from '@shared/data/api/schemas/aiUsageRecords'
import type { DataResponse } from '@shared/data/api/types'
import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { selectChatModel, sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const ANSWER_PREFIX = 'MP154 reply: '
// ENTRY_PAGE_SIZE in useUsageData.ts; the UI Top control defaults to 10.
const ENTRY_PAGE_SIZE = 25
const TOP_COUNT = 10
// Mirrors WINDOW_KEYS / GROUP_BY_KEYS / METRIC_KEYS / ROLLUP_KEYS / CHART_TYPE_KEYS in usageAnalytics.ts.
const WINDOW_DAYS = { '30d': 30, '90d': 90, '365d': 365 } as const
const WINDOW_LABEL = { '30d': 'Last 30 days', '90d': 'Last 90 days', '365d': 'Last year' } as const
const GROUP_BY_LABEL = { provider: 'Provider', model: 'Model', apiKey: 'API key', source: 'Source' } as const
const METRIC_LABEL = { tokens: 'Tokens', requests: 'Requests', cost: 'Cost' } as const
const ROLLUP_LABEL = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', total: 'Total' } as const
const CHART_LABEL = { bar: 'Bar', line: 'Line', pie: 'Pie' } as const
const USAGE_CACHE_KEYS = [
  'settings.usage.window',
  'settings.usage.group_by',
  'settings.usage.chart_metric',
  'settings.usage.chart_type',
  'settings.usage.rollup',
  'settings.usage.top_count',
  'settings.usage.heatmap_metric',
  'settings.usage.entry_sort_by',
  'settings.usage.entry_sort_order',
  'settings.usage.currency'
] as const

type WindowKey = keyof typeof WINDOW_DAYS
type MetricKey = keyof typeof METRIC_LABEL
type GroupByKey = keyof typeof GROUP_BY_LABEL

interface MockModelPlan {
  readonly id: string
  readonly providerId: string
  readonly sends: number
  readonly usage: { promptTokens: number; completionTokens: number; cachedTokens?: number }
  readonly pricing?: {
    input: { perMillionTokens: number; currency: 'USD' }
    output: { perMillionTokens: number; currency: 'USD' }
  }
}

interface ReceivedRequest {
  readonly model: string
  readonly prompt: string
}

interface TooltipRow {
  readonly name: string
  readonly value: string
}

interface TooltipView {
  readonly header: string
  readonly rows: TooltipRow[]
}

// The renderer formatters below are reproduced with the en-US locale forced by prepareScenario.
const compact = (value: number) =>
  new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
const formatCost = (value: number) => {
  if (value > 0 && value < 0.0001) return '<$0.0001'
  return `$${value.toFixed(value > 0 && value < 1 ? 4 : 2)}`
}
const hitRatePercent = (rate: number) =>
  new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(rate)
const dayLabel = (date: Date) =>
  new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' }).format(date)
const monthLabel = (date: Date) => new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short' }).format(date)
const requestLabel = (count: number) => `${count} ${count === 1 ? 'request' : 'requests'}`
const toKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
const parseKey = (key: string) => {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year, month - 1, day)
}
const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
const displayModelId = (modelId: string | null | undefined) =>
  modelId ? (modelId.includes('::') ? modelId.slice(modelId.indexOf('::') + 2) : modelId) : ''

function windowRange(key: WindowKey): { from: number; to: number } {
  const now = new Date()
  const endDay = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const from = new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() - WINDOW_DAYS[key] + 1)
  return {
    from: from.getTime(),
    to: new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate(), 23, 59, 59, 999).getTime()
  }
}

function formatMetric(value: number, metric: MetricKey): string {
  return metric === 'cost' ? formatCost(value) : compact(value)
}

function parseMetric(text: string): number {
  const match = /^(<)?\$?([\d.]+)\s*([KMBT])?$/.exec(text.trim())
  if (!match) throw new Error(`Unparseable usage value: "${text}"`)
  const scale = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[match[3] ?? ''] ?? 1
  const value = Number(match[2]) * scale
  return match[1] ? value / 2 : value
}

function metricValue(
  bucket: Pick<AiUsageRecordTimelineBucket, 'totalTokens' | 'totalCost' | 'costCurrency' | 'requestCount'>,
  metric: MetricKey
): number {
  if (metric === 'requests') return bucket.requestCount
  // Mirrors getScopedCost: only the queried currency contributes to cost series.
  if (metric === 'cost') return (bucket.costCurrency ?? 'USD') === 'USD' ? bucket.totalCost : 0
  return bucket.totalTokens
}

// Mirrors getBucketLabel in UsageSettings.tsx so labels come from the same DataApi identity fields.
function bucketLabel(bucket: AiUsageRecordTimelineBucket, groupBy: GroupByKey): string {
  if (bucket.isOther) return 'Other'
  if (groupBy === 'provider') return bucket.providerName ?? bucket.providerId ?? ''
  if (groupBy === 'model') return displayModelId(bucket.modelId) || 'N/A'
  if (groupBy === 'source') {
    return bucket.sourceType && bucket.sourceId ? bucket.sourceName || bucket.sourceId : 'Unattributed source'
  }
  if (bucket.apiKeyAttribution === 'auth') {
    return bucket.authMethod ? `Provider auth · ${bucket.authMethod}` : 'Provider auth'
  }
  if (!bucket.apiKeyId) return 'Unattributed request'
  const keyLabel = bucket.apiKeyLabel || bucket.apiKeyMasked || bucket.apiKeyId
  return `${keyLabel} · ${bucket.apiKeyAttribution === 'matched' ? 'Matched override' : 'Selected key'}`
}

// Mirrors makeUniqueNames in UsageDistributionChart.tsx.
function makeUniqueNames(labels: string[]): string[] {
  const counts = new Map<string, number>()
  const occurrences = new Map<string, number>()
  const usedNames = new Set(labels)
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return labels.map((label) => {
    if (counts.get(label) === 1) return label
    let occurrence = (occurrences.get(label) ?? 0) + 1
    let name = `${label} (${occurrence})`
    while (usedNames.has(name)) {
      occurrence += 1
      name = `${label} (${occurrence})`
    }
    occurrences.set(label, occurrence)
    usedNames.add(name)
    return name
  })
}

function startUsageMockServer(modelUsage: Record<string, MockModelPlan['usage']>) {
  const received: ReceivedRequest[] = []
  const errors: Error[] = []
  const server = createServer((req, res) => {
    void (async () => {
      const route = req.url?.split('?')[0]
      if (req.method === 'GET' && route === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [] }))
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: unknown
        messages?: unknown
        stream?: unknown
      }
      const modelId = typeof body.model === 'string' ? body.model : ''
      const usage = modelId ? modelUsage[modelId] : undefined
      if (req.method !== 'POST' || route !== '/v1/chat/completions' || !usage || !body.stream) {
        throw new Error(`Unexpected MP-154 mock request ${req.method} ${route} (${modelId})`)
      }
      const lastUser = Array.isArray(body.messages)
        ? ([...body.messages].reverse() as { role?: string; content?: unknown }[]).find(
            (message) => message.role === 'user'
          )
        : undefined
      const prompt = typeof lastUser?.content === 'string' ? lastUser.content : ''
      const answer = `${ANSWER_PREFIX}${prompt}`
      received.push({ model: modelId, prompt })
      const send = (choices: object[], usagePayload?: object) =>
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-mp154',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices,
            ...(usagePayload ? { usage: usagePayload } : {})
          })}\n\n`
        )
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.flushHeaders()
      send([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }])
      send([{ index: 0, delta: { content: answer }, finish_reason: null }])
      send([{ index: 0, delta: {}, finish_reason: 'stop' }])
      send([], {
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        total_tokens: usage.promptTokens + usage.completionTokens,
        prompt_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 }
      })
      res.end('data: [DONE]\n\n')
    })().catch((error) => {
      errors.push(error as Error)
      if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'MP-154 mock rejected the request', type: 'invalid_request_error' } }))
    })
  })
  server.listen(0, '127.0.0.1')
  return {
    received,
    errors,
    async baseUrl(): Promise<string> {
      await once(server, 'listening')
      const address = server.address() as AddressInfo | null
      if (!address || typeof address === 'string') throw new Error('MP-154 mock did not bind a TCP port')
      return `http://127.0.0.1:${address.port}/v1`
    },
    async close(): Promise<void> {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

async function readUsage<T>(
  page: Page,
  path: '/ai-usage-records' | '/ai-usage-records/stats' | '/ai-usage-records/timeline',
  params: Record<string, string | number>
): Promise<T> {
  const response = (await page.evaluate(
    ({ path, params }) =>
      window.api.dataApi.request({ id: `mp154-${path}-${Math.random()}`, method: 'GET', path, params }),
    { path, params }
  )) as DataResponse<T>
  expect(response.status, `${path} ${JSON.stringify(params)}`).toBe(200)
  if (!response.data) throw new Error(`${path} returned no data`)
  return response.data
}

// ECharts appends its HTML tooltip into the chart container and toggles display none/block.
async function readChartTooltip(chart: Locator): Promise<TooltipView | null> {
  return chart.evaluate((node) => {
    const tip = Array.from(node.querySelectorAll<HTMLElement>('div')).find((el) => el.style.zIndex === '9999999')
    if (!tip || tip.style.display === 'none' || tip.style.visibility === 'hidden' || tip.style.opacity === '0')
      return null
    if (!(tip.textContent ?? '').trim()) return null
    const rows = Array.from(tip.querySelectorAll<HTMLElement>('span'))
      .filter((span) => span.style.float === 'right')
      .map((value) => ({
        name: value.previousElementSibling?.textContent?.trim() ?? '',
        value: value.textContent?.trim() ?? ''
      }))
    const header =
      Array.from(tip.querySelectorAll<HTMLElement>('div'))
        .find((div) => div.children.length === 0 && (div.textContent ?? '').trim() !== '')
        ?.textContent?.trim() ?? ''
    return { header, rows }
  })
}

// The latest period is the rightmost band; sweep inward from the right edge and collect every tooltip.
async function sweepChartTooltips(page: Page, chart: Locator): Promise<Map<string, TooltipView>> {
  await chart.scrollIntoViewIfNeeded()
  const box = await chart.boundingBox()
  if (!box) throw new Error('Usage chart has no bounding box')
  const seen = new Map<string, TooltipView>()
  const y = box.y + box.height * 0.45
  for (let offset = 14; offset <= Math.min(200, box.width / 2); offset += 6) {
    await page.mouse.move(box.x + box.width - offset, y)
    await page.waitForTimeout(50)
    const tip = await readChartTooltip(chart)
    if (tip && tip.header && !seen.has(tip.header)) seen.set(tip.header, tip)
    if (seen.size >= 4) break
  }
  return seen
}

async function chartInkRatio(chart: Locator): Promise<number> {
  return chart
    .locator('canvas')
    .first()
    .evaluate((canvas) => {
      const context = (canvas as HTMLCanvasElement).getContext('2d')
      if (!context) return -1
      const { width, height } = canvas as HTMLCanvasElement
      const data = context.getImageData(0, 0, width, height).data
      const counts = new Map<number, number>()
      for (let index = 0; index < data.length; index += 4) {
        const key = (data[index] << 24) | (data[index + 1] << 16) | (data[index + 2] << 8) | data[index + 3]
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      let background = 0
      let total = 0
      for (const count of counts.values()) {
        background = Math.max(background, count)
        total += count
      }
      return total === 0 ? 0 : (total - background) / total
    })
}

const sortedRows = (rows: TooltipRow[]) => [...rows].sort((a, b) => a.name.localeCompare(b.name))
const modelBuckets = (response: AiUsageRecordStatsResponse) =>
  response.buckets.filter(
    (bucket): bucket is Extract<AiUsageRecordStatsBucket, { groupBy: 'model' }> => bucket.groupBy === 'model'
  )

export async function mp154UsageOverview(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const stamp = Date.now()
  const providerA = {
    id: `regression-mp154-a-${stamp}`,
    name: `MP154 Provider A ${stamp}`,
    apiKey: { id: 'mp154-key-a', key: 'mp154-secret-a', label: `MP154 key A ${stamp}`, isEnabled: true }
  }
  const providerB = {
    id: `regression-mp154-b-${stamp}`,
    name: `MP154 Provider B ${stamp}`,
    apiKey: { id: 'mp154-key-b', key: 'mp154-secret-b', label: `MP154 key B ${stamp}`, isEnabled: true }
  }
  const pricing = (input: number, output: number) => ({
    input: { perMillionTokens: input, currency: 'USD' as const },
    output: { perMillionTokens: output, currency: 'USD' as const }
  })
  const plan: MockModelPlan[] = [
    {
      id: `mp154-priced-a-${stamp}`,
      providerId: providerA.id,
      sends: 10,
      pricing: pricing(10, 20),
      usage: { promptTokens: 1000, completionTokens: 200 }
    },
    {
      id: `mp154-unpriced-${stamp}`,
      providerId: providerA.id,
      sends: 8,
      usage: { promptTokens: 2000, completionTokens: 500, cachedTokens: 800 }
    },
    {
      id: `mp154-priced-b-${stamp}`,
      providerId: providerB.id,
      sends: 8,
      pricing: pricing(30, 60),
      usage: { promptTokens: 3000, completionTokens: 800 }
    }
  ]
  const [pricedA, unpriced, pricedB] = plan
  const totalSends = plan.reduce((sum, model) => sum + model.sends, 0)
  const tokensOf = (model: MockModelPlan) => (model.usage.promptTokens + model.usage.completionTokens) * model.sends
  const costOf = (model: MockModelPlan) =>
    model.pricing
      ? ((model.usage.promptTokens * model.pricing.input.perMillionTokens +
          model.usage.completionTokens * model.pricing.output.perMillionTokens) /
          1e6) *
        model.sends
      : null
  const assistantName = app.resourceName(`Usage assistant ${stamp}`)
  const topicName = app.resourceName('Usage topic')
  const server = startUsageMockServer(Object.fromEntries(plan.map((model) => [model.id, model.usage])))
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies with OpenAI-style usage payloads for three models on two providers; real Electron chat, billing middleware, SQLite usage records and Usage page. Does not validate external model quality.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'Step 4 empty window ("No breakdown data"): the Usage page only offers fixed 30d/90d/365d windows (usageAnalytics.ts WINDOW_KEYS; the window SegmentedControl in UsageSettings.tsx) and every window includes today, so the chart empty state cannot be reached once usage exists.'
  })
  let assistantId: string | undefined
  let namingEnabled: boolean | undefined
  let originalCache: Record<string, { present: boolean; value: unknown }> | undefined
  const baseUrl = await server.baseUrl()

  try {
    originalCache = await page.evaluate(
      (keys) => {
        const cache = JSON.parse(localStorage.getItem('cs_cache_persist') ?? '{}') as Record<string, unknown>
        return Object.fromEntries(
          keys.map((key) => [
            key,
            key in cache ? { present: true, value: cache[key] } : { present: false, value: null }
          ])
        )
      },
      [...USAGE_CACHE_KEYS]
    )
    namingEnabled = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))

    // Step 0: two real providers on the loopback mock; priced models carry public pricing, one model is unpriced.
    for (const provider of [providerA, providerB]) {
      const created = await page.evaluate(
        ({ provider, baseUrl }) =>
          window.api.dataApi.request({
            id: `mp154-provider-${provider.id}`,
            method: 'POST',
            path: '/providers',
            body: {
              providerId: provider.id,
              name: provider.name,
              defaultChatEndpoint: 'openai-chat-completions',
              endpointConfigs: { 'openai-chat-completions': { baseUrl } },
              apiKeys: [provider.apiKey]
            }
          }),
        { provider, baseUrl }
      )
      expect(created.status, `create ${provider.name}`).toBe(201)
      const enabled = await page.evaluate(
        (providerId) =>
          window.api.dataApi.request({
            id: `mp154-enable-${providerId}`,
            method: 'PATCH',
            path: `/providers/${providerId}`,
            body: { isEnabled: true }
          }),
        provider.id
      )
      expect(enabled.status).toBe(200)
      const models = await page.evaluate(
        ({ providerId, models }) =>
          window.api.dataApi.request({
            id: `mp154-models-${providerId}`,
            method: 'POST',
            path: '/models',
            body: models.map((model) => ({
              providerId,
              modelId: model.id,
              endpointTypes: ['openai-chat-completions'],
              ...(model.pricing ? { pricing: model.pricing } : {})
            }))
          }),
        { providerId: provider.id, models: plan.filter((model) => model.providerId === provider.id) }
      )
      expect(models.status, `models for ${provider.name}`).toBe(201)
    }
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp154-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(pricedA.providerId, pricedA.id) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({ id: 'mp154-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    expect(TopicSchema.parse(topic.data).assistantId).toBe(assistantId)

    // Keep the baseline's start so that midnight cannot drop older records from the comparison.
    const { from } = windowRange('30d')
    const readRange = () => ({ from, to: windowRange('30d').to })
    const readWindowList = () =>
      readUsage<AiUsageRecordListResponse>(page, '/ai-usage-records', { limit: 1, ...readRange() })
    const readStats = (groupBy: AiUsageRecordGroupBy, metric: MetricKey, limit: number) =>
      readUsage<AiUsageRecordStatsResponse>(page, '/ai-usage-records/stats', {
        groupBy,
        metric,
        currency: 'USD',
        limit,
        ...readRange()
      })
    // Ungrouped mirrors the overview query; grouped queries mirror the explore query (currency scoped).
    const readTimeline = (groupBy?: AiUsageRecordGroupBy, metric: MetricKey = 'tokens', limit = 1) =>
      readUsage<AiUsageRecordTimelineResponse>(page, '/ai-usage-records/timeline', {
        ...(groupBy ? { groupBy, currency: 'USD' } : {}),
        metric,
        limit,
        ...readRange()
      })
    const baselineListTotal = (await readWindowList()).total
    const baselineStats = await readStats('model', 'tokens', 1)

    // Real chat traffic: every send goes through the composer, billing middleware and usage persistence.
    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await expect(group).toBeVisible({ timeout: 30_000 })
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    const topicRow = chat.getByTestId('topic-list-row').filter({ hasText: topicName })
    await expect(topicRow).toBeVisible({ timeout: 30_000 })
    await topicRow.click()
    let sequence = 0
    for (const model of plan) {
      await selectChatModel(page, model.id, model.providerId)
      for (let index = 0; index < model.sends; index += 1) {
        sequence += 1
        const prompt = `MP154 request ${sequence} of ${totalSends}`
        await sendChatMarker(page, prompt, `${ANSWER_PREFIX}${prompt}`)
      }
    }
    expect(server.errors).toEqual([])
    const receivedPerModel: Record<string, number> = {}
    for (const request of server.received) receivedPerModel[request.model] = (receivedPerModel[request.model] ?? 0) + 1
    expect(receivedPerModel).toEqual(Object.fromEntries(plan.map((model) => [model.id, model.sends])))

    // The request count must equal what was actually sent: baseline + sends, with no silent retries.
    const list = await readWindowList()
    const stats = await readStats('model', 'tokens', TOP_COUNT)
    const timeline = await readTimeline()
    expect(list.total).toBe(baselineListTotal + totalSends)
    expect(stats.totals.requestCount).toBe(baselineStats.totals.requestCount + totalSends)
    expect(stats.totals.totalTokens).toBe(
      baselineStats.totals.totalTokens + plan.reduce((sum, model) => sum + tokensOf(model), 0)
    )
    const expectedCost = (costOf(pricedA) ?? 0) + (costOf(pricedB) ?? 0)
    expect(stats.totals.totalCost).toBeCloseTo(baselineStats.totals.totalCost + expectedCost, 6)
    expect(stats.totals.unpricedRequestCount).toBe(baselineStats.totals.unpricedRequestCount + unpriced.sends)
    const byModel = new Map(modelBuckets(stats).map((bucket) => [displayModelId(bucket.modelId), bucket]))
    for (const model of plan) {
      const bucket = byModel.get(model.id)
      expect(bucket, `stats bucket for ${model.id}`).toBeDefined()
      expect(bucket?.requestCount).toBe(model.sends)
      expect(bucket?.totalTokens).toBe(tokensOf(model))
      const cost = costOf(model)
      if (cost === null) expect(bucket?.totalCost).toBe(0)
      else expect(bucket?.totalCost).toBeCloseTo(cost, 6)
    }

    // Step 1: Overview cards reflect the same stats pipeline.
    await openSettingsSection(page, 'Usage')
    const overview = page.locator('#setting-usage-overview')
    const card = (label: string) => page.locator('div.min-h-24').filter({ has: page.getByText(label, { exact: true }) })
    const cardValue = (label: string) => card(label).locator('div.font-semibold').first()
    const cardHelper = (label: string) => card(label).locator('div.text-foreground-tertiary').last()
    await page.getByRole('radio', { name: WINDOW_LABEL['30d'], exact: true }).click()
    await expect(page.getByRole('radio', { name: WINDOW_LABEL['30d'], exact: true })).toBeChecked()
    const todayKey = toKey(new Date())
    const activeBuckets = timeline.buckets.filter((bucket) => bucket.requestCount > 0)
    const activeDays = activeBuckets.length
    const peak = activeBuckets.reduce<(typeof activeBuckets)[number] | undefined>(
      (best, bucket) => (!best || bucket.totalTokens > best.totalTokens ? bucket : best),
      undefined
    )
    const topModel = modelBuckets(stats)[0]
    expect(topModel, 'top model bucket').toBeDefined()
    const observable =
      stats.totals.totalNoCacheTokens + stats.totals.totalCacheReadTokens + stats.totals.totalCacheWriteTokens
    await expect(overview).toContainText(
      `${WINDOW_LABEL['30d']} / ${compact(stats.totals.totalTokens)} tokens / ${compact(stats.totals.requestCount)} requests`
    )
    await expect(cardValue('Requests')).toHaveText(compact(stats.totals.requestCount))
    await expect(cardValue('Total tokens')).toHaveText(compact(stats.totals.totalTokens))
    await expect(cardValue('Total cost')).toHaveText(formatCost(stats.totals.totalCost))
    expect(timeline.costTotals.find((item) => item.currency === 'USD')?.total ?? 0).toBeCloseTo(
      stats.totals.totalCost,
      6
    )
    await expect(cardValue('Active days')).toHaveText(String(activeDays))
    await expect(cardValue('Daily average')).toHaveText(compact(stats.totals.totalTokens / activeDays))
    await expect(cardValue('Peak day')).toHaveText(compact(peak?.totalTokens ?? 0))
    await expect(cardHelper('Peak day')).toHaveText(dayLabel(parseKey(peak?.date ?? todayKey)))
    await expect(card('Top model').getByText(displayModelId(topModel?.modelId), { exact: true })).toBeVisible()
    await expect(cardHelper('Top model')).toHaveText(compact(topModel?.totalTokens ?? 0))
    await expect(cardValue('Cache hit rate')).toHaveText(hitRatePercent(stats.totals.totalCacheReadTokens / observable))
    await expect(cardHelper('Cache hit rate')).toHaveText(`Observable input: ${compact(observable)}`)
    expect(parseMetric(await cardValue('Requests').innerText())).toBe(baselineStats.totals.requestCount + totalSends)
    const cardSnapshot = {
      requests: await cardValue('Requests').innerText(),
      tokens: await cardValue('Total tokens').innerText(),
      cost: await cardValue('Total cost').innerText()
    }
    await attachScreenshot('MP-154 overview cards after mocked requests')

    // Step 2: window switching changes the trend sparkline and the heatmap range; totals stay consistent.
    const sparklinePoints = (label: string) => card(label).locator('polyline').first().getAttribute('points')
    const heatmapPanel = page
      .locator('div.rounded-lg.border')
      .filter({ has: page.getByRole('heading', { name: 'Daily activity', exact: true }) })
    const heatmapCells = heatmapPanel.getByRole('img')
    const points30 = await sparklinePoints('Total tokens')
    expect(points30).toBeTruthy()
    const windowEvidence: Record<string, unknown> = {}
    for (const key of ['90d', '365d'] as const) {
      await page.getByRole('radio', { name: WINDOW_LABEL[key], exact: true }).click()
      await expect(overview).toContainText(WINDOW_LABEL[key])
      await expect(heatmapCells).toHaveCount(WINDOW_DAYS[key])
      await expect
        .poll(async () => (await sparklinePoints('Total tokens')) ?? '', { timeout: 15_000 })
        .not.toBe(points30 ?? '')
      windowEvidence[key] = { points: await sparklinePoints('Total tokens'), heatmapCells: WINDOW_DAYS[key] }
    }
    await page.getByRole('radio', { name: WINDOW_LABEL['30d'], exact: true }).click()
    await expect(overview).toContainText(WINDOW_LABEL['30d'])
    await expect(heatmapCells).toHaveCount(WINDOW_DAYS['30d'])
    expect(await sparklinePoints('Total tokens')).toBe(points30)
    await expect(cardValue('Requests')).toHaveText(cardSnapshot.requests)
    await expect(cardValue('Total tokens')).toHaveText(cardSnapshot.tokens)
    await expect(cardValue('Total cost')).toHaveText(cardSnapshot.cost)

    // Step 3: rollups aggregate the same records; the chart tooltip is the assertion source.
    const analysisSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Analysis', exact: true }) })
    const chart = analysisSection.getByRole('img', { name: /^(Bar|Line|Pie)$/ })
    const selectOption = async (label: string, option: string) => {
      const control = analysisSection.getByRole('combobox', { name: label, exact: true })
      await control.click()
      await page.getByRole('option', { name: option, exact: true }).click()
      await expect(control).toHaveText(option)
    }
    const selectRollup = async (key: keyof typeof ROLLUP_LABEL) => {
      await analysisSection.getByRole('radio', { name: ROLLUP_LABEL[key], exact: true }).click()
      await expect(analysisSection.getByRole('radio', { name: ROLLUP_LABEL[key], exact: true })).toBeChecked()
    }
    const expectedRows = async (groupBy: GroupByKey, metric: MetricKey) => {
      const grouped = await readTimeline(groupBy, metric, TOP_COUNT)
      const buckets = grouped.buckets.filter((bucket) => bucket.date === todayKey && metricValue(bucket, metric) > 0)
      const names = makeUniqueNames(buckets.map((bucket) => bucketLabel(bucket, groupBy)))
      return buckets.map((bucket, index) => ({
        name: names[index],
        value: formatMetric(metricValue(bucket, metric), metric)
      }))
    }
    const expectTooltipRows = async (header: string, expected: TooltipRow[], message: string) => {
      const tip = (await sweepChartTooltips(page, chart)).get(header)
      expect(tip, `${message}: tooltip for "${header}"`).toBeDefined()
      expect(tip ? sortedRows(tip.rows) : [], `${message}: tooltip rows`).toEqual(sortedRows(expected))
      return tip ?? { header, rows: [] }
    }
    await selectOption('Group by', GROUP_BY_LABEL.provider)
    await selectOption('Top', String(TOP_COUNT))
    const providerRows = await expectedRows('provider', 'tokens')
    await selectRollup('daily')
    await expect(chart).toBeVisible()
    await expect(chart).toHaveAttribute('aria-label', CHART_LABEL.bar)
    await expect(chart).toHaveAttribute('aria-busy', 'false')
    const dailyTip = await expectTooltipRows(dayLabel(new Date()), providerRows, 'daily')
    await selectRollup('weekly')
    const weekTip = [...(await sweepChartTooltips(page, chart)).entries()].find(([header]) =>
      header.endsWith(` – ${dayLabel(new Date())}`)
    )?.[1]
    expect(weekTip, 'weekly tooltip ending today').toBeDefined()
    expect(weekTip ? sortedRows(weekTip.rows) : []).toEqual(sortedRows(providerRows))
    await selectRollup('monthly')
    await expectTooltipRows(monthLabel(new Date()), providerRows, 'monthly')
    await selectRollup('total')
    const totalOutput = analysisSection.locator('output')
    await expect(totalOutput).toHaveAttribute('aria-label', `${ROLLUP_LABEL.total} · ${METRIC_LABEL.tokens}`)
    const providerTotal = await readStats('provider', 'tokens', TOP_COUNT)
    await expect(totalOutput).toHaveText(compact(providerTotal.totals.totalTokens))
    await expect(analysisSection.getByRole('button', { name: CHART_LABEL.line, exact: true })).toBeDisabled()
    await expect(chart).toBeVisible()
    await expect(chart).toHaveAttribute('aria-label', CHART_LABEL.bar)
    expect(parseMetric(await totalOutput.innerText())).toBeGreaterThanOrEqual(
      Math.max(...dailyTip.rows.map((row) => parseMetric(row.value)))
    )
    await chart.scrollIntoViewIfNeeded()
    await attachScreenshot('MP-154 total rollup')

    // Step 4: every grouping recalculates from the same records with its own labels.
    await selectRollup('daily')
    for (const key of ['model', 'apiKey', 'source', 'provider'] as const) {
      await selectOption('Group by', GROUP_BY_LABEL[key])
      await expect(chart).toHaveAttribute('aria-busy', 'false')
      const expected = await expectedRows(key, 'tokens')
      await expect
        .poll(async () => sortedRows((await sweepChartTooltips(page, chart)).get(dayLabel(new Date()))?.rows ?? []), {
          timeout: 30_000
        })
        .toEqual(sortedRows(expected))
      if (key === 'model') {
        const names = new Map(expected.map((row) => [row.name, row.value]))
        expect(names.get(pricedA.id)).toBe(compact(tokensOf(pricedA)))
        expect(names.get(unpriced.id)).toBe(compact(tokensOf(unpriced)))
        expect(names.get(pricedB.id)).toBe(compact(tokensOf(pricedB)))
      }
      if (key === 'source') expect(expected.map((row) => row.name)).toContain(assistantName)
    }

    // Step 5: metric units stay consistent; unpriced models never render as a zero cost.
    await selectOption('Metric', METRIC_LABEL.requests)
    const requestRows = await expectedRows('provider', 'requests')
    await expect
      .poll(async () => sortedRows((await sweepChartTooltips(page, chart)).get(dayLabel(new Date()))?.rows ?? []), {
        timeout: 30_000
      })
      .toEqual(sortedRows(requestRows))
    expect(requestRows.every((row) => /^\d+$/.test(row.value))).toBe(true)
    expect(requestRows.reduce((sum, row) => sum + parseMetric(row.value), 0)).toBe(
      timeline.buckets.find((bucket) => bucket.date === todayKey)?.requestCount ?? 0
    )
    const entriesPanel = analysisSection
      .locator('div.rounded-lg.border')
      .filter({ has: page.getByRole('heading', { name: 'Requests', exact: true }) })
    await expect(entriesPanel.getByText(`${list.total} entries`, { exact: true })).toBeVisible()
    expect(parseMetric(cardSnapshot.requests)).toBe(list.total)
    await selectOption('Metric', METRIC_LABEL.cost)
    const costRows = await expectedRows('provider', 'cost')
    await expect
      .poll(async () => sortedRows((await sweepChartTooltips(page, chart)).get(dayLabel(new Date()))?.rows ?? []), {
        timeout: 30_000
      })
      .toEqual(sortedRows(costRows))
    expect(costRows.every((row) => row.value.startsWith('$'))).toBe(true)
    // Tooltip values carry display precision only (4 digits below $1, cents above; usageDisplay.ts formatCost),
    // so the mock-derived cost goes through the same formatter instead of a fixed-precision numeric compare.
    const costByProvider = new Map(costRows.map((row) => [row.name, row.value]))
    expect(costByProvider.get(providerA.name)).toBe(formatCost(costOf(pricedA) ?? 0))
    expect(costByProvider.get(providerB.name)).toBe(formatCost(costOf(pricedB) ?? 0))
    const costStats = await readStats('model', 'cost', TOP_COUNT)
    const unpricedBucket = modelBuckets(costStats).find((bucket) => displayModelId(bucket.modelId) === unpriced.id)
    expect(unpricedBucket?.unpricedRequestCount).toBe(unpriced.sends)
    expect(unpricedBucket?.totalCost).toBe(0)
    const tableWrapper = entriesPanel.locator('div[aria-busy]')
    await expect(tableWrapper).toHaveAttribute('aria-busy', 'false')
    const rowsFor = (model: MockModelPlan) =>
      entriesPanel.locator('tbody tr').filter({ has: page.locator(`[title="${model.id}"]`) })
    const cellOf = (model: MockModelPlan, index: number) => rowsFor(model).nth(0).getByRole('cell').nth(index)
    await expect(cellOf(unpriced, 4)).toHaveText('Unable to estimate')
    const pricedACost = costOf(pricedA) ?? 0
    const pricedBCost = costOf(pricedB) ?? 0
    await expect(cellOf(pricedA, 4)).toContainText('Estimated')
    await expect(cellOf(pricedA, 4)).toContainText(formatCost(pricedACost / pricedA.sends))
    await expect(cellOf(pricedB, 4)).toContainText('Estimated')
    await expect(cellOf(pricedB, 4)).toContainText(formatCost(pricedBCost / pricedB.sends))
    await expect(cellOf(pricedA, 3)).toHaveText(compact(tokensOf(pricedA) / pricedA.sends))
    await expect(cellOf(unpriced, 2).locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T.*Z$/)
    await cellOf(unpriced, 4).scrollIntoViewIfNeeded()
    await attachScreenshot('MP-154 cost metric with unable-to-estimate rows')

    // Step 6: pagination without duplicates and all three chart types render.
    await selectOption('Metric', METRIC_LABEL.tokens)
    const rowTimes = () =>
      entriesPanel.locator('tbody tr time').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('datetime')))
    expect((await rowTimes()).length).toBe(Math.min(ENTRY_PAGE_SIZE, list.total))
    const loadMore = entriesPanel.getByRole('button', { name: 'Load more', exact: true })
    if (list.total > ENTRY_PAGE_SIZE) await expect(loadMore).toBeVisible()
    for (let click = 0; click < 5 && (await loadMore.isVisible().catch(() => false)); click += 1) {
      const before = (await rowTimes()).length
      await loadMore.click()
      await expect
        .poll(
          async () => ((await rowTimes()).length > before ? await tableWrapper.getAttribute('aria-busy') : 'true'),
          {
            timeout: 30_000
          }
        )
        .toBe('false')
    }
    const loadedTimes = await rowTimes()
    expect(loadedTimes.length).toBe(list.total)
    expect(new Set(loadedTimes).size).toBe(loadedTimes.length)
    const inkRatios: Record<string, number> = {}
    for (const key of ['pie', 'bar', 'line'] as const) {
      await analysisSection.getByRole('button', { name: CHART_LABEL[key], exact: true }).click()
      await expect(analysisSection.getByRole('button', { name: CHART_LABEL[key], exact: true })).toHaveAttribute(
        'aria-pressed',
        'true'
      )
      await expect(chart).toHaveAttribute('aria-label', CHART_LABEL[key])
      // Only the cartesian charts receive a loading flag; the pie chart omits aria-busy entirely.
      await expect(chart).not.toHaveAttribute('aria-busy', 'true')
      await expect(chart.locator('canvas').first()).toBeVisible()
      await chart.scrollIntoViewIfNeeded()
      await expect.poll(() => chartInkRatio(chart), { timeout: 15_000 }).toBeGreaterThan(0.005)
      inkRatios[key] = await chartInkRatio(chart)
      await attachScreenshot(`MP-154 ${key} chart`)
    }

    // Step 7: heatmap cells follow the per-day timeline and expose a tooltip on hover.
    const todayCell = heatmapPanel.getByRole('img', { name: new RegExp(`^${escapeRegExp(dayLabel(new Date()))} ·`) })
    const todayBucket = timeline.buckets.find((bucket) => bucket.date === todayKey)
    const todayRequests = todayBucket?.requestCount ?? 0
    await expect(todayCell).toHaveAttribute(
      'aria-label',
      `${dayLabel(new Date())} · ${compact(todayBucket?.totalTokens ?? 0)} tokens · ${requestLabel(todayRequests)}`
    )
    await expect(todayCell).toHaveClass(/bg-primary/)
    const dataDays = new Set(activeBuckets.map((bucket) => bucket.date))
    const emptyDay = Array.from({ length: WINDOW_DAYS['30d'] }, (_, index) => {
      const date = new Date()
      date.setDate(date.getDate() - index)
      return date
    }).find((date) => !dataDays.has(toKey(date)))
    if (!emptyDay) throw new Error('Expected a day without usage inside the 30-day window')
    const emptyCell = heatmapPanel.getByRole('img', { name: new RegExp(`^${escapeRegExp(dayLabel(emptyDay))} ·`) })
    await expect(emptyCell).toHaveAttribute('aria-label', `${dayLabel(emptyDay)} · 0 tokens · 0 requests`)
    await expect(emptyCell).not.toHaveClass(/bg-primary/)
    await todayCell.hover()
    const heatmapTooltip = page.getByRole('tooltip').filter({ hasText: dayLabel(new Date()) })
    await expect(heatmapTooltip).toContainText(`${compact(todayBucket?.totalTokens ?? 0)} tokens`)
    await expect(heatmapTooltip).toContainText(requestLabel(todayRequests))
    await heatmapPanel
      .getByRole('group', { name: 'Metric', exact: true })
      .getByRole('button', { name: 'Cost', exact: true })
      .click()
    const heatmapUsd = timeline.dailyCosts.find((item) => item.date === todayKey && item.currency === 'USD')?.total ?? 0
    await expect(todayCell).toHaveAttribute(
      'aria-label',
      `${dayLabel(new Date())} · Cost ${formatCost(heatmapUsd)} · ${requestLabel(todayRequests)}`
    )
    await heatmapPanel
      .getByRole('group', { name: 'Metric', exact: true })
      .getByRole('button', { name: 'Tokens', exact: true })
      .click()
    await expect(todayCell).toHaveAttribute(
      'aria-label',
      `${dayLabel(new Date())} · ${compact(todayBucket?.totalTokens ?? 0)} tokens · ${requestLabel(todayRequests)}`
    )
    await heatmapPanel.scrollIntoViewIfNeeded()
    await attachScreenshot('MP-154 daily activity heatmap')

    await testInfo.attach('MP-154 usage evidence', {
      body: JSON.stringify({
        source: 'loopback mock provider usage payloads',
        sends: Object.fromEntries(plan.map((model) => [model.id, model.sends])),
        baselineRequests: baselineStats.totals.requestCount,
        windowRequests: stats.totals.requestCount,
        windowTokens: stats.totals.totalTokens,
        windowCostUsd: stats.totals.totalCost,
        unpricedRequests: stats.totals.unpricedRequestCount,
        cards: cardSnapshot,
        windows: windowEvidence,
        inkRatios
      }),
      contentType: 'application/json'
    })

    // Step 8: a full app restart keeps the records and the restored Usage controls.
    page = await app.restart()
    await openSettingsSection(page, 'Usage')
    await expect(cardValue('Requests')).toHaveText(cardSnapshot.requests)
    await expect(cardValue('Total tokens')).toHaveText(cardSnapshot.tokens)
    await expect(cardValue('Total cost')).toHaveText(cardSnapshot.cost)
    const restartedAnalysis = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Analysis', exact: true }) })
    await expect(restartedAnalysis.getByRole('button', { name: CHART_LABEL.line, exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    const restartedEntries = restartedAnalysis
      .locator('div.rounded-lg.border')
      .filter({ has: page.getByRole('heading', { name: 'Requests', exact: true }) })
    await expect(restartedEntries.getByText(`${list.total} entries`, { exact: true })).toBeVisible()
    expect((await readWindowList()).total).toBe(list.total)
    await attachScreenshot('MP-154 usage after restart')
  } finally {
    await server.close()
    const current = await app.mainWindow()
    if (originalCache) {
      // Let the debounced cache save flush, then restore the persisted Usage controls and reload.
      await current.waitForTimeout(600)
      await current.evaluate((entries) => {
        const cache = JSON.parse(localStorage.getItem('cs_cache_persist') ?? '{}') as Record<string, unknown>
        for (const [key, entry] of Object.entries(entries)) {
          if (entry.present) cache[key] = entry.value
          else delete cache[key]
        }
        localStorage.setItem('cs_cache_persist', JSON.stringify(cache))
      }, originalCache)
      await current.reload()
      await expect(current.locator('html')).toHaveAttribute('lang', 'en-US')
    }
    await current.evaluate(
      async ({ assistantId, providers, namingEnabled }) => {
        if (namingEnabled !== undefined) await window.api.preference.set('topic.naming.enabled', namingEnabled)
        if (assistantId) {
          const deleted = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!deleted.ok || !deleted.data.deleted) throw new Error('cleanup left the case assistant in the trash')
        }
        for (const providerId of providers) {
          await window.api.dataApi.request({
            id: `mp154-delete-${providerId}`,
            method: 'DELETE',
            path: `/providers/${providerId}`
          })
        }
      },
      { assistantId, providers: [providerA.id, providerB.id], namingEnabled }
    )
  }
}
