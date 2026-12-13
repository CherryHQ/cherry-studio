import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { app, shell } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isMac } from '@main/core/platform'
import { type CalendarAccessStatus, CalendarAccessStatusSchema } from '@shared/ipc/schemas/system'
import { BuiltinMcpServerNames, isAppleCalendarMcpServer } from '@shared/utils/mcp'

const logger = loggerService.withContext('AppleCalendarAccessService')
const execFileAsync = promisify(execFile)

/** System Settings › Privacy & Security › Calendars. */
const CALENDAR_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars'
const STATUS_TIMEOUT_MS = 10_000
const HelperOutputSchema = z.object({ status: CalendarAccessStatusSchema })

/**
 * Calendar access for the Apple Calendar MCP server, read through its bundled helper.
 *
 * A running helper never sees access change in either direction, and keeps reading real
 * data after access is revoked; only a new process sees the new status. Each helper
 * subcommand runs in a new process, so this service restarts the enabled server whenever
 * a read differs from the previous one, and rereads when a window gains focus so changes
 * made in System Settings are caught while the server's settings page is closed.
 */
@Injectable('AppleCalendarAccessService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['McpRuntimeService'])
export class AppleCalendarAccessService extends BaseService {
  private lastStatus?: CalendarAccessStatus
  private focusRead?: Promise<unknown>

  protected onInit(): void {
    if (!isMac) return
    const onFocus = () => {
      if (this.focusRead || !findEnabledServer()) return
      this.focusRead = this.getStatus()
        .catch((error) => logger.warn('Failed to reread calendar access on focus', error as Error))
        .finally(() => (this.focusRead = undefined))
    }
    app.on('browser-window-focus', onFocus)
    this.registerDisposable(() => app.removeListener('browser-window-focus', onFocus))
  }

  /** Reads the status without prompting. */
  async getStatus(): Promise<CalendarAccessStatus> {
    return this.observe(await runHelper('status', STATUS_TIMEOUT_MS))
  }

  /** Prompts only while the status is undetermined, then reports the resulting status. */
  async requestAccess(): Promise<CalendarAccessStatus> {
    // No timeout: the helper waits for the user to answer the system prompt.
    return this.observe(await runHelper('request-access'))
  }

  async openSettings(): Promise<void> {
    if (!isMac) return
    // Not `system.shell.open_website`: its protocol allowlist drops `x-apple.systempreferences:`.
    await shell.openExternal(CALENDAR_SETTINGS_URL)
  }

  private observe(status: CalendarAccessStatus): CalendarAccessStatus {
    const changed = this.lastStatus !== undefined && this.lastStatus !== status
    this.lastStatus = status
    const server = changed ? findEnabledServer() : undefined
    if (server) {
      logger.info('Calendar access changed; restarting the Apple Calendar server', { status })
      void application
        .get('McpRuntimeService')
        .restartServer(server.id)
        .catch((error) => logger.warn('Failed to restart the Apple Calendar server', error as Error))
    }
    return status
  }
}

function findEnabledServer() {
  const server = mcpServerService.findByIdOrName(BuiltinMcpServerNames.appleCalendar)
  return server && isAppleCalendarMcpServer(server) && server.isActive ? server : undefined
}

async function runHelper(command: 'status' | 'request-access', timeout?: number): Promise<CalendarAccessStatus> {
  if (!isMac) return 'restricted'
  const helper = application.getPath('feature.mcp.apple_calendar_helper_file')
  const { stdout } = await execFileAsync(helper, [command], { timeout })
  return HelperOutputSchema.parse(JSON.parse(stdout)).status
}
