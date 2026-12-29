import fs from 'node:fs'

import { loggerService } from '@logger'
import { resolveWindowsLauncherContext, type WindowsLauncherContext } from '@main/core/preboot/windowsLauncher'

const logger = loggerService.withContext('WindowsLauncherBoot')
const STATE_SCHEMA_VERSION = 1

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

/**
 * Mark `state.json` `pendingVerification = false` after `application.bootstrap()` completes
 * successfully so `cherry-launcher` settles a freshly activated version and stops early-crash
 * rollback. Bound to `context.runningVersion` so starting a retained previous version cannot
 * clear verification state for a newer pending activation.
 */
export function confirmWindowsLauncherBoot(
  context: WindowsLauncherContext | undefined = resolveWindowsLauncherContext()
): boolean {
  if (!context || !isExistingFile(context.stateFile)) return false

  try {
    const raw = fs.readFileSync(context.stateFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false

    const state = parsed as Record<string, unknown>
    if (state.schemaVersion !== STATE_SCHEMA_VERSION) return false
    if (state.activeVersion !== context.runningVersion) {
      logger.warn('Skipping Windows launcher boot confirmation: running version does not match activeVersion', {
        runningVersion: context.runningVersion,
        activeVersion: state.activeVersion
      })
      return false
    }
    if (state.pendingVerification !== true && state.bootFailures === 0) return false

    state.pendingVerification = false
    state.bootFailures = 0

    // Write-temp + fsync + atomic replace per INV-WININST-03 durability contract.
    const tmpPath = `${context.stateFile}.tmp.${process.pid}`
    const payload = JSON.stringify(state, null, 2)
    const fd = fs.openSync(tmpPath, 'w')
    try {
      fs.writeSync(fd, payload, 0, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmpPath, context.stateFile)
    logger.info('Confirmed Windows Rust launcher boot', {
      activeVersion: state.activeVersion,
      installDir: context.installDir
    })
    return true
  } catch (error) {
    logger.warn('Could not confirm Windows Rust launcher boot state', {
      stateFile: context.stateFile,
      error
    })
    return false
  }
}
