import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { builtinAssistantAgent, openAgentFiles, selectAgentWorkspace, startNewAgentTask } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

/** Marks the inactive overlays this scenario appends to the page; they are removed when the case ends. */
const INJECTED_OVERLAY = 'data-mp185-inactive-overlay'
const NEW_TAB_KEY = 'new-tab:right'
const CUSTOMIZE_DIALOG = 'workbench-customize-dialog'

interface OverlayNode {
  readonly role: string | null
  readonly state: string | null
  readonly testId: string | null
  readonly inertOrHidden: boolean
  readonly injected: boolean
  readonly display: string
}

/** Every dialog, alertdialog and menu node still in the DOM when New tab is requested, with its visibility facts. */
function describeOverlays(page: Page): Promise<OverlayNode[]> {
  return page.evaluate(
    (attribute) =>
      Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')).map((node) => ({
        role: node.getAttribute('role'),
        state: node.getAttribute('data-state'),
        testId: node.getAttribute('data-testid'),
        inertOrHidden: node.hasAttribute('inert') || node.hasAttribute('hidden') || node.hasAttribute('aria-hidden'),
        injected: node.closest(`[${attribute}]`) !== null,
        display: getComputedStyle(node).display
      })),
    INJECTED_OVERLAY
  )
}

/** Where keyboard focus is: the launcher itself, the first overlay ancestor, or the focused element's tag. */
function readFocusOwner(page: Page): Promise<string> {
  return page.evaluate(() => {
    const active = document.activeElement
    if (!active) return 'none'
    const surface = active.closest(
      '[data-testid="agent-workbench-launcher"], [role="dialog"], [role="alertdialog"], [role="menu"]'
    )
    if (!surface) return `other:${active.tagName.toLowerCase()}`
    const role = surface.getAttribute('role')
    return role ? `${role}:${surface.getAttribute('data-testid') ?? ''}` : 'launcher'
  })
}

/** React runs the launcher's focus effect after the commit Playwright observes; let two frames pass first. */
function settleFrames(page: Page): Promise<void> {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        setTimeout(resolve, 1_000)
      })
  )
}

/**
 * MP-185: once a tool tab is open, requesting the New tab launcher hands keyboard focus to it even while closed
 * dialogs or menus remain in the DOM, so the launcher's single-letter tool shortcuts work right away
 * (PR #28471, issue #28324: the kept-mounted model selector used to swallow the focus request).
 */
export async function agentWorkbenchLauncherFocus(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const focusOwner = () => readFocusOwner(page)
  testInfo.annotations.push(
    {
      type: 'uncovered',
      description:
        'Closing the last workbench tab does not open the New tab launcher in this build: closeWorkbenchTab collapses ' +
        'the group and closeTabKey moves focus to the workbench toggle. The launcher is reached through the New tab (+) ' +
        'button instead, which is the path PR #28471 verified; focus after closing the last tab is not asserted.'
    },
    {
      type: 'uncovered',
      description:
        'The terminal dock hint handoff (showAnchoredHint requires the active tab) is not exercised: it needs a spawned ' +
        'workbench terminal, a bottom-dock-feasible window height and the shared agent.workbench.hints preference still ' +
        'undismissed. It stays covered by the renderer test "hands focus to New tab when leaving the terminal dock hint".'
    }
  )

  try {
    await test.step('1) Open an Agent task and dismiss the Select Model popover', async () => {
      await ensureCustomChatProvider(app, page)
      await closeSettings(page)
      await startNewAgentTask(page, (await builtinAssistantAgent(page)).name)
      const view = page.locator('[data-ui~="agent.view"]:visible').first()
      const model = view
        .getByRole('button', { name: en['button.select_model'], exact: true })
        .or(view.locator('button:has(span[title*=" | "])'))
        .first()
      await expect(model).toBeVisible()
      await model.click()
      const selector = page.locator('[data-testid="model-selector-content"]:visible')
      await expect(selector).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(selector).toHaveCount(0)
    })

    await test.step('2) Keep closed dialogs and menus in the DOM, as a kept-mounted selector leaves behind', async () => {
      // The product's own menus unmount on close, so the inactive menu is appended here like in the renderer test.
      await page.evaluate((attribute) => {
        const append = (node: HTMLElement, attributes: Record<string, string>) => {
          for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
          node.setAttribute(attribute, '')
          document.body.append(node)
        }
        const hiddenAlert = document.createElement('div')
        hiddenAlert.setAttribute('role', 'alertdialog')
        const hiddenWrapper = document.createElement('div')
        hiddenWrapper.style.display = 'none'
        hiddenWrapper.append(hiddenAlert)
        append(document.createElement('div'), { role: 'dialog', 'data-state': 'closed', hidden: '', inert: '' })
        append(document.createElement('div'), { role: 'menu', 'data-state': 'closed' })
        append(hiddenWrapper, {})
      }, INJECTED_OVERLAY)
      await expect(page.locator(`[${INJECTED_OVERLAY}]`)).toHaveCount(3)
    })

    const pane = await test.step('3) Open the Files tool tab as the current tab', async () => {
      await selectAgentWorkspace(app, page)
      const pane = await openAgentFiles(page)
      const filesTab = pane
        .getByTestId('agent-resource-header')
        .getByRole('tab', { name: en['agent.right_pane.tabs.files'], exact: true })
      await expect(filesTab).toHaveAttribute('aria-selected', 'true')
      await expect(pane.getByTestId('agent-workbench-launcher')).toHaveCount(0)
      return pane
    })
    const header = pane.getByTestId('agent-resource-header')
    const launcher = pane.getByTestId('agent-workbench-launcher')
    const group = pane.getByTestId('agent-workbench-right-group')
    const newTab = header.getByRole('tab', { name: en['agent.workbench.new_tab'], exact: true })
    const plus = header.getByTestId('agent-resources-plus')

    await test.step('4) New tab (+) moves keyboard focus into the launcher without another click', async () => {
      await testInfo.attach('overlay inventory before New tab request', {
        body: JSON.stringify(await describeOverlays(page), null, 2),
        contentType: 'application/json'
      })
      await plus.click()
      await expect(launcher).toBeVisible()
      await expect(newTab).toHaveAttribute('aria-selected', 'true')
      // Before the fix a closed dialog in the DOM swallowed this request and focus stayed on the + button.
      await expect.poll(focusOwner, 'focus must land in the launcher on its own').toBe('launcher')
      await expect(launcher).toBeFocused()
      await screenshot('MP-185 launcher focused after New tab request')
    })

    await test.step('5) The Browser quick key opens Browser from the focused launcher', async () => {
      const quickKey = launcher.getByTestId('workbench-tool-shortcut-browser')
      await expect(quickKey).toHaveText(/^[A-Z]$/)
      const key = (await quickKey.textContent())?.trim().toLowerCase() ?? ''
      expect(key, 'the tile Kbd must be one letter, pressed without modifiers').toMatch(/^[a-z]$/)
      await page.keyboard.press(key)
      await expect(header.locator('[data-workbench-tab-key^="browser:"]')).toHaveAttribute(
        'data-workbench-tab-active',
        'true'
      )
      await expect(newTab).toHaveCount(0)
      await expect(launcher).toHaveCount(0)
      await expect(group.getByRole('combobox', { name: en['webview.navigation.address'], exact: true })).toBeVisible()
      // Files stays open: either as an inactive tab in the strip or, when the strip only fits the active tab, in overflow.
      const filesRow = header.locator('[data-workbench-tab-key="files"]')
      if (await filesRow.count()) {
        await expect(filesRow).toHaveAttribute('data-workbench-tab-active', 'false')
      } else {
        await header.getByRole('button', { name: 'All tabs', exact: true }).click()
        await expect(page.getByRole('menuitem', { name: en['agent.right_pane.tabs.files'], exact: true })).toBeVisible()
        await page.keyboard.press('Escape')
      }
      await screenshot('MP-185 Browser opened from the launcher quick key')
    })

    await test.step('6) An open dialog keeps focus when New tab is requested underneath it', async () => {
      await header.getByTestId('workbench-more-button').click()
      await page.getByTestId('workbench-customize-action').click()
      const dialog = page.getByTestId(CUSTOMIZE_DIALOG)
      await expect(dialog).toBeVisible()
      await expect(dialog).toHaveAttribute('data-state', 'open')
      // The closed menu returns focus to its trigger; wait for that before requesting New tab underneath the dialog.
      await expect(page.getByTestId('workbench-customize-action')).toHaveCount(0)
      await expect.poll(focusOwner).toBe(`dialog:${CUSTOMIZE_DIALOG}`)
      // A pointer click would dismiss the dialog before reaching +, so the request is dispatched like the renderer test.
      await plus.dispatchEvent('click')
      await expect(header.locator(`[data-workbench-tab-key="${NEW_TAB_KEY}"]`)).toHaveAttribute(
        'data-workbench-tab-active',
        'true'
      )
      await expect(launcher).toBeVisible()
      await settleFrames(page)
      expect(await focusOwner(), 'a visible dialog must keep focus').toBe(`dialog:${CUSTOMIZE_DIALOG}`)
      await expect(launcher).not.toBeFocused()
      await screenshot('MP-185 Customize dialog keeps focus over the requested New tab')
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
    })
  } finally {
    await page
      .evaluate(
        (attribute) => document.querySelectorAll(`[${attribute}]`).forEach((node) => node.remove()),
        INJECTED_OVERLAY
      )
      .catch(() => undefined)
  }
}
