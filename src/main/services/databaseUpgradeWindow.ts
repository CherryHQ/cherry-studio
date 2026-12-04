import { app, nativeTheme } from 'electron'

import { application, type StartupPanel } from '@application'
import { createNativeWindow, loadWindowEntry } from '@main/core/window/nativeWindow'
import { WindowType } from '@main/core/window/types'
import { getWindowTypeMetadata, mergeWindowOptions } from '@main/core/window/windowRegistry'
import { readDatabaseUpgradeSettings } from '@main/data/db/databaseUpgrade'
import { resolveSystemLanguage, t } from '@main/i18n'
import { DATABASE_UPGRADE_COMPLETED_CHANNEL } from '@shared/types/databaseUpgrade'

export async function prepareDatabaseUpgradeWindow(): Promise<StartupPanel | undefined> {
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
    primaryColor: settings['ui.theme_user.color_primary'],
    fontFamily: settings['ui.theme_user.font_family'],
    usedDatabaseBytes: String(settings.usedDatabaseBytes)
  }
  const metadata = getWindowTypeMetadata(WindowType.DatabaseUpgrade)
  const config = mergeWindowOptions(WindowType.DatabaseUpgrade, {
    webPreferences: { zoomFactor: settings['app.zoom_factor'] }
  })
  const window = createNativeWindow(metadata, config)
  const protection = application.protectStartupPanel(window)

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
    window.show()
    return {
      window,
      dispose: protection.dispose,
      complete: () => {
        if (!window.isDestroyed()) window.webContents.send(DATABASE_UPGRADE_COMPLETED_CHANNEL)
      }
    }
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
