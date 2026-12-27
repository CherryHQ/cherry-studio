import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { dismissOnboarding, revealGlobalSidebar, selectSidebarApp } from '../helpers/navigation'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const PREFERENCE_KEY = 'ui.tabs.connected'
const TAB_STYLE_ATTRIBUTE = 'data-connected-tabs'

/**
 * MP-208: tabs float by default; Settings → Labs offers Floating / Connected and saves the choice in
 * `ui.tabs.connected`. The shell root carries `data-connected-tabs` only for Connected.
 */
export async function labsTabStyle(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  const shell = () => page.locator('[data-ui~="app.shell"]').filter({ has: page.locator('[data-ui~="app.tab-bar"]') })
  const tabBar = () => page.locator('[data-ui~="app.tab-bar"]')
  const strip = () => page.getByTestId('app-shell-tab-strip')
  const tabs = () => strip().locator('button[data-tab-id]')
  const activeTab = () => strip().locator('button[data-tab-id][data-active="true"]')
  const settingsView = () => page.locator('[data-ui~="settings.view"]:visible')
  const navigation = () => page.locator('[data-ui~="settings.navigation"]:visible')
  const content = () => page.locator('[data-ui~="settings.content"]:visible')
  const labsItem = () => navigation().getByRole('button', { name: en['settings.labs.title'], exact: true })
  const tabStyleRow = () => content().locator('#setting-labs-tab-style')
  const styles = () => tabStyleRow().getByRole('radiogroup', { name: en['settings.labs.tab_style'], exact: true })
  const floating = () => styles().getByRole('radio', { name: en['settings.labs.tab_style.floating'], exact: true })
  const connected = () => styles().getByRole('radio', { name: en['settings.labs.tab_style.connected'], exact: true })
  const readPreference = () =>
    page.evaluate<boolean, typeof PREFERENCE_KEY>((key) => window.api.preference.get(key), PREFERENCE_KEY)
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  /** Distance between the active tab's bottom edge and the tab bar's bottom edge. */
  const activeTabGap = async () => {
    const bar = await tabBar().boundingBox()
    const tab = await activeTab().boundingBox()
    if (!bar || !tab) throw new Error('The tab bar and its active tab must be laid out')
    return bar.y + bar.height - (tab.y + tab.height)
  }
  // ShellNavigation.css keys the joined look off the shell attribute: a floating active tab stays centered
  // above the bar's bottom edge, a connected one extends to it. The attribute alone cannot show that the
  // stylesheet still reacts to it.
  const expectFloatingActiveTab = async () => {
    await expect
      .poll(activeTabGap, { message: 'A floating active tab must stay above the tab bar bottom edge' })
      .toBeGreaterThanOrEqual(4)
  }
  const expectConnectedActiveTab = async () => {
    await expect
      .poll(activeTabGap, { message: 'A connected active tab must join the tab bar bottom edge' })
      .toBeLessThanOrEqual(1)
  }

  const original = await readPreference()
  expect(original, 'A new profile must start with floating tabs: ui.tabs.connected defaults to false').toBe(false)
  const tabsBefore = await tabs().count()
  expect(tabsBefore, 'The scenario starts on a workspace tab').toBeGreaterThanOrEqual(1)
  let bodyFailed = true
  try {
    await test.step('1) Several tabs float by default', async () => {
      await revealGlobalSidebar(page)
      const launchpadEntry = page
        .locator('#app-sidebar')
        .getByRole('button', { name: en['title.launchpad'], exact: true })
        .and(page.locator('button'))
      await launchpadEntry.click({ button: 'right' })
      await page.getByRole('menuitem', { name: en['common.open_in_new_tab'], exact: true }).click()
      await expect(page.getByRole('heading', { name: en['launchpad.apps'], exact: true })).toBeVisible()
      await expect(tabs()).toHaveCount(tabsBefore + 1)
      expect(tabsBefore + 1, 'Several tabs must be open').toBeGreaterThanOrEqual(2)
      await expect(shell()).toHaveCount(1)
      await expect(shell()).not.toHaveAttribute(TAB_STYLE_ATTRIBUTE)
      await expectFloatingActiveTab()
      await screenshot('MP-208 floating tab bar by default')
    })

    await test.step('2) Labs offers Floating and Connected through the settings search', async () => {
      await selectSidebarApp(page, 'Settings')
      await expect(shell()).not.toHaveAttribute(TAB_STYLE_ATTRIBUTE)
      await navigation().getByRole('button', { name: en['settings.search.placeholder'], exact: true }).click()
      const search = navigation().getByRole('combobox', { name: en['settings.search.placeholder'], exact: true })
      await search.fill(en['settings.labs.tab_style'])
      const results = content().getByRole('listbox', { name: en['settings.search.results'], exact: true })
      const result = results.getByRole('option').filter({ hasText: en['settings.labs.tab_style'] })
      await expect(result).toHaveCount(1)
      await expect(result).toContainText(en['settings.labs.title'])
      await screenshot('MP-208 tab style search result')
      await result.click()
      await expect(results).toBeHidden()
      await expect(labsItem()).toHaveAttribute('data-active', 'true')
      await expect(tabStyleRow()).toBeInViewport()
      await expect(tabStyleRow()).toHaveClass(/\bsearch-hit-highlight\b/)
      await expect(content().getByRole('heading', { name: en['settings.labs.title'], exact: true })).toBeVisible()
      await expect(styles()).toHaveCount(1)
      await expect(styles().getByRole('radio')).toHaveCount(2)
      await expect(floating()).toBeVisible()
      await expect(connected()).toBeVisible()
      await expect(floating(), 'Floating must be selected before any interaction').toBeChecked()
      await screenshot('MP-208 Labs tab style defaults to Floating')
    })

    await test.step('3) Connected adds the attribute to the shell root', async () => {
      await connected().click()
      await expect(connected()).toBeChecked()
      await expect.poll(readPreference).toBe(true)
      await expect(shell()).toHaveAttribute(TAB_STYLE_ATTRIBUTE)
    })

    await test.step('4) Floating removes the attribute again', async () => {
      await floating().click()
      await expect(floating()).toBeChecked()
      await expect.poll(readPreference).toBe(false)
      await expect(shell()).not.toHaveAttribute(TAB_STYLE_ATTRIBUTE)
    })

    await test.step('5) Connected survives closing and reopening Settings and a complete restart', async () => {
      await connected().click()
      await expect(connected()).toBeChecked()
      await expect.poll(readPreference).toBe(true)
      await closeSettings(page)
      await expect(settingsView()).toHaveCount(0)
      await expect(shell()).toHaveAttribute(TAB_STYLE_ATTRIBUTE)
      await expectConnectedActiveTab()
      await screenshot('MP-208 connected tab bar with several tabs open')

      await openSettingsSection(page, en['settings.labs.title'])
      await expect(connected(), 'Reopening Settings must keep Connected selected').toBeChecked()
      expect(await readPreference()).toBe(true)
      await closeSettings(page)

      const previousPid = app.record.electronPid
      page = await app.restart()
      expect(app.record.electronPid).not.toBe(previousPid)
      await dismissOnboarding(page)
      await expect.poll(readPreference).toBe(true)
      await expect(shell()).toHaveCount(1)
      await expect(shell()).toHaveAttribute(TAB_STYLE_ATTRIBUTE)
      await expectConnectedActiveTab()
      await screenshot('MP-208 connected tab bar retained after restart')

      await openSettingsSection(page, en['settings.labs.title'])
      await expect(connected(), 'The restarted application must keep Connected selected').toBeChecked()
      await screenshot('MP-208 Labs keeps Connected after restart')
      await closeSettings(page)
      const launchpadTab = strip().getByRole('button', { name: en['title.launchpad'], exact: true }).and(tabs())
      await launchpadTab.click({ button: 'right' })
      await page.getByRole('menuitem', { name: en['tab.close'], exact: true }).click()
      await expect(tabs()).toHaveCount(tabsBefore)
      bodyFailed = false
    })
  } finally {
    // A restore failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      await page.evaluate<void, { key: typeof PREFERENCE_KEY; value: boolean }>(
        ({ key, value }) => window.api.preference.set(key, value),
        { key: PREFERENCE_KEY, value: original }
      )
      await expect.poll(readPreference).toBe(original)
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-208 restore after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
