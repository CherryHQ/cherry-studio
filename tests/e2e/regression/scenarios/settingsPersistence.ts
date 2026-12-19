import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { UnifiedPreferenceKeyType, UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'
import { languageNativeNameMap } from '@shared/utils/languages'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import th from '../../../../src/renderer/i18n/locales/th-th.json'
import { dismissOnboarding, revealGlobalSidebar, selectSidebarApp } from '../helpers/navigation'
import { closeSettings, openMcpServers, openSettingsSection, openSkillsLibrary, openUsage } from '../helpers/settings'
import { inspectStartup, type StartupState } from '../helpers/startupInspection'
import type { RegressionApp } from '../RegressionApp'

const PREFERENCE_KEYS = [
  'ui.theme_mode',
  'app.language',
  'app.tray.enabled',
  'app.tray.on_close',
  'app.tray.on_launch',
  'feature.quick_assistant.click_tray_to_show'
] as const satisfies readonly UnifiedPreferenceKeyType[]

type Preferences = { [K in (typeof PREFERENCE_KEYS)[number]]: UnifiedPreferenceType[K] }
type Language = NonNullable<UnifiedPreferenceType['app.language']>

const THAI: Language = 'th-TH'
const ENGLISH: Language = 'en-US'
const THEME_LABELS: Record<string, string> = {
  light: en['settings.theme.light'],
  dark: en['settings.theme.dark'],
  system: en['settings.theme.system']
}
// settingsMenu.ts: the ungrouped head, then four titled groups; Tools renders a secondary navigation.
const TOOLS_GROUP_KEY = 'settings.menuGroups.builtinTools'
const SECTION_GROUPS: Array<{ group: string; key?: string; sections: string[] }> = [
  {
    group: 'Ungrouped',
    sections: [
      en['settings.profile.title'],
      en['settings.provider.title'],
      en['local_agents.title'],
      en['settings.model'],
      en['settings.dependencies.localModels.title']
    ]
  },
  {
    group: en[TOOLS_GROUP_KEY],
    key: TOOLS_GROUP_KEY,
    sections: [
      en['settings.prompts.title'],
      en['settings.computerUse.title'],
      en['settings.browser.title'],
      en['settings.genUi.title'],
      en['settings.tool.websearch.title'],
      en['settings.tool.file_processing.features.document_to_markdown.title'],
      en['settings.tool.file_processing.features.image_to_text.title'],
      en['settings.dependencies.title']
    ]
  },
  {
    group: en['settings.menuGroups.personal'],
    key: 'settings.menuGroups.personal',
    sections: [
      en['settings.general.common.title'],
      en['settings.appearance.title'],
      en['settings.notification.title'],
      en['settings.voice.title'],
      en['settings.data.title'],
      en['settings.data.trash.title']
    ]
  },
  {
    group: en['settings.menuGroups.automation'],
    key: 'settings.menuGroups.automation',
    sections: [
      en['settings.channels.title'],
      en['deviceConnections.title'],
      en['settings.shortcuts.title'],
      en['settings.quickAssistant.title'],
      en['selection.name'],
      en['settings.screenshot.title']
    ]
  },
  {
    group: en['settings.menuGroups.other'],
    key: 'settings.menuGroups.other',
    sections: [en['settings.labs.title'], en['settings.about.label']]
  }
]
const TITLED_GROUPS = SECTION_GROUPS.filter((group): group is { group: string; key: string; sections: string[] } =>
  Boolean(group.key)
)
const TOOLS_SECTIONS = new Set(SECTION_GROUPS.find(({ key }) => key === TOOLS_GROUP_KEY)!.sections)
const MENU_SECTION_LABELS = [
  ...SECTION_GROUPS[0].sections,
  en[TOOLS_GROUP_KEY],
  ...TITLED_GROUPS.filter(({ key }) => key !== TOOLS_GROUP_KEY).flatMap(({ sections }) => sections)
]
const EXTENSION_SECTIONS = [
  ['MCP', openMcpServers],
  ['Skills', openSkillsLibrary]
] as const

const RAW_KEY = /^[a-z][\w-]*(?:\.[\w-]+)+$/i
const CATALOG_KEYS = new Set(Object.keys(en))
const englishToThai = new Map<string, Set<string>>()
for (const [key, value] of Object.entries(en)) {
  const translated = th[key as keyof typeof th]
  if (typeof value !== 'string' || typeof translated !== 'string') continue
  const candidates = englishToThai.get(value) ?? new Set<string>()
  candidates.add(translated)
  englishToThai.set(value, candidates)
}
const hasDistinctTranslation = (label: string): boolean => {
  const candidates = englishToThai.get(label)
  return !!candidates && [...candidates].some((candidate) => candidate !== label)
}

const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
const sidebarNames = (page: Page) =>
  page
    .locator('#app-sidebar button')
    .evaluateAll((buttons) =>
      buttons.map((button) => (button.getAttribute('aria-label') || button.textContent || '').trim()).filter(Boolean)
    )
const navLabels = (page: Page) =>
  page.locator('[data-ui~="settings.navigation"]:visible [data-slot="menu-item"]').evaluateAll((items) =>
    // MenuItem renders the label in a nested span; a suffix badge would otherwise be appended.
    items.map((item) => ((item.querySelector('span > span') ?? item) as HTMLElement).innerText.trim())
  )
const foregroundBrightness = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d')!
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = getComputedStyle(document.body).color
    context.fillRect(0, 0, 1, 1)
    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data
    return alpha === 0 ? null : (r + g + b) / 3
  })
// Entries still resolving carry the "loading" status as aria-description; resolved and missing ones do not.
const loadingSidebarEntries = (page: Page) =>
  page.locator(
    [en['common.loading'], th['common.loading']]
      .map((label) => `#app-sidebar button[aria-description="${label}"]`)
      .join(', ')
  )
const visibleButtons = (scope: Locator) => scope.getByRole('button').filter({ visible: true })

/** Every label that the catalogs translate must switch to one of its Thai values; none may stay a raw key or blank. */
function expectTranslatedText(english: readonly string[], translated: readonly string[], surface: string): void {
  expect(translated, `${surface} must keep the same number of labels`).toHaveLength(english.length)
  let changed = 0
  for (const [index, label] of english.entries()) {
    const actual = translated[index]
    expect(actual, `${surface} label ${index} must not be blank`).not.toBe('')
    expect(CATALOG_KEYS.has(actual), `${surface} shows an untranslated key: ${actual}`).toBe(false)
    expect(RAW_KEY.test(actual), `${surface} shows an untranslated key: ${actual}`).toBe(false)
    const candidates = englishToThai.get(label)
    if (!candidates) continue
    expect(candidates, `${surface} label "${label}" must use a Thai catalog value, got "${actual}"`).toContain(actual)
    if (actual !== label) changed += 1
  }
  expect(changed, `${surface} must switch to Thai text`).toBeGreaterThan(0)
}

export async function settingsPersistence(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  const errors: string[] = []
  const watchErrors = () => {
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('crash', () => errors.push('renderer crashed'))
  }
  watchErrors()
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const settingsView = () => page.locator('[data-ui~="settings.view"]:visible')
  const navigation = () => page.locator('[data-ui~="settings.navigation"]:visible')
  const content = () => page.locator('[data-ui~="settings.content"]')
  // Usage is a Launchpad app (routes/app/usage.tsx): #27215 dropped the duplicate Settings entry, so the page
  // renders inside the app content and is identified by the overview anchor the smoke suite also uses.
  const usageView = () =>
    page.locator('[data-ui~="app.content"]:visible').filter({ has: page.locator('#setting-usage-overview') })
  const activeTab = () => page.locator('[data-ui~="app.tab-bar"] button[data-tab-id][data-active="true"]')
  // The ErrorBoundary fallback is the formal "error screen" of a settings section.
  const errorOverlay = () =>
    page
      .getByText(
        new RegExp(
          [en['error.boundary.default.message'], th['error.boundary.default.message']].map(escapeRegExp).join('|')
        )
      )
      .filter({ visible: true })
  const renderedControls = (scope: Locator = content()) =>
    scope
      .locator(
        'button, a, input, select, textarea, h2, h3, [role="switch"], [role="combobox"], [role="heading"], [role="tab"], [role="radio"], [role="checkbox"]'
      )
      .filter({ visible: true })
  const readPreferences = async (): Promise<Preferences> =>
    page.evaluate(async (keys) => {
      const values = await Promise.all(keys.map((key) => window.api.preference.get(key)))
      return Object.fromEntries(keys.map((key, index) => [key, values[index]]))
    }, PREFERENCE_KEYS) as Promise<Preferences>
  const isDark = () => page.evaluate(() => document.documentElement.classList.contains('dark'))
  const systemPrefersDark = () => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)
  const themeButton = (label: string) =>
    page.locator('#setting-appearance-theme-mode').getByRole('button', { name: label, exact: true })
  const trayOnCloseSwitch = () => page.locator('#setting-general-tray-onclose').getByRole('switch')
  const languageCombobox = () => page.locator('#setting-general-display-language').getByRole('combobox')
  const selectLanguage = async (code: Language) => {
    await languageCombobox().click()
    await page.getByRole('option', { name: new RegExp(`${escapeRegExp(languageNativeNameMap[code])}$`) }).click()
    await expect
      .poll(() => page.evaluate(() => window.api.preference.get('app.language')), `${code} must be persisted`)
      .toBe(code)
    await expect(page.locator('html')).toHaveAttribute('lang', code)
    await expect(languageCombobox()).toHaveAttribute('aria-label', languageNativeNameMap[code])
  }
  const expectThemeApplied = async (mode: string) => {
    await expect.poll(() => page.evaluate(() => window.api.preference.get('ui.theme_mode'))).toBe(mode)
    await expect(themeButton(THEME_LABELS[mode])).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(isDark).toBe(mode === 'dark' || (mode === 'system' && (await systemPrefersDark())))
  }
  const pollStartup = async (predicate: (state: StartupState) => boolean, message: string) => {
    const deadline = Date.now() + 20_000
    let state: StartupState | undefined
    while (Date.now() < deadline) {
      try {
        state = await inspectStartup(app)
      } catch (error) {
        throw new Error(`${message}: the owned application no longer answers (${String(error)})`)
      }
      if (predicate(state)) return state
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    throw new Error(`${message}: ${JSON.stringify(state)}`)
  }
  const expectRendered = async (scope: Locator, section: string) => {
    await expect(errorOverlay(), `${section} must not show an error overlay`).toHaveCount(0)
    await expect
      .poll(() => scope.innerText().then((text) => text.trim().length), `${section} must not be blank`)
      .toBeGreaterThan(0)
    await expect(renderedControls(scope).first(), `${section} must render controls`).toBeVisible()
    await expect(errorOverlay(), `${section} must not show an error overlay`).toHaveCount(0)
  }
  const expectSectionRendered = async (section: string) => {
    await expect(settingsView()).toBeVisible()
    await expectRendered(content(), section)
  }
  // Settings swaps the global sidebar for its own navigation (AppShell.tsx), so the sidebar only mounts
  // on a workspace tab and resolves its labels afresh on every mount.
  const settledSidebarNames = async (): Promise<string[]> => {
    await revealGlobalSidebar(page)
    await expect(
      page.locator('#app-sidebar button[aria-label]').first(),
      'The global sidebar must render'
    ).toBeVisible()
    await expect(loadingSidebarEntries(page), 'The global sidebar must finish resolving its entries').toHaveCount(0, {
      timeout: 10_000
    })
    return sidebarNames(page)
  }
  const leaveSettings = async () => {
    await page.locator('[data-ui~="app.tab-bar"] [data-ui~="app.focused-tab-button"]').click()
    await expect(settingsView()).toHaveCount(0)
  }
  // The shared account-menu helper only knows the English and Chinese entry names.
  const openSettingsThroughAccountMenu = async () => {
    const settingsItem = page.getByRole('menu').getByRole('menuitem', {
      name: new RegExp(`^(?:${escapeRegExp(en['common.settings'])}|${escapeRegExp(th['common.settings'])})`)
    })
    await expect(async () => {
      if (await settingsView().isVisible()) return
      await revealGlobalSidebar(page)
      await page.locator('#app-sidebar button[data-notification-anchor]:not([inert] *)').click()
      await settingsItem.click({ timeout: 5_000 })
      await expect(settingsView()).toBeVisible({ timeout: 5_000 })
    }).toPass({ timeout: 30_000 })
  }

  const original = await readPreferences()
  await testInfo.attach('MP-06 original preferences', {
    body: JSON.stringify(original, null, 2),
    contentType: 'application/json'
  })
  testInfo.annotations.push(
    {
      type: 'uncovered',
      description:
        'The QA menu groups Quick Access and System have no entries in settingsMenu.ts; the current groups are Tools, Preferences, Efficiency and Other plus the ungrouped head.'
    },
    {
      type: 'uncovered',
      description:
        'The interface language selector lives in Settings > General > Language (GeneralSettings.tsx), not in Appearance > Display & Language as the case library states.'
    },
    {
      type: 'uncovered',
      description:
        'MCP and Skills management have no settings sidebar entry in this build (the settings search index routes them to /app/marketplace/*); both were opened through Marketplace > Extensions.'
    },
    {
      type: 'uncovered',
      description:
        'Usage has no settings sidebar entry in this build (PR #27215 removed the duplicate in favour of the Launchpad app /app/usage); it was opened from Launchpad and checked as a workspace tab.'
    },
    {
      type: 'uncovered',
      description:
        'Clicking the native tray icon to restore the window is desktop automation; the restore used the main-process activate path (app.emit("activate") -> showMainWindow), the handler the tray click calls.'
    }
  )

  let bodyFailed = true
  try {
    // Step 1: Dark applies without a restart, on the settings page and on the main interface.
    const baselineBrightness = await foregroundBrightness(page)
    await openSettingsSection(page, en['settings.appearance.title'])
    await expect(content().getByRole('heading', { name: en['settings.theme.title'], exact: true })).toBeVisible()
    await expect(themeButton(THEME_LABELS[original['ui.theme_mode']])).toHaveAttribute('aria-pressed', 'true')
    await themeButton(en['settings.theme.dark']).click()
    await expectThemeApplied('dark')
    await closeSettings(page)
    await selectSidebarApp(page, 'Chat')
    await expect(page.locator('[data-ui~="chat.view"]:visible')).toBeVisible()
    await expect(page.locator('#root')).toBeVisible()
    await expect
      .poll(() => foregroundBrightness(page), { message: 'Dark theme must repaint the main interface with light text' })
      .toBeGreaterThan(128)
    const englishSidebar = await settledSidebarNames()
    expect(
      englishSidebar.filter(hasDistinctTranslation).length,
      'The global sidebar must show catalog-labelled entries before the language switch'
    ).toBeGreaterThan(0)
    await screenshot('MP-06 dark theme applied to the main interface')
    await testInfo.attach('MP-06 main interface text brightness', {
      body: JSON.stringify({
        before: baselineBrightness,
        afterDark: await foregroundBrightness(page),
        bodyColor: await page.evaluate(() => getComputedStyle(document.body).color)
      }),
      contentType: 'application/json'
    })

    // Step 2: Minimize to Tray on Close applies immediately; switching it off first proves the toggle changes state.
    await openSettingsSection(page, en['settings.general.common.title'])
    await expect(
      content().getByRole('heading', { name: en['settings.general.sections.startup'], exact: true })
    ).toBeVisible()
    await expect(page.locator('#setting-general-tray-onclose')).toContainText(en['settings.tray.onclose'])
    await trayOnCloseSwitch().setChecked(false)
    await expect(trayOnCloseSwitch()).not.toBeChecked()
    await expect.poll(() => page.evaluate(() => window.api.preference.get('app.tray.on_close'))).toBe(false)
    await trayOnCloseSwitch().setChecked(true)
    await expect(trayOnCloseSwitch()).toBeChecked()
    await expect.poll(() => page.evaluate(() => window.api.preference.get('app.tray.on_close'))).toBe(true)
    await expect.poll(() => page.evaluate(() => window.api.preference.get('app.tray.enabled'))).toBe(true)
    const trayState = await pollStartup(
      (state) => state.trays.some(({ destroyed }) => !destroyed),
      'Enabling Minimize to Tray on Close must create the tray icon'
    )
    await testInfo.attach('MP-06 tray after enabling close to tray', {
      body: JSON.stringify(trayState.trays),
      contentType: 'application/json'
    })
    await screenshot('MP-06 minimize to tray on close enabled')

    // Step 3: Thai translates the global sidebar, the settings navigation and the settings content.
    expect(await navLabels(page)).toEqual(MENU_SECTION_LABELS)
    for (const { key } of TITLED_GROUPS) await expect(navigation().getByText(en[key], { exact: true })).toBeVisible()
    const englishNav = await navLabels(page)
    await selectLanguage(THAI)
    await expect(navigation().getByRole('heading', { name: th['title.settings'], exact: true })).toBeVisible()
    await expect(
      navigation().getByRole('button', { name: th['settings.general.common.title'], exact: true })
    ).toBeVisible()
    expectTranslatedText(englishNav, await navLabels(page), 'Settings navigation')
    for (const { key } of TITLED_GROUPS) {
      await expect(navigation().getByText(th[key], { exact: true })).toBeVisible()
      await expect(navigation().getByText(en[key], { exact: true })).toHaveCount(0)
    }
    await navigation().getByRole('button', { name: th['settings.general.common.title'], exact: true }).click()
    await expect(
      content().getByRole('heading', { name: th['settings.general.common.title'], exact: true })
    ).toBeVisible()
    await expect(
      content().getByRole('heading', { name: th['settings.general.sections.startup'], exact: true })
    ).toBeVisible()
    await expect(page.locator('#setting-general-tray-onclose')).toContainText(th['settings.tray.onclose'])
    await expect(trayOnCloseSwitch()).toBeChecked()
    await expect(page.locator('#setting-general-display-language')).toContainText(
      th['settings.general.interface_language']
    )
    const generalLines = (await content().innerText()).split('\n').map((line) => line.trim())
    for (const line of generalLines) {
      expect(CATALOG_KEYS.has(line), `Thai General shows an untranslated key: ${line}`).toBe(false)
    }
    await screenshot('MP-06 Thai general settings')
    await navigation().getByRole('button', { name: th['settings.appearance.title'], exact: true }).click()
    await expect(content().getByRole('heading', { name: th['settings.appearance.title'], exact: true })).toBeVisible()
    await expect(content().getByRole('heading', { name: th['settings.theme.title'], exact: true })).toBeVisible()
    await expect(themeButton(th['settings.theme.dark'])).toHaveAttribute('aria-pressed', 'true')
    await expect(themeButton(th['settings.theme.light'])).toBeVisible()
    await expect(themeButton(th['settings.theme.system'])).toBeVisible()
    await screenshot('MP-06 Thai appearance settings')
    // The global sidebar is only mounted outside Settings: read it on the workspace tab, then reopen
    // Settings through the account menu, whose entry name is now Thai.
    await leaveSettings()
    await expect(page.locator('[data-ui~="chat.view"]:visible')).toBeVisible()
    let thaiSidebar: string[] = []
    await expect(async () => {
      thaiSidebar = await settledSidebarNames()
      expectTranslatedText(englishSidebar, thaiSidebar, 'Global sidebar')
    }).toPass({ timeout: 15_000 })
    await testInfo.attach('MP-06 global sidebar labels', {
      body: JSON.stringify({ english: englishSidebar, thai: thaiSidebar }, null, 2),
      contentType: 'application/json'
    })
    await screenshot('MP-06 Thai global sidebar')
    await openSettingsThroughAccountMenu()
    await navigation().getByRole('button', { name: th['settings.general.common.title'], exact: true }).click()
    await expect(page.locator('#setting-general-display-language')).toBeVisible()
    await selectLanguage(ENGLISH)
    await expect(
      navigation().getByRole('button', { name: en['settings.general.common.title'], exact: true })
    ).toBeVisible()

    // Step 4: a complete restart keeps the theme, the close behavior and the display language.
    const beforeRestart = await readPreferences()
    expect(beforeRestart).toMatchObject({
      'ui.theme_mode': 'dark',
      'app.language': ENGLISH,
      'app.tray.enabled': true,
      'app.tray.on_close': true
    })
    const previousPid = app.record.electronPid
    page = await app.restart()
    watchErrors()
    const restartedPid = app.record.electronPid
    expect(restartedPid).not.toBe(previousPid)
    await dismissOnboarding(page)
    await expect.poll(readPreferences).toEqual(beforeRestart)
    await expect(page.locator('html')).toHaveAttribute('lang', ENGLISH)
    await expect
      .poll(() => foregroundBrightness(page), { message: 'The restarted main interface must use the dark theme' })
      .toBeGreaterThan(128)
    await openSettingsSection(page, en['settings.appearance.title'])
    await expect(themeButton(en['settings.theme.dark'])).toHaveAttribute('aria-pressed', 'true')
    await openSettingsSection(page, en['settings.general.common.title'])
    await expect(trayOnCloseSwitch()).toBeChecked()
    await expect(languageCombobox()).toHaveAttribute('aria-label', languageNativeNameMap[ENGLISH])
    await screenshot('MP-06 theme, close behavior and language retained after restart')
    // The retained close behavior: closing the main window hides it to the tray instead of quitting.
    await pollStartup(
      (state) => state.visible && state.trays.some(({ destroyed }) => !destroyed),
      'The restarted application must show its window and restore the tray icon'
    )
    await page.evaluate(() => {
      void window.api.ipcApi.request('window.close')
    })
    const hidden = await pollStartup((state) => !state.visible, 'Closing the main window must hide it to the tray')
    await testInfo.attach('MP-06 main window hidden to tray', {
      body: JSON.stringify(hidden),
      contentType: 'application/json'
    })
    expect(app.record.electronPid, 'Closing to the tray must keep the application process').toBe(restartedPid)
    const shown = await inspectStartup(app, 'show')
    expect(shown.visible, 'Activating the application must restore the hidden main window').toBe(true)
    await expect(page.locator('#root')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 15_000 }).toBe(true)

    // Step 5: open every settings section and record blank pages or error overlays.
    const visited: Array<{ group: string; section: string; textLength: number; controls: number }> = []
    for (const { group, sections } of SECTION_GROUPS) {
      for (const section of sections) {
        await openSettingsSection(page, section)
        await expectSectionRendered(section)
        if (TOOLS_SECTIONS.has(section)) {
          await expect(navigation().getByRole('button', { name: en[TOOLS_GROUP_KEY], exact: true })).toHaveAttribute(
            'data-active',
            'true'
          )
          const submenu = settingsView().getByRole('navigation', { name: en[TOOLS_GROUP_KEY], exact: true })
          await expect(submenu.getByRole('button', { name: section, exact: true })).toHaveAttribute(
            'data-active',
            'true'
          )
        } else {
          await expect(
            navigation().locator('[data-slot="menu-item"]').filter({ hasText: section }).first()
          ).toHaveAttribute('data-active', 'true')
          await expect(navigation().locator('[data-slot="menu-item"][data-active="true"]')).toHaveCount(1)
        }
        await screenshot(`MP-06 section ${group} - ${section}`)
        visited.push({
          group,
          section,
          textLength: (await content().innerText()).trim().length,
          controls: await renderedControls().count()
        })
      }
    }
    for (const [section, open] of EXTENSION_SECTIONS) {
      const extensions = await open(page)
      await expect(errorOverlay(), `${section} management must not show an error overlay`).toHaveCount(0)
      await screenshot(`MP-06 section Marketplace - ${section}`)
      visited.push({
        group: 'Marketplace',
        section,
        textLength: (await extensions.innerText()).trim().length,
        controls: await visibleButtons(extensions).count()
      })
    }
    await openUsage(page)
    // Usage opens as a workspace tab that renders the same page inside the app content, so no settings view or
    // navigation is on screen; its tab title is the route title (routeTitle.ts).
    await expect(settingsView()).toHaveCount(0)
    await expect(activeTab()).toHaveAccessibleName(new RegExp(`^${escapeRegExp(en['settings.usage.title'])}$`))
    const usage = usageView()
    await expect(usage.locator('#setting-usage-overview')).toBeVisible()
    await expectRendered(usage, en['settings.usage.title'])
    await screenshot(`MP-06 section Launchpad - ${en['settings.usage.title']}`)
    visited.push({
      group: 'Launchpad',
      section: en['settings.usage.title'],
      textLength: (await usage.innerText()).trim().length,
      controls: await renderedControls(usage).count()
    })
    await testInfo.attach('MP-06 settings sections visited', {
      body: JSON.stringify(visited, null, 2),
      contentType: 'application/json'
    })
    expect(visited.map(({ section }) => section)).toEqual([
      ...SECTION_GROUPS.flatMap(({ sections }) => sections),
      ...EXTENSION_SECTIONS.map(([section]) => section),
      en['settings.usage.title']
    ])

    // Step 6: restore the original values through the UI and confirm they take effect again.
    const originalTheme = String(original['ui.theme_mode'])
    await openSettingsSection(page, en['settings.appearance.title'])
    await themeButton(THEME_LABELS[originalTheme]).click()
    await expectThemeApplied(originalTheme)
    await openSettingsSection(page, en['settings.general.common.title'])
    await trayOnCloseSwitch().setChecked(original['app.tray.on_close'])
    await expect(trayOnCloseSwitch()).toBeChecked({ checked: original['app.tray.on_close'] })
    await expect
      .poll(() => page.evaluate(() => window.api.preference.get('app.tray.on_close')))
      .toBe(original['app.tray.on_close'])
    await selectLanguage(original['app.language'] ?? ENGLISH)
    expect(await readPreferences()).toMatchObject({
      'ui.theme_mode': original['ui.theme_mode'],
      'app.language': original['app.language'],
      'app.tray.on_close': original['app.tray.on_close']
    })
    await screenshot('MP-06 original settings restored')
    expect(errors, 'Settings changes, restart and section navigation must not cause renderer exceptions').toEqual([])
    bodyFailed = false
  } finally {
    // Best effort: a restore failure must not mask the original error, but fails a passing run.
    try {
      await inspectStartup(app, 'show').catch(() => undefined)
      page = await app.mainWindow()
      await page.evaluate((updates) => window.api.preference.setMultiple(updates), original)
      await expect.poll(readPreferences).toEqual(original)
    } catch (restoreError) {
      if (!bodyFailed) throw restoreError
      await testInfo.attach('MP-06 restore after failure', {
        body: restoreError instanceof Error ? (restoreError.stack ?? restoreError.message) : String(restoreError),
        contentType: 'text/plain'
      })
    }
  }
}
