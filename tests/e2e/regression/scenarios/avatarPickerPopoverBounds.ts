import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import { MIN_WINDOW_HEIGHT } from '@shared/utils/window'

import {
  CHERRY_IP_COLORS,
  CHERRY_IP_COLOR_IDS,
  DEFAULT_CHERRY_IP_OUTFIT,
  parseCherryIpAvatar,
  parseCherryIpAvatarColor,
  tagCherryIpAvatar,
  type CherryIpColorId
} from '../../../../packages/cherry-avatar/src/presets'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { openAssistantEditor } from '../helpers/assistants'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** `PopoverContent` offsets the popover 4px below its trigger, and Radix reports that space as available height. */
const SIDE_OFFSET = 4
/** #27937 reproduced at the minimum window height; the width keeps the chat layout MP-190 already drives. */
const VIEWPORT = { width: 1280, height: MIN_WINDOW_HEIGHT }
/** `prepareScenario` pins the interface to en-US, so accessible names come from that catalog. */
const colorLabel = (id: CherryIpColorId) => en[`library.config.dialogs.create.avatar_colors.${id}`]
const COLOR_GROUP_LABEL = en['library.config.dialogs.create.avatar_color_group']
const PICKER_LABEL = en['library.config.dialogs.create.avatar_aria']
const EDITOR_TITLE = en['library.config.dialogs.edit.assistant_title']

interface PickerGeometry {
  innerHeight: number
  overflowY: string
  maxHeight: string
  /** Value Radix publishes as `--radix-popover-content-available-height`. */
  availableHeight: string
  side: string | null
  top: number
  bottom: number
  height: number
  clientHeight: number
  scrollHeight: number
  scrollTop: number
  triggerTop: number
  triggerBottom: number
}

interface SwatchStyle {
  label: string | null
  pressed: string | null
  /** Inline `backgroundColor` set from the Cherry IP palette. */
  background: string
  /** Top, right, bottom and left border widths in pixels. */
  borderWidths: number[]
  borderStyles: string[]
  borderColor: string
  boxShadow: string
}

const pixels = (value: string) => Number.parseFloat(value)

/** Alpha of a serialized CSS color: modern `oklch(l c h / a)` or legacy `rgba(r, g, b, a)`; opaque without one. */
function colorAlpha(color: string): number {
  const modern = /\/\s*([\d.]+)\s*\)$/.exec(color)
  if (modern) return Number(modern[1])
  const legacy = /^rgba\(\s*[\d.]+,\s*[\d.]+,\s*[\d.]+,\s*([\d.]+)\s*\)$/.exec(color)
  return legacy ? Number(legacy[1]) : 1
}

/** Tailwind rings paint through box-shadow layers; a stack holding only `0px` lengths paints nothing. */
const paintsShadow = (boxShadow: string) => boxShadow !== 'none' && /(^|\s)-?(?:0*\.)?[1-9]\d*px/.test(boxShadow)

/** The selected swatch is highlighted by its ring alone: no outline on any side. */
function expectSelectedSwatch(swatch: SwatchStyle): void {
  expect(swatch.borderWidths, `${swatch.label}: the selected swatch must not carry the outline`).toEqual([0, 0, 0, 0])
  expect(paintsShadow(swatch.boxShadow), `${swatch.label}: the selected swatch must keep its ring`).toBe(true)
}

/** An unselected swatch shows a solid outline on every side in a visible foreground tint. */
function expectOutlinedSwatch(swatch: SwatchStyle): void {
  for (const width of swatch.borderWidths) expect(width, `${swatch.label}: outline width`).toBeGreaterThanOrEqual(1)
  expect(swatch.borderStyles, `${swatch.label}: outline style`).toEqual(['solid', 'solid', 'solid', 'solid'])
  expect(colorAlpha(swatch.borderColor), `${swatch.label}: the outline must be visible`).toBeGreaterThan(0)
  expect(paintsShadow(swatch.boxShadow), `${swatch.label}: an unselected swatch has no ring`).toBe(false)
}

/** Reads the popover's computed bounds and scroll metrics next to its trigger. */
async function measurePicker(popover: Locator, trigger: Locator): Promise<PickerGeometry> {
  const handle = await trigger.elementHandle()
  if (!handle) throw new Error('The avatar trigger is not mounted')
  return popover.evaluate((element, triggerElement) => {
    const style = getComputedStyle(element)
    const rect = element.getBoundingClientRect()
    const triggerRect = triggerElement.getBoundingClientRect()
    return {
      innerHeight,
      overflowY: style.overflowY,
      maxHeight: style.maxHeight,
      availableHeight: style.getPropertyValue('--radix-popover-content-available-height').trim(),
      side: element.getAttribute('data-side'),
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      scrollTop: element.scrollTop,
      triggerTop: triggerRect.top,
      triggerBottom: triggerRect.bottom
    }
  }, handle)
}

const readSwatches = (colorGroup: Locator): Promise<SwatchStyle[]> =>
  colorGroup.getByRole('button').evaluateAll((buttons) =>
    buttons.map((button) => {
      const style = getComputedStyle(button)
      return {
        label: button.getAttribute('aria-label'),
        pressed: button.getAttribute('aria-pressed'),
        background: (button as HTMLElement).style.backgroundColor,
        borderWidths: [
          style.borderTopWidth,
          style.borderRightWidth,
          style.borderBottomWidth,
          style.borderLeftWidth
        ].map(Number.parseFloat),
        borderStyles: [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle],
        borderColor: style.borderTopColor,
        boxShadow: style.boxShadow
      }
    })
  )

const selectedLabels = (swatches: SwatchStyle[]) => swatches.filter(({ pressed }) => pressed === 'true')

/**
 * A pick can unmount the popover while the editor refetches the assistant; a detached swatch reports empty CSS
 * values, so wait until every swatch yields numeric outline widths before asserting on them.
 */
async function readSettledSwatches(group: Locator): Promise<SwatchStyle[]> {
  let latest: SwatchStyle[] = []
  await expect
    .poll(
      async () => {
        latest = await readSwatches(group)
        if (latest.length === 0) return 'no swatches'
        const unmeasured = latest.filter(({ borderWidths }) => !borderWidths.every(Number.isFinite))
        return unmeasured.length === 0
          ? 'measured'
          : JSON.stringify(unmeasured.map(({ label, borderWidths }) => [label, borderWidths]))
      },
      { message: 'every swatch must report numeric outline widths once the picker settles' }
    )
    .toBe('measured')
  return latest
}

/**
 * Picking a color saves the assistant and the picker can close while the editor refetches it. Reopen the picker
 * when it closed, then wait until the whole palette is rendered and the picked swatch is the only selected one.
 */
async function readPickedSwatches(group: Locator, reopen: () => Promise<void>, label: string): Promise<SwatchStyle[]> {
  let latest: SwatchStyle[] = []
  await expect
    .poll(
      async () => {
        let current = await readSwatches(group)
        if (current.length === 0 && !(await group.isVisible().catch(() => false))) {
          await reopen().catch(() => undefined)
          current = await readSwatches(group)
        }
        latest = current
        if (current.length !== CHERRY_IP_COLOR_IDS.length) return 'incomplete'
        if (!current.every(({ borderWidths }) => borderWidths.every(Number.isFinite))) return 'unmeasured'
        const selected = selectedLabels(current).map(({ label: item }) => item)
        return selected.length === 1 ? selected[0] : 'unselected'
      },
      { message: 'only the picked swatch may be selected once the picker settles' }
    )
    .toBe(label)
  return latest
}

/** Chromium normalizes the inline palette hex to `rgb(...)` once it is rendered, so compare normalized values. */
function normalizeColor(value: string): string {
  const trimmed = value.trim()
  const hex = /^#([0-9a-f]{6})$/i.exec(trimmed)
  if (!hex) return trimmed.toLowerCase().replace(/\s+/g, ' ')
  const int = Number.parseInt(hex[1], 16)
  return `rgb(${(int >> 16) & 255}, ${(int >> 8) & 255}, ${int & 255})`
}

/** Every palette color is rendered once, named from the catalog and filled with its own swatch color. */
function expectPaletteSwatches(swatches: SwatchStyle[]): void {
  expect(swatches.map(({ label }) => label)).toEqual(CHERRY_IP_COLOR_IDS.map(colorLabel))
  CHERRY_IP_COLOR_IDS.forEach((id, index) => {
    expect(normalizeColor(swatches[index].background)).toBe(normalizeColor(CHERRY_IP_COLORS[id].swatch))
  })
}

/**
 * MP-229: the avatar picker popover of the resource edit dialog stays inside the viewport at the minimum window
 * height (#27937). Its max-height is bound to the height Radix reports for the trigger, it scrolls internally
 * down to the color row, every unselected color swatch carries a visible outline (#27936) and the selected
 * swatch keeps its ring without that outline before and after another color is picked.
 */
export async function avatarPickerPopoverBounds(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  const page = mainWindow
  const name = app.resourceName(`Avatar picker bounds ${Date.now()}`)
  const originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  let assistantId: string | undefined
  const screenshot = async (label: string) => {
    const path = testInfo.outputPath(`${label}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(label, { path, contentType: 'image/png' })
  }
  const readAssistant = async (id: string) => {
    const response = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp229-read', method: 'GET', path: `/assistants/${id}` }),
      id
    )
    expect(response.status).toBe(200)
    return AssistantSchema.parse(response.data)
  }
  const editor = () => page.getByRole('dialog', { name: EDITOR_TITLE, exact: true })
  const trigger = () => editor().getByRole('button', { name: PICKER_LABEL, exact: true })
  const popover = () =>
    page
      .locator('[data-slot="popover-content"]')
      .filter({ has: page.getByRole('group', { name: COLOR_GROUP_LABEL, exact: true }) })
  const colorGroup = () => popover().getByRole('group', { name: COLOR_GROUP_LABEL, exact: true })
  const swatch = (id: CherryIpColorId) => colorGroup().getByRole('button', { name: colorLabel(id), exact: true })
  // Radix marks an open tooltip `instant-open` or `delayed-open`, so match the suffix like the product does.
  const openTooltips = () => page.locator('[data-slot="tooltip-content"][data-state*="open"]:visible')
  const openPicker = async () => {
    await trigger().click()
    await expect(popover()).toBeVisible()
    // The entrance animation scales the element, so measure only once it has finished and it is placed.
    await popover().evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
    await expect(popover()).toBeInViewport()
  }

  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Real Electron UI (Edit Assistant dialog and its avatar picker popover), real IPC (assistant.set_avatar) ' +
        'and DataApi. The case assistant is seeded through DataApi and removed afterwards; no model, network or ' +
        'external service is involved. The window viewport is emulated at the minimum window height.'
    },
    {
      type: 'uncovered',
      description:
        'The same picker serves the New Assistant quick-entry strip and the agent editor; only the assistant ' +
        'editor popover is opened. The dark-theme outline (dark:border-foreground/65) is not exercised because ' +
        'the scenario keeps the runner default theme, and image upload needs the native file chooser.'
    }
  )

  let bodyFailure: unknown
  try {
    await page.setViewportSize(VIEWPORT)
    const created = await page.evaluate(
      (name) => window.api.dataApi.request({ id: 'mp229-create', method: 'POST', path: '/assistants', body: { name } }),
      name
    )
    expect(created.status).toBe(201)
    const id = AssistantSchema.parse(created.data).id
    assistantId = id
    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    const topics = await showConversationSidebar(chat)
    const group = topics.locator('[data-ui~="chat.group-header"]').filter({ hasText: name }).first()
    // The topic list is virtualized: the group row only exists once scrolled into the window.
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
    await openAssistantEditor(page, name)
    await openPicker()

    await test.step('1) The popover is bounded by the height available below the avatar and overflows inside', async () => {
      const geometry = await measurePicker(popover(), trigger())
      await testInfo.attach('MP-229 popover geometry', {
        body: JSON.stringify(geometry, null, 2),
        contentType: 'application/json'
      })
      expect(geometry.side, 'the popover opens below the avatar').toBe('bottom')
      expect(geometry.overflowY).toBe('auto')
      expect(geometry.availableHeight, 'Radix must publish the available height').toMatch(/^\d+(\.\d+)?px$/)
      expect(pixels(geometry.maxHeight), 'max-height must be bound to the available height').toBeCloseTo(
        pixels(geometry.availableHeight),
        0
      )
      expect(pixels(geometry.availableHeight), 'available height is the space below the trigger').toBeCloseTo(
        geometry.innerHeight - geometry.triggerBottom - SIDE_OFFSET,
        -1
      )
      expect(geometry.height).toBeLessThanOrEqual(pixels(geometry.maxHeight) + 1)
      expect(geometry.top).toBeGreaterThanOrEqual(0)
      expect(geometry.bottom, 'the popover must not run past the window').toBeLessThanOrEqual(geometry.innerHeight)
      // At the minimum window height the Cherry IP panel is taller than that space, so it has to scroll.
      expect(geometry.scrollHeight).toBeGreaterThan(geometry.clientHeight)
      expect(geometry.scrollTop).toBe(0)
      await screenshot('MP-229 popover bounded below the avatar')
    })

    await test.step('2) Every unselected swatch is outlined and the selected one keeps only its ring', async () => {
      const swatches = await readSettledSwatches(colorGroup())
      expectPaletteSwatches(swatches)
      const selected = selectedLabels(swatches)
      expect(selected).toHaveLength(1)
      const currentColor = parseCherryIpAvatarColor((await readAssistant(id)).emoji)
      expect(selected[0].label).toBe(colorLabel(currentColor))
      for (const style of swatches) {
        if (style.pressed === 'true') expectSelectedSwatch(style)
        else expectOutlinedSwatch(style)
      }
    })

    await test.step('3) A wheel scroll inside the popover reaches its color row', async () => {
      const box = await popover().boundingBox()
      if (!box) throw new Error('The avatar popover has no layout')
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      const scrolledToEnd = () =>
        popover().evaluate(
          (element) => element.scrollTop > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight - 1
        )
      await expect
        .poll(
          async () => {
            await page.mouse.wheel(0, 240)
            return scrolledToEnd()
          },
          { timeout: 10_000, message: 'Wheel scrolling must reach the end of the avatar popover' }
        )
        .toBe(true)
      const geometry = await measurePicker(popover(), trigger())
      expect(geometry.top).toBeGreaterThanOrEqual(0)
      expect(geometry.bottom).toBeLessThanOrEqual(geometry.innerHeight)
      await expect(colorGroup()).toBeInViewport({ ratio: 1 })
      for (const id of CHERRY_IP_COLOR_IDS) await expect(swatch(id)).toBeInViewport({ ratio: 1 })
      await screenshot('MP-229 color row reached by scrolling the popover')
    })

    await test.step('4) Picking another color moves the ring and hands the outline to the previous color', async () => {
      const before = await readAssistant(id)
      const currentColor = parseCherryIpAvatarColor(before.emoji)
      const target = CHERRY_IP_COLOR_IDS.find((color) => color !== currentColor)!
      await swatch(target).click()
      // The editor saves the pick and refetches the assistant; the picker can close while it realigns, so wait
      // for the saved value and reopen the picker before measuring the moved ring.
      await expect
        .poll(async () => parseCherryIpAvatarColor((await readAssistant(id)).emoji), {
          message: 'the picked color must be saved'
        })
        .toBe(target)
      const swatches = await readPickedSwatches(colorGroup(), openPicker, colorLabel(target))
      expectPaletteSwatches(swatches)
      for (const style of swatches) {
        if (style.label === colorLabel(target)) expectSelectedSwatch(style)
        else expectOutlinedSwatch(style)
      }
      const saved = await readAssistant(id)
      expect(saved.emoji).toBe(tagCherryIpAvatar(parseCherryIpAvatar(before.emoji) ?? DEFAULT_CHERRY_IP_OUTFIT, target))
      await screenshot('MP-229 ring moved to the picked color')
    })

    await test.step('5) Escape closes only the popover and the editor still closes normally', async () => {
      // Picking a color can close the picker while the assistant refetches, so reopen it before testing Escape.
      if (!(await popover().isVisible())) await openPicker()
      // The picked swatch still shows its tooltip; leave it so Escape reaches the popover layer, not the tooltip.
      const box = await popover().boundingBox()
      if (!box) throw new Error('The avatar popover has no layout')
      await page.mouse.move(box.x + box.width / 2, box.y + 6)
      await expect(openTooltips()).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(popover()).toBeHidden()
      await expect(editor()).toBeVisible()
      await editor().getByRole('button', { name: en['common.close'], exact: true }).click()
      await expect(editor()).toBeHidden()
    })
  } catch (error) {
    bodyFailure = error
    throw error
  } finally {
    await page.setViewportSize(originalViewport).catch(() => undefined)
    if (assistantId) {
      try {
        const removed = (await page.evaluate(
          (assistantId) =>
            window.api.ipcApi.request('trash.assistant.delete_permanently', {
              assistantId,
              deleteTopics: true
            }),
          assistantId
        )) as IpcResult<{ deleted: boolean }>
        if (!removed.ok || !removed.data.deleted) throw new Error(`cleanup left assistant ${assistantId} behind`)
        const reread = await page.evaluate(
          (id) => window.api.dataApi.request({ id: 'mp229-cleanup-verify', method: 'GET', path: `/assistants/${id}` }),
          assistantId
        )
        if (reread.status !== 404) throw new Error(`cleanup left assistant ${assistantId} readable`)
      } catch (error) {
        if (bodyFailure === undefined) throw error
        testInfo.annotations.push({ type: 'cleanup', description: `cleanup failed: ${String(error)}` })
      }
    }
  }
}
