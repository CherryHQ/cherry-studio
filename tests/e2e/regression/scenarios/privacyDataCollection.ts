import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { evaluateCdpExpression } from '../../../../scripts/e2e/regression/cdpClient'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { ownedMainInspectorUrl } from '../../../../scripts/e2e/regression/debugBridge'
import { assertOwnedProcess } from '../../../../scripts/e2e/regression/process'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { dismissOnboarding, openHelpMenu } from '../helpers/navigation'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

interface InterceptedRequest {
  method: string
  path: string
  eventTypes: string[] | null
  headerNames: string[]
  at: number
}

interface ReportingState {
  analyticsActivated: boolean
  errorReportingEnabled: boolean
  /** Null when the owned process runs without the egress guard. */
  requests: InterceptedRequest[] | null
}

interface GuardState {
  fetchGuarded: boolean
  sentryRoute: string
}

const ANALYTICS_HOST = 'analytics.cherry-ai.com'
/** The analytics client flushes queued events every five seconds. */
const FLUSH_INTERVAL_MS = 5_000
/** In-memory session that the Sentry Electron SDK gives its own transport. */
const SENTRY_SESSION = 'sentry-electron'

// Evaluated in the owned main process through its verified inspector endpoint.
const FIND_APPLICATION = `
  const application = Object.values(process.mainModule.require('node:module')._cache)
    .map(module => module.exports?.application).find(candidate => candidate?.getPath)
  if (!application) throw new Error('UNCOVERED: the owned application container is unavailable')`

export async function privacyDataCollection(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attach = (name: string, body: unknown) =>
    testInfo.attach(name, { body: JSON.stringify(body, null, 2), contentType: 'application/json' })
  const readPreferences = (target: Page = page) =>
    target.evaluate(async () => ({
      enabled: await window.api.preference.get('app.privacy.data_collection.enabled'),
      policyVersion: await window.api.preference.get('app.privacy.policy_version')
    }))
  const original = await readPreferences()
  await attach('MP-113 original privacy preferences', original)
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Settings UI, privacy-policy acknowledgement, preference store, AnalyticsService and ErrorReportingService ' +
      'of the owned application. Statistics egress is observed through an in-process fetch guard that answers ' +
      `${ANALYTICS_HOST} locally, and error reports are kept on the machine by a deny-all proxy on the Sentry ` +
      'SDK session. No third-party traffic.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'Restart persistence is checked with reporting disabled, the non-default value. A consented relaunch is not ' +
      'exercised: its launch report would leave before an in-process guard can be installed.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The diagnostic ZIP export and its native save dialog stay covered by MP-114; this case checks the privacy ' +
      'copy shown before export.'
  })

  const privacyRow = () => page.locator('[data-ui~="settings.content"] #setting-data-data-privacy-mode')
  const privacySwitch = () => privacyRow().getByRole('switch')
  const policyGate = () => page.getByRole('dialog', { name: en['privacy_policy_update.title'], exact: true })

  const main = async <T>(body: string): Promise<T> => {
    const record = app.record
    assertOwnedProcess(record, record.electronPid, 'electron')
    return evaluateCdpExpression<T>(await ownedMainInspectorUrl(record), `(async () => {${body}\n})()`)
  }
  // Answers statistics locally and keeps error reports on a closed loopback port for as long as reporting is on.
  const guardEgress = () =>
    main<GuardState>(`${FIND_APPLICATION}
      if (!globalThis.__mp113) {
        const state = { requests: [], original: globalThis.fetch }
        const guard = async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (new URL(url).hostname !== ${JSON.stringify(ANALYTICS_HOST)}) return state.original.call(globalThis, input, init)
          let eventTypes = null
          try {
            eventTypes = (JSON.parse(String(init && init.body)).events ?? []).map(event => event.event_type)
          } catch {}
          state.requests.push({
            method: String((init && init.method) ?? 'GET'),
            path: new URL(url).pathname,
            eventTypes,
            headerNames: Object.keys((init && init.headers) ?? {}),
            at: Date.now()
          })
          return new Response(null, { status: 204 })
        }
        state.guard = guard
        globalThis.fetch = guard
        globalThis.__mp113 = state
      }
      const sentry = process.mainModule.require('electron').session.fromPartition(${JSON.stringify(SENTRY_SESSION)})
      await sentry.setProxy({
        pacScript:
          'data:text/plain,' +
          encodeURIComponent('function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:1"; }')
      })
      return {
        fetchGuarded: globalThis.fetch === globalThis.__mp113.guard,
        sentryRoute: await sentry.resolveProxy('https://egress-guard.invalid/envelope/')
      }`)
  const readReportingState = () =>
    main<ReportingState>(`${FIND_APPLICATION}
      return {
        analyticsActivated: application.get('AnalyticsService').isActivated,
        errorReportingEnabled: application.get('ErrorReportingService').enabled,
        requests: globalThis.__mp113 ? globalThis.__mp113.requests : null
      }`)
  const restoreEgress = () =>
    main(`${FIND_APPLICATION}
      const state = globalThis.__mp113
      if (state) {
        if (globalThis.fetch === state.guard) globalThis.fetch = state.original
        delete globalThis.__mp113
      }
      await process.mainModule.require('electron').session.fromPartition(${JSON.stringify(SENTRY_SESSION)}).setProxy({
        mode: 'direct'
      })
      return true`)

  const openPrivacySettings = async () => {
    await openSettingsSection(page, 'Data')
    await expect(privacyRow()).toBeVisible()
  }
  const enableReporting = async () => {
    await privacySwitch().click()
    await expect(privacySwitch()).toBeChecked()
    await expect(policyGate()).toBeVisible()
    await expect(policyGate()).toContainText(
      en['privacy_policy_update.description_before_link'] + en['privacy_policy_update.policy']
    )
  }
  const disableReporting = async () => {
    await privacySwitch().click()
    await expect(privacySwitch()).not.toBeChecked()
    await expect.poll(async () => (await readPreferences()).enabled).toBe(false)
  }

  try {
    await openPrivacySettings()
    // The switch sits under its own heading and names what it controls; the product exposes no other copy for it.
    await expect(privacyRow().locator('xpath=preceding::*[@role="heading"][1]')).toHaveText(
      en['settings.privacy.title']
    )
    await expect(privacyRow()).toContainText(en['settings.privacy.enable_privacy_mode'])
    await screenshot('MP-113 privacy settings')

    // Record the current state: the harness keeps reporting off, so the service must start inactive.
    expect(original.enabled, 'this scenario starts from the harness baseline with reporting off').toBe(false)
    await expect(privacySwitch()).not.toBeChecked()
    const guard = await guardEgress()
    expect(guard.fetchGuarded, 'the fetch guard must be in place before any consent is granted').toBe(true)
    expect(guard.sentryRoute, 'error reports must be routed to a closed loopback port').toContain('PROXY 127.0.0.1:1')
    const initial = await readReportingState()
    expect(initial).toMatchObject({ analyticsActivated: false, errorReportingEnabled: false })
    await attach('MP-113 reporting state before toggling', initial)

    // Enabling asks for the updated privacy policy first; declining leaves reporting off.
    await enableReporting()
    await screenshot('MP-113 enabling reporting requires the privacy policy')
    await policyGate().getByRole('button', { name: en['common.decline'], exact: true }).click()
    await expect(policyGate()).toBeHidden()
    await expect(privacySwitch()).not.toBeChecked()
    expect(await readPreferences()).toEqual(original)
    expect(await readReportingState()).toMatchObject({ analyticsActivated: false, errorReportingEnabled: false })

    // Accepting grants consent: the real service activates and attempts its launch report, answered locally.
    await enableReporting()
    await policyGate().getByRole('button', { name: en['onboarding.privacy.accept_and_continue'], exact: true }).click()
    await expect(policyGate()).toBeHidden()
    await expect(privacySwitch()).toBeChecked()
    await expect.poll(readPreferences).toEqual({ enabled: true, policyVersion: LATEST_PRIVACY_POLICY_VERSION })
    await expect
      .poll(readReportingState, { timeout: 20_000 })
      .toMatchObject({ analyticsActivated: true, errorReportingEnabled: true })
    await expect
      .poll(async () => (await readReportingState()).requests?.length ?? 0, {
        timeout: 20_000,
        message: 'the enabled analytics service attempts its launch report'
      })
      .toBeGreaterThanOrEqual(1)
    const enabled = await readReportingState()
    expect(enabled.requests).toEqual([
      expect.objectContaining({ method: 'POST', path: '/api/events', eventTypes: ['app_launch'] })
    ])
    await attach('MP-113 intercepted launch report while enabled', enabled)
    await screenshot('MP-113 reporting enabled')

    // Turning the switch off deactivates both services at once and nothing follows in the next flush window.
    await disableReporting()
    await expect.poll(readReportingState).toMatchObject({ analyticsActivated: false, errorReportingEnabled: false })
    const sentBeforeSilence = (await readReportingState()).requests?.length ?? -1
    await page.waitForTimeout(FLUSH_INTERVAL_MS + 1_000)
    const disabled = await readReportingState()
    expect(disabled).toMatchObject({ analyticsActivated: false, errorReportingEnabled: false })
    expect(disabled.requests).toHaveLength(sentBeforeSilence)
    await attach('MP-113 reporting state after turning off', disabled)
    await screenshot('MP-113 reporting disabled')

    // Restart: the guard comes back first, then the persisted state decides whether anything may leave.
    const previousPid = app.record.electronPid
    page = await app.restart()
    await dismissOnboarding(page)
    expect(app.record.electronPid).not.toBe(previousPid)
    const restartedGuard = await guardEgress()
    expect(restartedGuard.fetchGuarded).toBe(true)
    expect(restartedGuard.sentryRoute).toContain('PROXY 127.0.0.1:1')
    await expect.poll(readPreferences).toEqual({ enabled: false, policyVersion: LATEST_PRIVACY_POLICY_VERSION })
    await openPrivacySettings()
    await expect(privacySwitch()).not.toBeChecked()
    await expect(privacyRow()).toContainText(en['settings.privacy.enable_privacy_mode'])
    await page.waitForTimeout(FLUSH_INTERVAL_MS + 1_000)
    const restarted = await readReportingState()
    expect(restarted).toMatchObject({ analyticsActivated: false, errorReportingEnabled: false })
    expect(restarted.requests, 'a restart with reporting off must not attempt any statistics request').toEqual([])
    await attach('MP-113 reporting state after restart', restarted)
    await screenshot('MP-113 disabled reporting persists after restart')

    // The diagnostics privacy statement shown before an export must agree: nothing is uploaded on its own.
    await closeSettings(page)
    await openHelpMenu(page)
    await page.getByText(en['settings.doctor.title'], { exact: true }).click()
    const doctor = page.getByRole('dialog', { name: en['settings.doctor.title'], exact: true })
    await doctor.getByRole('button', { name: en['settings.doctor.actions.more'], exact: true }).click()
    await page.getByRole('menuitem', { name: en['settings.doctor.panels.export'], exact: true }).click()
    const logsSource = page.getByRole('switch', {
      name: en['settings.about.diagnostics.sources.logs.title'],
      exact: true
    })
    // Logs count as sensitive, so the export asks before anything else and never reaches a native save dialog.
    if (!(await logsSource.isChecked())) await logsSource.check()
    await expect(logsSource).toBeChecked()
    await page.getByRole('button', { name: en['settings.about.diagnostics.actions.export'], exact: true }).click()
    const statement = page.getByRole('dialog', { name: en['settings.about.diagnostics.privacy.title'], exact: true })
    await expect(statement).toBeVisible()
    await expect(
      statement.getByText(en['settings.about.diagnostics.privacy.description'], { exact: true })
    ).toBeVisible()
    expect(en['settings.about.diagnostics.privacy.description']).toMatch(/does not redact or upload them automatically/)
    await screenshot('MP-113 diagnostics privacy statement')
    await statement.getByRole('button', { name: en['settings.about.diagnostics.actions.cancel'], exact: true }).click()
    await expect(statement).toBeHidden()
    const exportDialog = page.getByRole('dialog', { name: en['settings.doctor.panels.export'], exact: true })
    await exportDialog.getByRole('button', { name: en['common.close'], exact: true }).click()
    await expect(exportDialog).toBeHidden()
  } finally {
    page = await app.mainWindow()
    // Reporting goes off before the guards do, so nothing can leave while the process is still guarded.
    await page.evaluate(
      async (original) =>
        window.api.preference.setMultiple({
          'app.privacy.data_collection.enabled': original.enabled,
          'app.privacy.policy_version': original.policyVersion
        }),
      original
    )
    await expect.poll(readPreferences).toEqual(original)
    await restoreEgress().catch((error) =>
      testInfo.attach('MP-113 egress guard restore failure', {
        body: error instanceof Error ? error.message : String(error),
        contentType: 'text/plain'
      })
    )
  }
}
