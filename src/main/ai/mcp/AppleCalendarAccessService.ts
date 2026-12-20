import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { app, shell } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { isMcpServerSupportedHere } from '@data/services/mcpServerSupport'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import { type CalendarAccessStatus, CalendarAccessStatusSchema } from '@shared/ipc/schemas/system'
import { BuiltinMcpServerNames, isAppleCalendarMcpServer } from '@shared/utils/mcp'

const logger = loggerService.withContext('AppleCalendarAccessService')
const execFileAsync = promisify(execFile)

/** System Settings › Privacy & Security › Calendars. */
const CALENDAR_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars'
const STATUS_TIMEOUT_MS = 10_000
const HelperOutputSchema = z.object({ status: CalendarAccessStatusSchema })
const isSupported = () =>
  PRESET_MCP_SERVERS.some(
    (preset) => preset.name === BuiltinMcpServerNames.appleCalendar && isMcpServerSupportedHere(preset)
  )

/**
 * Calendar access for the Apple Calendar MCP server, read through its bundled helper.
 *
 * A running helper never sees access change in either direction, and keeps reading real
 * data after access is revoked; only a new process sees the new status. Each helper
 * subcommand runs in a new process, so this service reads the status whenever the server
 * starts a helper, restarts the enabled server whenever a later read differs, and rereads
 * when a window gains focus so changes made in System Settings are caught while the
 * server's settings page is closed.
 */
@Injectable('AppleCalendarAccessService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['McpRuntimeService'])
export class AppleCalendarAccessService extends BaseService {
  private lastStatus?: CalendarAccessStatus
  // Nothing says which access the running helper has: its starting read failed or saw a change.
  private startingStatusUnknown = false
  private pendingRead?: Promise<unknown>
  private pendingRequest?: Promise<CalendarAccessStatus>
  private stopping?: AbortController

  protected onInit(): void {
    // A prompt left open at quit would otherwise outlive Cherry with its helper.
    const stopping = new AbortController()
    this.stopping = stopping
    this.registerDisposable(() => stopping.abort())
    if (!isSupported()) return
    const onFocus = () => this.rereadWhileEnabled()
    app.on('browser-window-focus', onFocus)
    this.registerDisposable(() => app.removeListener('browser-window-focus', onFocus))
    this.registerDisposable(
      application.get('McpRuntimeService').onConnectionOpening((server) => {
        if (isAppleCalendarMcpServer(server)) this.readStartingStatus()
      })
    )
  }

  /** Reads the status without prompting. */
  async getStatus(): Promise<CalendarAccessStatus> {
    return this.observe(await runHelper('status', { timeout: STATUS_TIMEOUT_MS }))
  }

  /**
   * Prompts only while the status is undetermined, then reports the resulting status. Calls made
   * while a prompt is open share it: the Grant button and both server switches can ask at once.
   */
  async requestAccess(): Promise<CalendarAccessStatus> {
    // No timeout: the helper waits for the user to answer the system prompt.
    this.pendingRequest ??= runHelper('request-access', { signal: this.stopping?.signal })
      .then((status) => this.observe(status))
      .finally(() => (this.pendingRequest = undefined))
    return this.pendingRequest
  }

  async openSettings(): Promise<void> {
    if (!isSupported()) return
    // Not `system.shell.open_website`: its protocol allowlist drops `x-apple.systempreferences:`.
    await shell.openExternal(CALENDAR_SETTINGS_URL)
  }

  /** One read at a time, and only while the server runs; failures leave the last status in place. */
  private rereadWhileEnabled(): void {
    if (this.pendingRead || !findEnabledServer()) return
    this.pendingRead = this.getStatus()
      .catch((error) => logger.warn('Failed to reread calendar access', error as Error))
      .finally(() => (this.pendingRead = undefined))
  }

  /** The new helper sees the current status, so this read replaces the last one without a restart. */
  private readStartingStatus(): void {
    runHelper('status', { timeout: STATUS_TIMEOUT_MS }).then(
      (status) => {
        // The helper and this read are separate processes, so a change since the last read may fall between them.
        this.startingStatusUnknown = this.lastStatus !== undefined && this.lastStatus !== status
        this.lastStatus = status
      },
      (error) => {
        this.startingStatusUnknown = true
        logger.warn('Failed to read calendar access for a starting server', error as Error)
      }
    )
  }

  private observe(status: CalendarAccessStatus): CalendarAccessStatus {
    const changed = this.startingStatusUnknown || (this.lastStatus !== undefined && this.lastStatus !== status)
    this.startingStatusUnknown = false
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

// Not `findByIdOrName`: names are labels, so a user's server may share this one's name.
const findEnabledServer = () => mcpServerService.list({ isActive: true }).items.find(isAppleCalendarMcpServer)

async function runHelper(
  command: 'status' | 'request-access',
  options: { timeout?: number; signal?: AbortSignal }
): Promise<CalendarAccessStatus> {
  if (!isSupported()) return 'restricted'
  const helper = application.getPath('feature.mcp.apple_calendar_helper_file')
  const { stdout } = await execFileAsync(helper, [command], options)
  return HelperOutputSchema.parse(JSON.parse(stdout)).status
}
