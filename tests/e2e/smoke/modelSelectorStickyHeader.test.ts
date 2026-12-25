import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'

import { closeElectronApp, expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'
import {
  failureEvidence,
  findRow,
  hit,
  jsonEvidence,
  namedRow,
  naturalStart,
  prepareStickyShell,
  rowState,
  screenshot,
  scroll,
  stickyWindow
} from './utils/stickySmoke'
import { uiLocator } from './utils/uiLocator'

const test = base.extend<{ stickyProfile: string }>({
  stickyProfile: async ({}, use, info) => {
    mkdirSync(info.outputDir, { recursive: true })
    const profile = mkdtempSync(info.outputPath('model-profile-'))
    const previous = process.env.CS_DEV_PROFILE_ROOT
    process.env.CS_DEV_PROFILE_ROOT = profile
    try {
      await use(profile)
    } finally {
      if (previous === undefined) delete process.env.CS_DEV_PROFILE_ROOT
      else process.env.CS_DEV_PROFILE_ROOT = previous
      rmSync(profile, { recursive: true, force: true })
    }
  },
  electronApp: async ({ stickyProfile }, use) => {
    const env = { ...process.env, CS_DEV_PROFILE_ROOT: stickyProfile, NODE_ENV: 'development' }
    Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
    const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
    try {
      await use(app)
    } finally {
      await closeElectronApp(app)
    }
  },
  mainWindow: async ({ electronApp }, use, info) => {
    const page = await stickyWindow(electronApp)
    try {
      await use(page)
    } finally {
      await failureEvidence(page, info)
    }
  }
})

test('ModelSelector keeps each provider group header pinned while its models scroll', async ({
  mainWindow: page
}, info) => {
  test.setTimeout(180_000)
  const positions: unknown[] = []
  const evidence: Record<string, unknown> = { profile: process.env.CS_DEV_PROFILE_ROOT, positions }
  try {
    await prepareStickyShell(page)
    await page.evaluate(async () => {
      const request = async (method: 'POST' | 'PATCH', path: string, body: unknown) => {
        const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method, path, body })
        if (response.error || response.status >= 400) throw new Error(JSON.stringify({ path, response }))
      }
      const run = Date.now()
      for (const group of ['A', 'B']) {
        const providerId = `sticky-smoke-${group.toLowerCase()}-${run}`
        const name = `Sticky Provider ${group}`
        await request('POST', '/providers', { providerId, name, defaultChatEndpoint: 'openai-chat-completions' })
        await request('PATCH', `/providers/${providerId}`, { isEnabled: true })
        await request('POST', `/providers/${providerId}/api-keys`, { key: 'sk-e2e-placeholder', label: 'e2e' })
        await request(
          'POST',
          '/models',
          Array.from({ length: 20 }, (_, i) => ({
            providerId,
            modelId: `model-${String(i + 1).padStart(2, '0')}`,
            name: `${name} model ${String(i + 1).padStart(2, '0')}`,
            endpointTypes: ['openai-chat-completions']
          }))
        )
      }
    })
    await prepareStickyShell(page)
    await openSettings(page)
    await expect(uiLocator(page, 'settings.view')).toBeVisible()
    await uiLocator(page, 'settings.navigation').getByText('Default Model', { exact: true }).click()
    await expect(uiLocator(page, 'settings.content')).toBeVisible()
    const trigger = page.locator('#setting-model-default-assistant-model').getByRole('button')
    await trigger.click()
    const selector = page.getByTestId('model-selector-content').filter({ visible: true })
    await expect(selector).toBeVisible()

    const list = selector.getByRole('listbox').locator('.dynamic-virtual-list')
    await expect(list).toBeVisible()

    const checkGroup = async (name: string) => {
      await scroll(list, 0)
      const head = namedRow(list, name)
      // Measure the header in normal flow before scrolling it into the sticky slot.
      const start = Math.round((await head.count()) ? (await rowState(head)).top : (await naturalStart(list, name)).a)
      await scroll(list, start)
      await expect(head, `${name} header must render above its models`).toBeVisible()
      const atTop = await rowState(head)
      expect.soft(Math.abs(atTop.top), `${name}: header sits at the list top`).toBeLessThanOrEqual(2)
      const firstRow = namedRow(list, `${name} model 01`)
      await expect(firstRow).toBeVisible()
      const firstModel = await rowState(firstRow)
      expect(firstModel.index, `${name}: the first model starts right below the header`).toBe(atTop.index + 1)
      const maxScroll = await list.evaluate((el: HTMLElement) => el.scrollHeight - el.clientHeight)
      const withinGroup = Math.min(start + 320, maxScroll)
      expect(withinGroup - start, `${name} needs a scrollable tail`).toBeGreaterThan(160)
      await scroll(list, withinGroup)
      const atEnd = await rowState(head)
      expect(atEnd.index, `${name}: header row is the same row after scrolling`).toBe(atTop.index)
      expect.soft(Math.abs(atEnd.top), `${name}: header stays pinned at the list top`).toBeLessThanOrEqual(2)
      const overlap = await hit(list, 4)
      expect(overlap.index, `${name}: the pinned header owns the top slot`).toBe(atEnd.index)
      const below = await hit(list, atEnd.height + 4)
      // The models between the first and the last one scroll underneath the pinned header.
      expect(below.index, `${name}: a later model row is below the pinned header`).toBeGreaterThan(atEnd.index)
      expect(below.text, `${name}: the rows below the pinned header stay models of this group`).toContain(
        `${name} model`
      )
      const lastRow = await findRow(list, `${name} model 20`)
      await lastRow.scrollIntoViewIfNeeded()
      await expect(lastRow, `${name}: the tail of the group is reachable`).toBeVisible()
      positions.push({ name, start, withinGroup, atTop, atEnd, overlap, below, firstModel, maxScroll })
      await screenshot(page, info, `group-${name.at(-1)}`)
    }

    await checkGroup('Sticky Provider A')
    await checkGroup('Sticky Provider B')

    const selectedName = 'Sticky Provider B model 18'
    await scroll(list, 0)
    const selected = await findRow(list, selectedName)
    await selected.getByText(selectedName, { exact: true }).click()
    await expect(list).toBeHidden()
    await expect(trigger).toContainText(selectedName)

    await trigger.click()
    await selector.getByTestId('model-selector-search').fill('Sticky Provider')
    await scroll(list, 0)
    const first = await hit(list, 4)
    expect(first.text).toMatch(/Sticky Provider [AB]/)
    const outgoing = first.text?.includes('Sticky Provider A') ? 'Sticky Provider A' : 'Sticky Provider B'
    const incoming = outgoing === 'Sticky Provider A' ? 'Sticky Provider B' : 'Sticky Provider A'
    const { a: boundary } = await naturalStart(list, incoming)
    const outgoingHeader = namedRow(list, outgoing)
    const header = namedRow(list, incoming)
    const nextModel = namedRow(list, `${incoming} model 01`)
    const headerHeight = (await rowState(header)).height

    await scroll(list, Math.round(boundary - headerHeight - 4))
    expect((await hit(list, 4)).text).toContain(outgoing)
    for (const offset of [0, headerHeight + 1]) {
      await scroll(list, Math.round(boundary + offset))
      const incomingHeader = await rowState(header)
      const incomingModel = await rowState(nextModel)
      const headerHit = await hit(list, 4)
      const exposedModelTop = Math.max(incomingHeader.top + incomingHeader.height, incomingModel.top)
      const modelHit = await hit(list, exposedModelTop + 2)
      positions.push({ outgoing, incoming, boundary, offset, incomingHeader, incomingModel, headerHit, modelHit })
      expect(headerHit.index, 'The incoming provider owns the sticky header slot').toBe(incomingHeader.index)
      if (await outgoingHeader.count()) {
        const old = await rowState(outgoingHeader)
        expect(old.top + old.height, 'The old header ends above the exposed part of the new model').toBeLessThanOrEqual(
          exposedModelTop + 1
        )
      }
      expect(modelHit.index, 'The outgoing header must leave the incoming provider’s first model reachable').toBe(
        incomingModel.index
      )
    }
    await screenshot(page, info, 'search-handoff')
  } finally {
    await jsonEvidence(info, 'model-selector-sticky', evidence)
  }
})
