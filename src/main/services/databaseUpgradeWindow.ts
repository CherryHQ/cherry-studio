import { app, nativeTheme } from 'electron'

import { application, type StartupMainWindow } from '@application'
import { createNativeWindow, loadWindowEntry } from '@main/core/window/nativeWindow'
import { WindowType } from '@main/core/window/types'
import { applySavedBounds } from '@main/core/window/windowBoundsTracker'
import { getWindowTypeMetadata, mergeWindowOptions } from '@main/core/window/windowRegistry'
import { readDatabaseUpgradeSettings } from '@main/data/db/databaseUpgrade'
import { readPersistedCache } from '@main/data/readPersistedCache'
import { resolveSystemLanguage, t } from '@main/i18n'

import { resolveMainWindowOptions } from './mainWindowBounds'
import { getMainWindowOptions } from './mainWindowOptions'

export async function prepareDatabaseUpgradeWindow(): Promise<StartupMainWindow | undefined> {
  const settings = readDatabaseUpgradeSettings(
    application.getPath('app.database.file'),
    application.getPath('app.database.migrations')
  )
  if (!settings || settings['app.tray.on_launch']) return

  await app.whenReady()
  const theme = settings['ui.theme_mode']
  if (theme === 'dark' || theme === 'light') nativeTheme.themeSource = theme
  const language = resolveSystemLanguage(settings['app.language'] || app.getLocale())
  const query = {
    databaseUpgrade: t('startup.updating_database', undefined, language),
    language,
    fontFamily: settings['ui.theme_user.font_family']
  }
  const metadata = getWindowTypeMetadata(WindowType.Main)
  const config = mergeWindowOptions(
    WindowType.Main,
    getMainWindowOptions(settings['app.zoom_factor'], settings['app.use_system_title_bar'])
  )
  const bounds = readPersistedCache(application.getPath('app.userdata', 'cache.json'))['window.bounds']
  const saved = applySavedBounds(config, bounds?.[WindowType.Main])
  resolveMainWindowOptions(config)
  const window = createNativeWindow(metadata, { ...config, closable: false })
  const startup = application.holdStartupMainWindow(window)

  // Wait for both the entry and its first paint before allowing BeforeReady to start.
  const ready = Promise.withResolvers<void>()
  const failure = Promise.withResolvers<never>()
  const painted = () => ready.resolve()
  const failed = () => failure.reject(new Error('Database upgrade window closed before first paint'))
  const timeout = setTimeout(() => failure.reject(new Error('Database upgrade window did not paint')), 30_000)
  window.once('ready-to-show', painted)
  window.once('closed', failed)
  window.webContents.once('render-process-gone', failed)
  try {
    await Promise.race([
      Promise.all([ready.promise, loadWindowEntry(window, metadata.htmlPath, query)]),
      failure.promise
    ])
    if (saved?.isMaximized) window.maximize()
    window.show()
    return startup
  } catch (error) {
    if (!window.isDestroyed()) window.destroy()
    throw error
  } finally {
    clearTimeout(timeout)
    window.removeListener('ready-to-show', painted)
    window.removeListener('closed', failed)
    if (!window.isDestroyed()) window.webContents.removeListener('render-process-gone', failed)
  }
}
