import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { PluginCatalogItem, PluginInstallPreview } from '@shared/ipc/schemas/plugin'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { openPluginsLibrary } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

const EXPAND = en['common.expand']
const COLLAPSE = en['common.collapse']
const BACK_TO_PLUGINS = en['settings.plugins.back']
/** Zoom and platform font metrics leave sub-pixel differences between scroll and client sizes. */
const SUBPIXEL_TOLERANCE = 1

const LONG_PLUGIN_ID = 'mp216-long-description'
const SHORT_PLUGIN_ID = 'mp216-short-description'
/** About 8,000 CSS pixels at the 13px description font: more than three lines at any width the detail column takes. */
const LONG_URL = `https://docs.example.com/mp-216/${'a'.repeat(1200)}#anchor`
const LONG_DESCRIPTION = `Cherry Studio 插件详情描述溢出回归用例 MP-216 (long URL description). The address below has no break opportunity and must stay readable to its trailing anchor after Expand: ${LONG_URL}`
const SHORT_DESCRIPTION = 'Short description fits (MP-216)'

interface DescriptionMetrics {
  text: string
  scrollWidth: number
  clientWidth: number
  scrollHeight: number
  clientHeight: number
  height: number
  lineHeight: number
  overflowWrap: string
  userSelect: string
  lineClamp: string
}

const readDescriptionMetrics = (description: Locator) =>
  description.evaluate((element): DescriptionMetrics => {
    const style = getComputedStyle(element)
    return {
      text: element.textContent ?? '',
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      overflowWrap: style.overflowWrap,
      userSelect: style.userSelect,
      lineClamp: style.webkitLineClamp
    }
  })

/** Same predicate as the detail page: a description is clipped when either axis overflows its box. */
const isClipped = ({ scrollWidth, clientWidth, scrollHeight, clientHeight }: DescriptionMetrics) =>
  scrollWidth - clientWidth > SUBPIXEL_TOLERANCE || scrollHeight - clientHeight > SUBPIXEL_TOLERANCE

function expectClipped(metrics: DescriptionMetrics, subject: string) {
  expect(
    isClipped(metrics),
    `${subject} must overflow its collapsed box (${metrics.scrollWidth}x${metrics.scrollHeight} content in ${metrics.clientWidth}x${metrics.clientHeight})`
  ).toBe(true)
}

function expectFullyShown(metrics: DescriptionMetrics, subject: string) {
  expect(metrics.scrollWidth, `${subject} must not be clipped horizontally`).toBeLessThanOrEqual(
    metrics.clientWidth + SUBPIXEL_TOLERANCE
  )
  expect(metrics.scrollHeight, `${subject} must not be clipped vertically`).toBeLessThanOrEqual(
    metrics.clientHeight + SUBPIXEL_TOLERANCE
  )
}

async function writePluginFixture(directory: string, id: string, displayName: string, description: string) {
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'plugin.json'),
    JSON.stringify({ name: id, version: '1.0.0', displayName, description })
  )
}

const listPlugins = (page: Page) =>
  page.evaluate(async () => {
    const result = (await window.api.ipcApi.request('plugin.catalog')) as IpcResult<PluginCatalogItem[]>
    if (!result.ok) throw new Error(`plugin.catalog failed: ${result.error.message}`)
    return result.data.map(({ id, display }) => ({ id, longDescription: display.longDescription }))
  })

const FIXTURES = [
  [LONG_PLUGIN_ID, LONG_DESCRIPTION],
  [SHORT_PLUGIN_ID, SHORT_DESCRIPTION]
] as const

/** Same requests as the Install Plugin → Local Folder dialog (Preview, then Install). */
const installPlugin = (page: Page, directory: string) =>
  page.evaluate(async (target) => {
    const preview = (await window.api.ipcApi.request('plugin.install.preview', {
      kind: 'local_dir',
      target
    })) as IpcResult<PluginInstallPreview>
    if (!preview.ok) throw new Error(`plugin.install.preview failed: ${preview.error.message}`)
    const installed = (await window.api.ipcApi.request('plugin.install.confirm', {
      previewId: preview.data.previewId
    })) as IpcResult<PluginCatalogItem>
    if (!installed.ok) throw new Error(`plugin.install.confirm failed: ${installed.error.message}`)
    return installed.data
  }, directory)

async function uninstallPlugin(page: Page, pluginId: string) {
  const result = (await page.evaluate(
    (id) => window.api.ipcApi.request('plugin.uninstall', { pluginId: id }),
    pluginId
  )) as IpcResult<void>
  if (!result.ok) throw new Error(`plugin.uninstall(${pluginId}) failed: ${result.error.message}`)
}

/**
 * MP-216: a plugin detail description holding one unbroken URL shows Expand although its collapsed
 * preview stays three lines tall (PR #28491). Expand reveals the complete text down to the trailing
 * anchor, wrapped inside the column and selectable; Collapse restores the three-line preview, and a
 * description that fits shows no control at all.
 */
export async function pluginDescriptionOverflow(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  const longName = app.resourceName('Long URL description')
  const shortName = app.resourceName('Short description')
  const fixtureRoot = join(app.paths.fixtures, 'plugins')
  const installed: string[] = []
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Two plugin packages are written under the run fixtures directory and installed through the same plugin.install.preview and plugin.install.confirm requests as the Install Plugin (Local Folder) dialog. No network, model or account is involved; every assertion reads the real Plugins list and detail page.'
    },
    {
      type: 'uncovered',
      description:
        'A horizontally clipped three-line box (scrollWidth above clientWidth with equal heights) cannot be produced in the real renderer: wrap-anywhere, which is part of the fix, breaks the unbroken URL so the collapsed preview overflows vertically and the same predicate shows Expand. The horizontal branch of that predicate stays covered by the renderer unit test only (PluginsSettings.test.tsx, "expands and reclamps a horizontally clipped URL even when both heights are 60px").'
    }
  )
  let bodyFailed = true
  const listedIds = async () => new Set((await listPlugins(page)).map(({ id }) => id))
  try {
    // Step 1: generate one plugin whose description carries a 1,200-character unbroken URL and one short control.
    await writePluginFixture(join(fixtureRoot, LONG_PLUGIN_ID), LONG_PLUGIN_ID, longName, LONG_DESCRIPTION)
    await writePluginFixture(join(fixtureRoot, SHORT_PLUGIN_ID), SHORT_PLUGIN_ID, shortName, SHORT_DESCRIPTION)
    const existing = await listedIds()
    for (const [id, description] of FIXTURES) {
      // A leftover from an earlier run with the same text is reused; anything else is replaced by the current fixture.
      const leftover = (await listPlugins(page)).find((plugin) => plugin.id === id)
      if (leftover?.longDescription === description) continue
      if (leftover) await uninstallPlugin(page, id)
      const item = await installPlugin(page, join(fixtureRoot, id))
      expect(item.id, 'The installed catalog entry must keep the generated description').toBe(id)
      expect(item.display.longDescription).toBe(description)
      installed.push(id)
    }
    expect(await listedIds(), 'Both plugins must be listed before the UI is read').toEqual(
      new Set([...existing, LONG_PLUGIN_ID, SHORT_PLUGIN_ID])
    )
    // A fresh document drops any catalog cached before the installs.
    await page.reload()
    await prepareScenario(page)

    // Step 2: the collapsed three-line preview still offers Expand.
    const library = await openPluginsLibrary(page)
    // The Extensions sidebar also lists recent installs by display name; only the catalog row opens the detail page.
    const catalogRow = (name: string) =>
      library.getByRole('list', { name: 'Plugins', exact: true }).getByRole('button', { name, exact: true })
    await catalogRow(longName).click()
    const detail = page.locator('[data-ui~="extensions.view"]:visible')
    await expect(detail.getByRole('heading', { name: longName, exact: true, level: 1 })).toBeVisible()
    const description = detail.getByText(LONG_DESCRIPTION, { exact: true })
    await expect(description).toBeVisible()
    const expand = detail.getByRole('button', { name: EXPAND, exact: true })
    await expect(expand, 'Expand must appear for the description clipped by its long URL').toBeVisible()
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    const collapsed = await readDescriptionMetrics(description)
    await testInfo.attach('MP-216 collapsed description metrics', {
      body: JSON.stringify({ collapsed }, null, 2),
      contentType: 'application/json'
    })
    expect(collapsed.text).toBe(LONG_DESCRIPTION)
    expect(collapsed.lineClamp, 'The preview keeps the three-line clamp').toBe('3')
    expect(
      Math.abs(collapsed.clientHeight - 3 * collapsed.lineHeight),
      'The collapsed preview is exactly three lines tall'
    ).toBeLessThanOrEqual(SUBPIXEL_TOLERANCE)
    expectClipped(collapsed, 'The long URL description')
    await screenshot('MP-216 three-line preview offers Expand')

    // Step 3: Expand reveals the whole text, wrapped and selectable; Collapse restores the preview.
    await expand.click()
    const collapse = detail.getByRole('button', { name: COLLAPSE, exact: true })
    await expect(collapse).toHaveAttribute('aria-expanded', 'true')
    await expect(detail.getByRole('button', { name: EXPAND, exact: true })).toHaveCount(0)
    const expanded = await readDescriptionMetrics(description)
    await testInfo.attach('MP-216 expanded description metrics', {
      body: JSON.stringify({ expanded }, null, 2),
      contentType: 'application/json'
    })
    expect(expanded.text, 'The expanded text ends with the URL tail and its #anchor').toBe(LONG_DESCRIPTION)
    expect(expanded.lineClamp, 'The clamp is removed while expanded').toBe('none')
    expect(expanded.overflowWrap, 'The description wraps anywhere so the URL breaks inside the column').toBe('anywhere')
    expect(expanded.userSelect, 'The description opts back into text selection').toBe('text')
    expectFullyShown(expanded, 'The expanded description')
    expect(expanded.height, 'The URL wraps onto more than the three preview lines').toBeGreaterThan(
      3 * expanded.lineHeight
    )
    // Centre the paragraph so a sticky header cannot cover its first line, then drag from the first to the last character.
    const ends = await description.evaluate((element) => {
      element.scrollIntoView({ block: 'center' })
      const node = element.firstChild as Text
      const range = document.createRange()
      const edge = (start: number, end: number) => {
        range.setStart(node, start)
        range.setEnd(node, end)
        const box = range.getBoundingClientRect()
        const x = start === 0 ? box.left + 1 : box.right - 1
        const y = box.top + box.height / 2
        return { x, y, covered: element.contains(document.elementFromPoint(x, y)) }
      }
      return { first: edge(0, 1), last: edge(node.data.length - 1, node.data.length) }
    })
    expect(
      [ends.first.covered, ends.last.covered],
      'The first and last character of the description must be unobstructed for the drag'
    ).toEqual([true, true])
    await page.mouse.move(ends.first.x, ends.first.y)
    await page.mouse.down()
    await page.mouse.move(ends.last.x, ends.last.y, { steps: 12 })
    await page.mouse.up()
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(selected, 'Dragging across the description must select the complete text').toBe(LONG_DESCRIPTION)
    await screenshot('MP-216 expanded description wraps and selects')

    await collapse.click()
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    await expect(collapse).toHaveCount(0)
    const collapsedAgain = await readDescriptionMetrics(description)
    expect(collapsedAgain.text).toBe(LONG_DESCRIPTION)
    expect(collapsedAgain.lineClamp, 'Collapse restores the three-line clamp').toBe('3')
    expectClipped(collapsedAgain, 'The re-collapsed description')

    // Step 4: a description that fits shows no Expand control.
    await detail.getByRole('button', { name: BACK_TO_PLUGINS, exact: true }).click()
    await catalogRow(shortName).click()
    await expect(detail.getByRole('heading', { name: shortName, exact: true, level: 1 })).toBeVisible()
    const shortDescription = detail.getByText(SHORT_DESCRIPTION, { exact: true })
    await expect(shortDescription).toBeVisible()
    await expect(detail.getByRole('button', { name: EXPAND, exact: true })).toHaveCount(0)
    await expect(detail.getByRole('button', { name: COLLAPSE, exact: true })).toHaveCount(0)
    const fitted = await readDescriptionMetrics(shortDescription)
    expect(fitted.text).toBe(SHORT_DESCRIPTION)
    expect(fitted.clientHeight, 'The short description stays on one line').toBeLessThanOrEqual(
      fitted.lineHeight + SUBPIXEL_TOLERANCE
    )
    expect(isClipped(fitted), 'The short description is not clipped').toBe(false)
    await screenshot('MP-216 short description shows no Expand')
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      for (const id of installed) await uninstallPlugin(page, id)
      const remaining = [...(await listedIds())].filter((id) => installed.includes(id))
      expect(remaining, 'Uninstall must remove the generated plugins again').toEqual([])
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-216 cleanup after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
