import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { Browser, Page } from '@playwright/test'
import { chromium } from '@playwright/test'

import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { SubWindowInitData } from '@shared/types/subWindow'

import { loadTestConfig, type RegressionTestConfig } from '../../../scripts/e2e/regression/config'
import { assertOwnedAppIsolation, prepareWindowsCdpConnection } from '../../../scripts/e2e/regression/debugBridge'
import type { EmbeddingProviderConfig } from '../../../scripts/e2e/regression/embeddingMock'
import {
  adoptRelaunchedApp,
  assertNoLaunchFailure,
  ensureProfile,
  readAppRecord,
  readOwnedRecord,
  restartApp,
  stopApp,
  type AppRecord
} from '../../../scripts/e2e/regression/lifecycle'
import { getRunPaths, type RunPaths } from '../../../scripts/e2e/regression/paths'
import { cancelNativeFileDialogs } from '../../../scripts/e2e/regression/systemAutomation'
import type { TestProfile } from '../../../scripts/e2e/regression/types'
import { dismissTransientDialogs } from './helpers/navigation'

const MAIN_WINDOW_PATH = '/windows/main/index.html'

const rootVisible = (page: Page, timeout: number) =>
  page
    .locator('#root')
    .waitFor({ state: 'visible', timeout })
    .then(
      () => true,
      () => false
    )

export class RegressionApp {
  readonly paths: RunPaths
  private browser?: Browser

  constructor(
    runDirectory: string,
    readonly caseId: string,
    private readonly embeddingConfig?: EmbeddingProviderConfig
  ) {
    const paths = getRunPaths(runDirectory)
    this.paths = { ...paths, workspace: join(paths.workspace, `agent-workspace-${caseId}`) }
    mkdirSync(this.paths.workspace, { recursive: true })
    copyFileSync(join(paths.workspace, 'TASK.md'), join(this.paths.workspace, 'TASK.md'))
  }

  get workspaceName(): string {
    return basename(this.paths.workspace)
  }

  fixturesPath(...segments: string[]): string {
    return join(this.paths.fixtures, ...segments)
  }

  resourceName(name: string): string {
    return `${name} ${this.caseId}`
  }

  get config(): RegressionTestConfig {
    return loadTestConfig(this.paths.root)
  }

  get embeddingProvider(): EmbeddingProviderConfig {
    if (!this.embeddingConfig) throw new Error('Embedding mock fixture is required')
    return this.embeddingConfig
  }

  get record(): AppRecord {
    return readAppRecord(this.paths)
  }

  async disconnect(): Promise<void> {
    if (this.browser?.isConnected()) await this.browser.close()
    this.browser = undefined
  }

  private recoveredOwnership = false

  private async connect(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser
    assertNoLaunchFailure(this.paths)
    let record = this.record
    try {
      await assertOwnedAppIsolation(record, join(this.paths.profiles, record.profile, 'home'))
    } catch (error) {
      // The recorded instance crashed or lost its inspector; one stale record would fail every
      // later case. Relaunch once — the re-check below still gates the replacement process.
      if (this.recoveredOwnership) throw error
      this.recoveredOwnership = true
      try {
        await this.disconnect()
        try {
          record = await restartApp(this.paths)
        } catch (launchError) {
          const reason = launchError instanceof Error ? launchError.message : String(launchError)
          let runnerPid = record.runnerPid
          try {
            runnerPid = readOwnedRecord(this.paths).runnerPid
          } catch {
            // The previous record still identifies the failed recovery attempt.
          }
          mkdirSync(join(this.paths.root, 'state'), { recursive: true })
          writeFileSync(
            this.paths.appLaunchFailure,
            JSON.stringify({ reason, recordedAt: new Date().toISOString(), runnerPid })
          )
          throw launchError
        }
        await assertOwnedAppIsolation(record, join(this.paths.profiles, record.profile, 'home'))
      } catch (recoveryError) {
        if (error instanceof Error) error.cause = recoveryError
        throw error
      }
    }
    const { cdpPort } = record
    await prepareWindowsCdpConnection(record)
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, {
      isLocal: true,
      noDefaults: true,
      timeout: 30_000
    })
    return this.browser
  }

  /** Set by cases that deliberately leave the window hidden (tray-only startup or close-to-tray). */
  windowHiddenExpected = false
  private recoveringWindow = false

  async mainWindow(): Promise<Page> {
    const page = await this.findMainWindow()
    if (this.windowHiddenExpected) return page
    if (await rootVisible(page, 5_000)) return page
    // The guard stays set until the recovery wait finishes, so a renderer that is still
    // slow after the restart gets one bounded wait instead of another restart.
    if (this.recoveringWindow) {
      await page.locator('#root').waitFor({ state: 'visible', timeout: 60_000 })
      return page
    }
    // A case that hides the window leaves the renderer mounted but unrendered, so every
    // later case would spend its timeout on a hidden #root. Reveal the window instead.
    this.recoveringWindow = true
    try {
      if ((await this.revealWindow()) && (await rootVisible(page, 60_000))) return page
      await this.disconnect()
      await restartApp(this.paths)
      return await this.mainWindow()
    } finally {
      this.recoveringWindow = false
    }
  }

  private async findMainWindow(): Promise<Page> {
    const deadline = Date.now() + 60_000
    do {
      const browser = await this.connect()
      const page = browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((candidate) => {
          try {
            return new URL(candidate.url()).pathname.endsWith(MAIN_WINDOW_PATH)
          } catch {
            return false
          }
        })
      if (page) return page
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500))
    } while (Date.now() < deadline)
    throw new Error('Cherry Studio main window was not ready within 60 seconds')
  }

  private async revealWindow(): Promise<boolean> {
    if (this.record.platform !== 'macos') return false
    const { inspectStartup } = await import('./helpers/startupInspection')
    return inspectStartup(this, 'show').then(
      () => true,
      () => false
    )
  }

  async window(pathFragment: string, tab?: string | { title: string }): Promise<Page> {
    const browser = await this.connect()
    const deadline = Date.now() + 30_000
    do {
      const pages = browser
        .contexts()
        .flatMap((context) => context.pages())
        .filter((candidate) => candidate.url().toLowerCase().includes(pathFragment.toLowerCase()))
      for (const page of pages) {
        if (!tab) return page
        const data = await page
          .evaluate(async () => {
            const result = (await window.api.ipcApi.request(
              'window.get_init_data'
            )) as IpcResult<SubWindowInitData | null>
            return result.ok ? result.data : null
          })
          .catch(() => null)
        if (typeof tab === 'string' ? data?.tabId === tab : data?.title === tab.title) return page
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
    } while (Date.now() < deadline)
    throw new Error(
      `Window not found: ${pathFragment}${tab ? ` (tab ${typeof tab === 'string' ? tab : tab.title})` : ''}`
    )
  }

  async cleanupTransientUi(mainWindow: Page): Promise<void> {
    await cancelNativeFileDialogs(this.record.platform, this.paths)
    const browser = await this.connect()
    const pages = browser.contexts().flatMap((context) => context.pages())
    for (const capture of pages.filter((page) => /\/windows\/screenshot\//i.test(page.url()))) {
      try {
        const result = (await capture.evaluate(() => window.api.ipcApi.request('screenshot.cancel'))) as IpcResult<void>
        if (!result.ok) throw new Error(`Screenshot cleanup failed: ${result.error.code}`)
        await capture.locator('canvas').first().waitFor({ state: 'hidden', timeout: 10_000 })
      } catch (error) {
        if (!capture.isClosed()) throw error
      }
    }
    await dismissTransientDialogs(mainWindow)
    const transientPages = pages.filter((page) => /\/windows\/(quickassistant|selection)\//i.test(page.url()))
    await Promise.all(transientPages.map((page) => page.keyboard.press('Escape').catch(() => undefined)))
  }

  async stop(): Promise<void> {
    await this.disconnect()
    await stopApp(this.paths)
  }

  async restart(profile?: TestProfile): Promise<Page> {
    await this.disconnect()
    await restartApp(this.paths, profile)
    return this.mainWindow()
  }

  async adoptRelaunch(): Promise<Page> {
    await this.disconnect()
    await adoptRelaunchedApp(this.paths)
    return this.mainWindow()
  }

  async useProfile(profile: TestProfile): Promise<Page> {
    await this.disconnect()
    await ensureProfile(this.paths, profile)
    return this.mainWindow()
  }
}
