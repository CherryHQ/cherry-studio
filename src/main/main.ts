/**
 * Electron main-process entry — preboot → bootstrap → running.
 *
 * DO NOT add new code here. If you feel the need to, you almost certainly
 * misunderstand the startup timing or service architecture. New services
 * belong in the lifecycle system (see core/lifecycle/); non-removable
 * preboot steps belong in core/preboot/; removable capabilities that must
 * execute at preboot time belong in their nature-home (e.g. services/)
 * and are invoked from here. This file is glue — it should only shrink.
 */

// BootConfig must load before any other import (configures userData path)
// Exception: the OS support gate runs even earlier — it exits on unsupported
// Windows before any profile-backed import (bootConfig/logger) is evaluated,
// so a rejected launch touches no profile file. See osSupportEarlyGate.ts.
import '@main/core/preboot/osSupportEarlyGate'
import '@main/data/bootConfig'
import { app, protocol } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { MCP_APP_SCHEME_DECLARATION } from '@main/ai/mcp/mcpAppResource'
import { serviceList } from '@main/core/application/serviceRegistry'
// Preboot phase — order matters. See core/preboot/README.md.
import { prepareBackupRestoreSession, runBackupRestoreGate } from '@main/core/preboot/backupRestoreGate'
import { configureChromiumFlags } from '@main/core/preboot/chromiumFlags'
import { initCrashTelemetry } from '@main/core/preboot/crashTelemetry'
import { runLegacyUpgradeGate } from '@main/core/preboot/legacyUpgradeGate'
import { runOsSupportGate } from '@main/core/preboot/osSupportGate'
import { sanitizeProcessEnv } from '@main/core/preboot/sanitizeProcessEnv'
import { requireSingleInstance } from '@main/core/preboot/singleInstance'
import { resolveUserDataLocation } from '@main/core/preboot/userDataLocation'
import { MINI_APP_SCHEME_DECLARATION } from '@main/features/miniApp/runtime/protocol'
import { watchDatabaseUpgradeWindow } from '@main/services/databaseUpgradeWindow'
import { runDataReset } from '@main/services/dataReset'
import { initSentry } from '@main/services/errorReporting'
import { CHERRY_MEDIA_SCHEME_DECLARATION } from '@main/services/mediaProtocol'
import { configureRemoteDebugging } from '@main/services/remoteDebugging'
import { runUserDataRelocation } from '@main/services/userDataRelocation'
import { getApplicationId } from '@main/utils/appEdition'

import { registerIpc } from './ipc'
import { versionService } from './services/VersionService'

sanitizeProcessEnv()
// Unsupported Windows releases exit here, before userData is resolved or
// any profile file is touched. The early import above already exited during
// module evaluation (before logger construction); this body call is the second
// line of defense and keeps the ordering explicit for tests.
if (runOsSupportGate() === 'handled') {
  // runOsSupportGate already quit; this return only matters under test mocks.
} else {
  // should be the first to resolveUserDataLocation()
  resolveUserDataLocation()
}
requireSingleInstance()
configureChromiumFlags()
configureRemoteDebugging()
initCrashTelemetry()
// Freeze the path registry — bootstrap() asserts this completed.
application.initPathRegistry()
const isolatedRestoreSession = prepareBackupRestoreSession()
initSentry()
// Privileged schemes must be declared before the app is ready, and only ONCE per
// process — startApp() itself awaits app.whenReady(), so this cannot move in there.
protocol.registerSchemesAsPrivileged([
  CHERRY_MEDIA_SCHEME_DECLARATION,
  MINI_APP_SCHEME_DECLARATION,
  MCP_APP_SCHEME_DECLARATION
])

const logger = loggerService.withContext('MainEntry')

const startApp = async () => {
  // Reset before backup, migration, or services open user data.
  runDataReset()

  // userData relocation: a pending/failed relocation makes this a dedicated
  // relocation launch (execute or explain, then relaunch) before any service
  // opens files under the source tree. See services/userDataRelocation/README.md.
  const relocationResult = await runUserDataRelocation()
  if (relocationResult === 'handled') return

  // Backup-restore gate: swap in a staged restored DB (if any) before the v2
  // migration gate reads the DB. An isolated restore launch must relaunch
  // before services can use the path registry's original session snapshot.
  const restoreResult = await runBackupRestoreGate(isolatedRestoreSession)
  if (restoreResult === 'handled') return

  const upgradeResult = await runLegacyUpgradeGate()
  if (upgradeResult === 'handled') return

  /**
   * @quirk windows-aumid-length-limit: Call app.setAppUserModelId directly with edition ID (+ '.Development' in dev) instead of electron-toolkit helper
   * @why electron-toolkit substitutes process.execPath in development, which can exceed Windows' 128-character no-space AppUserModelID limit
   * @revisit Permanent Windows Shell AUMID specification constraint
   */
  if (process.platform === 'win32') {
    app.setAppUserModelId(`${getApplicationId()}${app.isPackaged ? '' : '.Development'}`)
  }

  application.registerAll(serviceList)
  const bootstrapPromise = application.bootstrap(watchDatabaseUpgradeWindow)

  await app.whenReady()
  // Wait for lifecycle bootstrap (all core services are now ready)
  await bootstrapPromise

  // Record current version for upgrade-path tracking
  versionService.recordCurrentVersion()

  // Legacy monolithic IPC registration — causes timing coupling between
  // bootstrap and IPC readiness. TODO(v2): decompose into per-service
  // ipcHandle/ipcOn inside lifecycle services.
  await registerIpc()
}

// Top-level safety net: bootstrap() handles known fatal errors internally
// (ServiceInitError → dialog → exit/relaunch), so this catch only fires
// for unexpected errors that escape the normal handling path.
startApp().catch((error) => {
  logger.error('Fatal startup error:', error)
  application.forceExit(1)
})
