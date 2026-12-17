import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { isAlive } from '../../../../scripts/e2e/regression/process'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { openSettingsSection } from '../helpers/settings'
import { inspectStartup, type StartupState } from '../helpers/startupInspection'
import type { RegressionApp } from '../RegressionApp'

const MAIN_ROUTE = '/windows/main/index.html'
// Turning the tray off also clears `click_tray_to_show`; restoring it returns the shared profile as the case found it.
const PREFERENCES = [
  'app.launch_on_boot',
  'app.tray.enabled',
  'app.tray.on_launch',
  'app.tray.on_close',
  'feature.quick_assistant.click_tray_to_show'
] as const
type LaunchPreferences = Record<(typeof PREFERENCES)[number], boolean>

export async function launchAndTraySettings(app: RegressionApp, initialPage: Page, testInfo: TestInfo): Promise<void> {
  // Catches a login item that never reaches the OS, a main window that opens when launching to the tray,
  // and close-to-tray or quit-on-close drift from the saved switches on macOS and Windows.
  let page = initialPage
  const mac = app.record.platform === 'macos'
  const readPreferences = async (target: Page = page): Promise<LaunchPreferences> =>
    (await target.evaluate(
      async (keys) => {
        const entries = await Promise.all(keys.map(async (key) => [key, await window.api.preference.get(key)]))
        return Object.fromEntries(entries)
      },
      [...PREFERENCES]
    )) as LaunchPreferences
  const original = await readPreferences()
  const state = () => inspectStartup(app)
  const mainWindow = (snapshot: StartupState) => snapshot.windows.find(({ route }) => route === MAIN_ROUTE)
  const loginItem = async () => {
    const { openAtLogin, loginItem: detail } = await state()
    return { openAtLogin, status: detail.status, executableWillLaunchAtLogin: detail.executableWillLaunchAtLogin }
  }
  const visibility = async () => {
    const snapshot = await state()
    return {
      visible: snapshot.visible,
      dockVisible: snapshot.dockVisible,
      trays: snapshot.trays,
      main: mainWindow(snapshot)
    }
  }
  const attachState = async (name: string, snapshot: StartupState) =>
    testInfo.attach(name, { body: JSON.stringify(snapshot, null, 2), contentType: 'application/json' })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const toggle = (id: string) => page.locator(`#${id}`).getByRole('switch')
  const launchOnBoot = () => toggle('setting-general-launch-onboot')
  const trayIcon = () => toggle('setting-general-tray-show')
  const launchToTray = () => toggle('setting-general-launch-totray')
  const trayOnClose = () => toggle('setting-general-tray-onclose')
  const openStartupSettings = async () => {
    await openSettingsSection(page, 'General')
    await expect(page.getByRole('heading', { name: 'Startup and tray', exact: true }).first()).toBeVisible()
    await expect(launchOnBoot()).toBeVisible()
  }
  // The product raises the hidden main window through the same activation the tray menu and Dock icon trigger.
  const showFromTray = async (step: string) => {
    await inspectStartup(app, 'show')
    await expect
      .poll(visibility, { timeout: 30_000, message: `${step}: activation must show the main window` })
      .toMatchObject({
        visible: true,
        ...(mac ? { dockVisible: true } : {})
      })
    await expect(page.locator('#root')).toBeVisible()
    app.windowHiddenExpected = false
  }
  // `BrowserWindow.close()` is the native close request behind the title-bar close button.
  const closeMainWindow = async () => {
    const pid = app.record.electronPid
    await inspectStartup(app, 'close')
    return pid
  }

  try {
    await openStartupSettings()
    await launchOnBoot().setChecked(true)
    await expect(launchOnBoot()).toBeChecked()
    await expect.poll(() => readPreferences().then((values) => values['app.launch_on_boot'])).toBe(true)
    await expect
      .poll(loginItem, { timeout: 30_000, message: 'Start Automatically on Boot must register the system login item' })
      .toMatchObject({
        openAtLogin: true
      })
    await attachState('MP-111 login item registered', await state())

    await launchToTray().setChecked(true)
    await expect(launchToTray()).toBeChecked()
    await expect(trayIcon()).toBeChecked()
    await expect
      .poll(() => readPreferences().then((values) => [values['app.tray.on_launch'], values['app.tray.enabled']]))
      .toEqual([true, true])
    await screenshot('MP-111 launch and tray switches enabled')

    // Step: a full quit and relaunch must start in the tray without showing the main window.
    const firstPid = app.record.electronPid
    app.windowHiddenExpected = true
    page = await app.restart()
    expect(app.record.electronPid, 'Relaunch must start a new Electron process').not.toBe(firstPid)
    expect(isAlive(firstPid), 'The previous Electron process must have quit').toBe(false)
    await page.waitForFunction(() => document.readyState === 'complete', undefined, { polling: 500, timeout: 60_000 })
    await page.waitForTimeout(2_000)
    const trayLaunch = await state()
    await expect(trayLaunch, 'Launching to the tray must keep the main window hidden with a tray icon').toMatchObject({
      openAtLogin: true,
      visible: false,
      trays: [{ destroyed: false }],
      ...(mac ? { dockVisible: false } : {})
    })
    expect(mainWindow(trayLaunch), 'The main window must exist but stay hidden').toMatchObject({ visible: false })
    await attachState('MP-111 startup with launch-to-tray enabled', trayLaunch)
    await showFromTray('Launch to tray')
    await openStartupSettings()
    await expect(launchOnBoot()).toBeChecked()
    await expect(trayIcon()).toBeChecked()
    await expect(launchToTray()).toBeChecked()
    await screenshot('MP-111 persisted launch and tray switches')

    // Step: with Minimize to Tray on Close enabled the close request hides the window and keeps the app running.
    await trayOnClose().setChecked(true)
    await expect(trayOnClose()).toBeChecked()
    await expect.poll(() => readPreferences().then((values) => values['app.tray.on_close'])).toBe(true)
    const closingPid = await closeMainWindow()
    await expect
      .poll(visibility, { timeout: 30_000, message: 'Close-to-tray must hide the main window' })
      .toMatchObject({
        visible: false,
        trays: [{ destroyed: false }],
        main: { visible: false },
        ...(mac ? { dockVisible: false } : {})
      })
    expect(isAlive(closingPid), 'Close-to-tray must keep the application running').toBe(true)
    await attachState('MP-111 after closing to the tray', await state())
    await showFromTray('Close to tray')

    // Step: with Minimize to Tray on Close disabled, Windows quits on close; macOS only hides the window.
    await openStartupSettings()
    await trayOnClose().setChecked(false)
    await expect(trayOnClose()).not.toBeChecked()
    await expect.poll(() => readPreferences().then((values) => values['app.tray.on_close'])).toBe(false)
    const quittingPid = await closeMainWindow()
    if (mac) {
      testInfo.annotations.push({
        type: 'uncovered',
        description:
          'Quitting from the window close button does not exist on macOS; the window hides and the app keeps its Dock icon.'
      })
      await expect
        .poll(visibility, { timeout: 30_000, message: 'macOS close must hide the window without quitting' })
        .toMatchObject({
          visible: false,
          dockVisible: true,
          trays: [{ destroyed: false }],
          main: { visible: false }
        })
      expect(isAlive(quittingPid), 'macOS must keep the application running after a window close').toBe(true)
      await attachState('MP-111 macOS close with tray disabled', await state())
      await showFromTray('Close with Minimize to Tray on Close disabled')
    } else {
      await expect
        .poll(() => isAlive(quittingPid), {
          timeout: 30_000,
          message: 'Windows must quit when Minimize to Tray on Close is disabled'
        })
        .toBe(false)
      app.windowHiddenExpected = true
      page = await app.restart()
      expect(app.record.electronPid, 'Relaunch must start a new Electron process').not.toBe(quittingPid)
      await expect
        .poll(visibility, { timeout: 30_000, message: 'The relaunch must honor launch-to-tray again' })
        .toMatchObject({
          visible: false,
          trays: [{ destroyed: false }],
          main: { visible: false }
        })
      await showFromTray('Relaunch after quitting on close')
    }

    // Step: both options can be turned off again; startup returns to a visible main window without a login item.
    await openStartupSettings()
    await launchOnBoot().setChecked(false)
    await expect(launchOnBoot()).not.toBeChecked()
    await expect
      .poll(loginItem, {
        timeout: 30_000,
        message: 'Disabling Start Automatically on Boot must remove the system login item'
      })
      .toMatchObject({
        openAtLogin: false
      })
    await launchToTray().setChecked(false)
    await expect(launchToTray()).not.toBeChecked()
    await trayIcon().setChecked(false)
    await expect(trayIcon()).not.toBeChecked()
    await expect(trayOnClose()).not.toBeChecked()
    await expect
      .poll(() =>
        readPreferences().then((values) => [
          values['app.tray.enabled'],
          values['app.tray.on_launch'],
          values['app.tray.on_close']
        ])
      )
      .toEqual([false, false, false])
    await screenshot('MP-111 launch and tray switches disabled')
    const beforeRestart = app.record.electronPid
    page = await app.restart()
    expect(app.record.electronPid, 'Relaunch must start a new Electron process').not.toBe(beforeRestart)
    const regularLaunch = await state()
    await expect(regularLaunch, 'With launch-to-tray disabled the main window must open at startup').toMatchObject({
      openAtLogin: false,
      visible: true,
      trays: [],
      main: { visible: true },
      ...(mac ? { dockVisible: true } : {})
    })
    await attachState('MP-111 startup with launch and tray options disabled', regularLaunch)
    await openStartupSettings()
    await expect(launchOnBoot()).not.toBeChecked()
    await expect(trayIcon()).not.toBeChecked()
    await expect(launchToTray()).not.toBeChecked()
    await expect(trayOnClose()).not.toBeChecked()

    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'The login item is verified through the OS login-item registry, not by rebooting the runner; the tray icon is verified through the live Electron tray, not the system tray UI; the close request and the activation use the native window close path and the app activation handler instead of pointer clicks on the title-bar button, tray icon, or Dock icon.'
    })
  } finally {
    // A failure after a hide or quit must not leave the shared application hidden, gone, or registered at login.
    const cleanup: string[] = []
    try {
      if (page.isClosed() || !isAlive(app.record.electronPid)) {
        app.windowHiddenExpected = true
        page = await app.restart()
      }
      await page.evaluate((values) => window.api.preference.setMultiple(values), original)
      if (!(await state()).visible) await inspectStartup(app, 'show')
      await expect.poll(state, { timeout: 30_000 }).toMatchObject({
        visible: true,
        openAtLogin: original['app.launch_on_boot'],
        trays: original['app.tray.enabled'] ? [{ destroyed: false }] : []
      })
      await expect.poll(() => readPreferences()).toEqual(original)
    } catch (error) {
      cleanup.push(String(error))
    } finally {
      app.windowHiddenExpected = false
    }
    expect
      .soft(cleanup, 'Cleanup must restore the launch and tray settings without masking the original failure')
      .toEqual([])
  }
}
