import { once } from 'node:events'

import { app, nativeTheme } from 'electron'

import { application, STARTUP_FEEDBACK_DELAY_MS } from '@application'
import { loggerService } from '@logger'
import { type Disposable, toDisposable } from '@main/core/lifecycle'
import { createNativeWindow, loadWindowEntry } from '@main/core/window/nativeWindow'
import { WindowType } from '@main/core/window/types'
import { getWindowTypeMetadata, mergeWindowOptions } from '@main/core/window/windowRegistry'
import { type DatabaseUpgrade, onDatabaseUpgradeStarted } from '@main/data/db/databaseUpgrade'
import { resolveSystemLanguage, t } from '@main/i18n'
import { DATABASE_UPGRADE_COMPLETED_CHANNEL } from '@shared/types/databaseUpgrade'

const logger = loggerService.withContext('DatabaseUpgradeWindow')

export function watchDatabaseUpgradeWindow(): Disposable {
  const active = new Set<AbortController>()
  const subscription = onDatabaseUpgradeStarted(({ readSnapshot, completion }) => {
    const pending = new AbortController()
    active.add(pending)
    const timer = setTimeout(() => {
      void showDatabaseUpgradeWindow(readSnapshot, pending.signal).catch((error) => {
        if (!pending.signal.aborted) logger.warn('Could not show the database upgrade window', error)
      })
    }, STARTUP_FEEDBACK_DELAY_MS)
    pending.signal.addEventListener(
      'abort',
      () => {
        active.delete(pending)
        clearTimeout(timer)
      },
      { once: true }
    )
    void completion.then(
      () => {
        if (pending.signal.aborted) return
        pending.abort()
        application.startupPanel?.webContents.send(DATABASE_UPGRADE_COMPLETED_CHANNEL)
      },
      () => pending.abort()
    )
  })
  return toDisposable(() => {
    subscription.dispose()
    for (const pending of active) pending.abort()
  })
}

async function showDatabaseUpgradeWindow(
  readSnapshot: DatabaseUpgrade['readSnapshot'],
  signal: AbortSignal
): Promise<void> {
  await app.whenReady()
  if (signal.aborted) return
  const settings = readSnapshot([
    'app.language',
    'app.zoom_factor',
    'ui.theme_mode',
    'ui.theme_user.color_primary',
    'ui.theme_user.font_family'
  ])

  const theme = settings['ui.theme_mode']
  if (theme === 'dark' || theme === 'light') nativeTheme.themeSource = theme
  const language = resolveSystemLanguage(settings['app.language'] || app.getLocale())
  const query = {
    databaseUpgrade: t('startup.updating_database', undefined, language),
    language,
    primaryColor: settings['ui.theme_user.color_primary'],
    fontFamily: settings['ui.theme_user.font_family'],
    usedDatabaseBytes: String(settings.usedDatabaseBytes)
  }
  const metadata = getWindowTypeMetadata(WindowType.DatabaseUpgrade)
  const config = mergeWindowOptions(WindowType.DatabaseUpgrade, {
    webPreferences: { zoomFactor: settings['app.zoom_factor'] }
  })
  const window = createNativeWindow(metadata, config)
  const preventClose = (event: Electron.Event) => event.preventDefault()
  const release = () => {
    window.off('close', preventClose)
    if (!window.isDestroyed() && window !== application.startupPanel) window.destroy()
  }
  window.on('close', preventClose)
  signal.addEventListener('abort', release, { once: true })
  try {
    await Promise.all([once(window, 'ready-to-show', { signal }), loadWindowEntry(window, metadata.htmlPath, query)])
    if (!signal.aborted && !window.isDestroyed()) {
      application.dismissStartupPanel()
      application.showStartupPanel(window)
      logger.info('Database upgrade window shown', { usedDatabaseBytes: settings.usedDatabaseBytes })
    }
  } catch (error) {
    signal.removeEventListener('abort', release)
    release()
    throw error
  }
}
