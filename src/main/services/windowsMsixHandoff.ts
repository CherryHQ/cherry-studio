import { win32 as path } from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { compareWindowsPaths, type MsixHandoff, readWindowsShortcut } from '@main/core/preboot/windowsMsixHandoff'
import { updatePackageShortcut } from '@main/services/externalApp'

const logger = loggerService.withContext('WindowsMsixHandoff')

/** Persist the confirmed profile via PreferenceService, then update matching Windows shortcuts. */
export async function completeMsixHandoff(handoff: MsixHandoff): Promise<void> {
  const { profile, legacyExecutable, shortcutPaths, family, locationKey } = handoff
  try {
    const preferences = application.get('PreferenceService')
    const locations = preferences.get('BootConfig.app.user_data_path') ?? {}
    if (locations[locationKey] !== profile) {
      await preferences.set('BootConfig.app.user_data_path', { ...locations, [locationKey]: profile })
    }
  } catch (error) {
    logger.error('Could not save MSIX profile selection', { error })
    return
  }

  const systemRoot = process.env.SystemRoot
  const explorer = systemRoot && path.isAbsolute(systemRoot) ? path.join(systemRoot, 'explorer.exe') : undefined
  const appUserModelId = family + '!CherryStudio'
  const pilotArguments = 'shell:AppsFolder\\' + appUserModelId
  for (const shortcut of shortcutPaths) {
    const link = readWindowsShortcut(shortcut)
    if (!link?.target) continue
    const args = link.args ?? ''
    const targetsNsis = Boolean(legacyExecutable) && !args && compareWindowsPaths(link.target, legacyExecutable!)
    const targetsPilot = Boolean(explorer) && args === pilotArguments && compareWindowsPaths(link.target, explorer!)
    if (!targetsNsis && !targetsPilot) continue
    try {
      await updatePackageShortcut(shortcut, path.normalize(link.target).toLowerCase(), args, appUserModelId)
    } catch (error) {
      logger.warn('Could not update the old shortcut', { shortcut, error })
    }
  }
}
