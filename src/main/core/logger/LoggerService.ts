/* oxlint-disable syntax/no-restricted-syntax */
import fs from 'node:fs'
import os from 'os'
import path from 'path'
import { isMainThread } from 'worker_threads'

import { app, ipcMain } from 'electron'
import winston from 'winston'
import DailyRotateFile from 'winston-daily-rotate-file'

import { DIAGNOSTICS_ENABLED } from '@main/core/diagnostics'
import { LOGS_DIR } from '@main/core/paths/constants'
import { isDev } from '@main/core/platform'
import { IpcChannel } from '@shared/IpcChannel'
import type { ErrorObservation } from '@shared/types/errorReporting'
import type { LogContextData, LogLevel, LogSourceWithContext } from '@shared/types/logger'
import { LEVEL, LEVEL_MAP, MAX_LOG_RETENTION_DAYS } from '@shared/types/logger'
import { maskSecretTokens, redactSecretText } from '@shared/utils/redaction'

import { parseLogFileName } from './logFileName'

const ANSICOLORS = {
  RED: '\x1b[31m',
  GREEN: '\x1b[32m',
  YELLOW: '\x1b[33m',
  BLUE: '\x1b[34m',
  MAGENTA: '\x1b[35m',
  CYAN: '\x1b[36m',
  END: '\x1b[0m',
  BOLD: '\x1b[1m',
  ITALIC: '\x1b[3m',
  UNDERLINE: '\x1b[4m'
}

/**
 * Apply ANSI color to text
 * @param text - The text to colorize
 * @param color - The color key from ANSICOLORS
 * @returns Colorized text
 */
function colorText(text: string, color: string) {
  return ANSICOLORS[color] + text + ANSICOLORS.END
}

const SYSTEM_INFO = {
  os: `${os.platform()}-${os.arch()} / ${os.version()}`,
  hw: `${os.cpus()[0]?.model || 'Unknown CPU'} / ${(os.totalmem() / 1024 / 1024 / 1024).toFixed(2)}GB`
}
const APP_VERSION = `${app?.getVersion?.() || 'unknown'}`
// Mirrors the shared-ai safe message length without importing AI logic:
// winston concatenates fileMessage and entry.message, so this counts twice.
const MAX_ERROR_MESSAGE_CHARS = 500
const MAX_ERROR_STACK_CHARS = 4000
const MAX_SAFE_ERROR_TAG_CHARS = 100
const MAX_NESTED_SANITIZE_DEPTH = 5
const AUTH_HEADER_KEY_RE = /^(?:proxy-)?authorization$/i

function maskAuthHeaderValue(headerName: string, value: string): string {
  return maskSecretTokens(`${headerName}: ${value}`).slice(headerName.length + 2)
}

function safeText(value: unknown): string {
  return maskSecretTokens(redactSecretText(String(value ?? '')))
}

function safeErrorText(value: unknown): string {
  const redacted = safeText(value)
  return redacted.length > MAX_ERROR_MESSAGE_CHARS ? `${redacted.slice(0, MAX_ERROR_MESSAGE_CHARS)}…` : redacted
}

function toSafeError(error: Error): Record<string, unknown> {
  const safe: Record<string, unknown> = {
    name: safeText(error.name ?? 'Error').slice(0, MAX_SAFE_ERROR_TAG_CHARS),
    message: safeErrorText(error.message)
  }
  if (typeof error.stack === 'string') safe.stack = safeText(error.stack).slice(0, MAX_ERROR_STACK_CHARS)
  const source = error as unknown as Record<string, unknown>
  if (source.reportingHandled === true) safe.reportingHandled = true
  if (typeof source.code === 'string' && source.code.length <= MAX_SAFE_ERROR_TAG_CHARS) {
    safe.code = safeText(source.code)
  }
  if (typeof source.statusCode === 'number') safe.statusCode = source.statusCode
  if (typeof source.status === 'number') safe.status = source.status
  if (typeof source.reason === 'string' && source.reason.length <= MAX_SAFE_ERROR_TAG_CHARS) {
    safe.reason = safeText(source.reason)
  }
  if (typeof source.isRetryable === 'boolean') safe.isRetryable = source.isRetryable
  return safe
}

function sanitizeLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value instanceof Error) return toSafeError(value)
  if (typeof value === 'string') return maskSecretTokens(value)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_NESTED_SANITIZE_DEPTH) return '[Truncated]'
  seen.add(value)
  if (Array.isArray(value)) {
    if (
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      AUTH_HEADER_KEY_RE.test(value[0])
    ) {
      return [value[0], maskAuthHeaderValue(value[0], value[1])]
    }
    return value.map((item) => sanitizeLogValue(item, depth + 1, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(value)) {
    out[key] =
      typeof nested === 'string' && AUTH_HEADER_KEY_RE.test(key)
        ? maskAuthHeaderValue(key, nested)
        : sanitizeLogValue(nested, depth + 1, seen)
  }
  return out
}

/**
 * CS_DIAGNOSTICS makes a packaged build behave like dev for logging: the verbose file
 * level, console output, and the CSLOGGER_MAIN_* overrides all turn on together.
 * Idempotent when already in dev (`isDev || x === isDev`). See docs/dev/references/diagnostics/README.md.
 */
const DEV_LOGGING = isDev || DIAGNOSTICS_ENABLED

const DEFAULT_LEVEL = DEV_LOGGING ? LEVEL.SILLY : LEVEL.INFO

/**
 * IMPORTANT: How to use LoggerService
 * please refer to
 *   English: `docs/technical/how-to-use-logger-en.md`
 *   Chinese: `docs/technical/how-to-use-logger-zh.md`
 */
export class LoggerService {
  private readonly reporting: { observer?: (observation: ErrorObservation) => void; active: boolean } = {
    active: false
  }

  setErrorReporter(observer: (observation: ErrorObservation) => void): () => void {
    this.reporting.observer = observer
    return () => {
      if (this.reporting.observer === observer) this.reporting.observer = undefined
    }
  }
  private logger: winston.Logger

  // env variables, only used in dev / diagnostics (CS_DIAGNOSTICS) mode
  private envLevel: LogLevel = LEVEL.NONE
  private envShowModules: string[] = []

  private logsDir: string = ''

  private module: string = ''
  private context: Record<string, any> = {}

  constructor() {
    if (!isMainThread) {
      throw new Error('[LoggerService] NOT support worker thread yet, can only be instantiated in main process.')
    }

    // Logs directory comes from the central early-constants module so that
    // LoggerService, BootConfigService, and pathRegistry all share a single
    // source of truth (see src/main/core/paths/constants.ts).
    this.logsDir = LOGS_DIR

    // env variables, only used in dev / diagnostics (CS_DIAGNOSTICS) mode
    // only affect console output, not affect file output
    if (DEV_LOGGING) {
      // load env level if exists
      if (
        process.env.CSLOGGER_MAIN_LEVEL &&
        Object.values(LEVEL).includes(process.env.CSLOGGER_MAIN_LEVEL as LogLevel)
      ) {
        this.envLevel = process.env.CSLOGGER_MAIN_LEVEL as LogLevel

        console.log(colorText(`[LoggerService] env CSLOGGER_MAIN_LEVEL loaded: ${this.envLevel}`, 'BLUE'))
      }

      // load env show module if exists
      if (process.env.CSLOGGER_MAIN_SHOW_MODULES) {
        const showModules = process.env.CSLOGGER_MAIN_SHOW_MODULES.split(',')
          .map((module) => module.trim())
          .filter((module) => module !== '')
        if (showModules.length > 0) {
          this.envShowModules = showModules

          console.log(
            colorText(`[LoggerService] env CSLOGGER_MAIN_SHOW_MODULES loaded: ${this.envShowModules.join(' ')}`, 'BLUE')
          )
        }
      }
    }

    // Configure Winston logger
    this.logger = winston.createLogger({
      // Development: all levels, Production: info and above
      level: DEFAULT_LEVEL,
      format: winston.format.combine(
        winston.format.timestamp({
          format: 'YYYY-MM-DD HH:mm:ss'
        }),
        winston.format.errors({ stack: true }),
        winston.format.json()
      ),
      exitOnError: false,
      transports: this.createFileTransports()
    })

    // Handle transport events
    this.logger.on('error', (error) => {
      console.error('LoggerService fatal error:', error)
    })

    //register ipc handler, for renderer process to log to main process
    this.registerIpcHandler()
  }

  private createFileTransports() {
    const options = {
      extension: '.log',
      datePattern: 'YYYY-MM-DD',
      maxSize: '10m',
      maxFiles: `${MAX_LOG_RETENTION_DAYS}d`
    }
    const transports: DailyRotateFile[] = []
    try {
      for (const family of ['app', 'app-error']) {
        const transport = new DailyRotateFile({
          filename: path.join(LOGS_DIR, `${family}.%DATE%`),
          ...(family === 'app-error' ? { level: 'warn' } : {}),
          ...options
        })
        transports.push(transport)
        // The pinned rotator emits file-open errors on its proxy, not on the transport.
        const { logStream } = transport as DailyRotateFile & { logStream: NodeJS.EventEmitter }
        logStream.on('error', (error: Error) => this.logger.emit('error', error))
      }
      return transports
    } catch (error) {
      for (const transport of transports) transport.close?.()
      throw error
    }
  }

  /** Preboot contexts already hold this Winston instance when BootConfig selects a profile. */
  public refreshLogsDir(): void {
    if (this.logsDir === LOGS_DIR) return
    // The rotator interpolates the entire path and cannot escape literal %DATE% components.
    if (LOGS_DIR.includes('%DATE%')) throw new Error('Cannot rotate logs in a directory containing %DATE%')
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const names = new Set([`app.${today}.log`, `app-error.${today}.log`])
    for (const entry of fs.readdirSync(LOGS_DIR, { withFileTypes: true })) {
      const logFile = parseLogFileName(entry.name)
      if (!logFile) continue
      if (!entry.isFile()) throw new Error('Expected a regular profile log file')
      if (logFile.date === today) names.add(entry.name)
    }
    // Opening the actual files catches read-only files inside an otherwise writable directory.
    for (const name of names) fs.closeSync(fs.openSync(path.join(LOGS_DIR, name), 'a'))
    const transports = this.createFileTransports()
    this.logger.clear()
    for (const transport of transports) this.logger.add(transport)
    this.logsDir = LOGS_DIR
  }

  /**
   * Create a new logger with module name and additional context
   * @param module - The module name for logging
   * @param context - Additional context data
   * @returns A new logger instance with the specified context
   */
  public withContext(module: string, context?: Record<string, any>): LoggerService {
    const newLogger = Object.create(this)

    // Copy all properties from the base logger
    newLogger.logger = this.logger
    newLogger.module = module
    newLogger.context = { ...this.context, ...context }

    return newLogger
  }

  /**
   * Finish logging and close all transports
   */
  public finish() {
    this.logger.end()
  }

  /**
   * Process and output log messages with source information
   * @param source - The log source with context
   * @param level - The log level
   * @param message - The log message
   * @param meta - Additional metadata to log
   */
  private processLog(source: LogSourceWithContext, level: LogLevel, message: string, meta: any[]): void {
    if (DEV_LOGGING) {
      // skip if env level is set and current level is less than env level
      if (this.envLevel !== LEVEL.NONE && LEVEL_MAP[level] < LEVEL_MAP[this.envLevel]) {
        return
      }
      // skip if env show modules is set and current module is not in the list
      if (this.module && this.envShowModules.length > 0 && !this.envShowModules.includes(this.module)) {
        return
      }

      const datetimeColored = colorText(
        new Date().toLocaleString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          fractionalSecondDigits: 3,
          hour12: false
        }),
        'CYAN'
      )

      let moduleString = ''
      if (source.process === 'main') {
        moduleString = this.module ? ` [${colorText(this.module, 'UNDERLINE')}] ` : ' '
      } else {
        moduleString = ` [${colorText(source.window || '', 'UNDERLINE')}::${colorText(source.module || '', 'UNDERLINE')}] `
      }

      switch (level) {
        case LEVEL.ERROR:
          console.error(
            `${datetimeColored} ${colorText(colorText('<ERROR>', 'RED'), 'BOLD')}${moduleString}${message}`,
            ...meta
          )
          break
        case LEVEL.WARN:
          console.warn(
            `${datetimeColored} ${colorText(colorText('<WARN>', 'YELLOW'), 'BOLD')}${moduleString}${message}`,
            ...meta
          )
          break
        case LEVEL.INFO:
          console.info(
            `${datetimeColored} ${colorText(colorText('<INFO>', 'GREEN'), 'BOLD')}${moduleString}${message}`,
            ...meta
          )
          break
        case LEVEL.DEBUG:
          console.debug(
            `${datetimeColored} ${colorText(colorText('<DEBUG>', 'BLUE'), 'BOLD')}${moduleString}${message}`,
            ...meta
          )
          break
        case LEVEL.VERBOSE:
          console.log(`${datetimeColored} ${colorText('<VERBOSE>', 'BOLD')}${moduleString}${message}`, ...meta)
          break
        case LEVEL.SILLY:
          console.log(`${datetimeColored} ${colorText('<SILLY>', 'BOLD')}${moduleString}${message}`, ...meta)
          break
      }
    }

    // Winston merges only the first splat object into the logged line (no
    // `format.splat()` configured), so collapse caller data + source into one meta.
    const entry: Record<string, unknown> = {}
    const rest: unknown[] = []
    let fileMessage = maskSecretTokens(message)

    const [first, ...others] = meta
    if (first instanceof Error) {
      // Bounded name/message/stack plus small diagnostic tags only: custom
      // enumerable props (e.g. AI SDK requestBodyValues) never reach disk (#20363).
      Object.assign(entry, toSafeError(first))
      entry.errorMessage = entry.message
      fileMessage = `${fileMessage} ${String(entry.message)}`
    } else if (first !== null && typeof first === 'object') {
      Object.assign(entry, sanitizeLogValue(first) as Record<string, unknown>)
      if (typeof entry.errorMessage === 'string') fileMessage = `${fileMessage} ${entry.errorMessage}`
    } else if (first !== undefined) {
      rest.push(sanitizeLogValue(first))
    }
    for (const item of others) {
      rest.push(sanitizeLogValue(item))
    }
    if (rest.length > 0) {
      entry.data = rest
    }

    // source fields assigned last so caller data can never clobber them
    // renderer process has its own module and context, do not use this.module and this.context
    entry.process = source.process
    if (source.process === 'main') {
      entry.module = this.module
      if (Object.keys(this.context).length > 0) {
        entry.context = sanitizeLogValue(this.context)
      }
    } else {
      if (source.window !== undefined) {
        entry.window = source.window
      }
      if (source.module !== undefined) {
        entry.module = source.module
      }
      if (source.context !== undefined) {
        entry.context = sanitizeLogValue(source.context)
      }
    }

    // add extra system information for error and warn levels
    if (level === LEVEL.ERROR || level === LEVEL.WARN) {
      entry.sys = SYSTEM_INFO
      entry.appver = APP_VERSION
    }

    this.logger.log(level, fileMessage, entry)
    if (
      source.process === 'main' &&
      (level === LEVEL.ERROR ||
        entry.failure ||
        rest.some((item) => item !== null && typeof item === 'object' && 'failure' in item))
    ) {
      if (!this.reporting.active) {
        this.reporting.active = true
        try {
          this.reporting.observer?.({ error: first instanceof Error ? first : undefined, entry: { ...entry, level } })
        } catch {
          // Error observation must never interrupt local logging or the caller.
        } finally {
          this.reporting.active = false
        }
      }
    }
  }

  /**
   * Log error message
   */
  public error(message: string, ...data: LogContextData): void {
    this.processMainLog(LEVEL.ERROR, message, data)
  }

  /**
   * Log warning message
   */
  public warn(message: string, ...data: LogContextData): void {
    this.processMainLog(LEVEL.WARN, message, data)
  }

  /**
   * Log info message
   */
  public info(message: string, ...data: LogContextData): void {
    this.processMainLog(LEVEL.INFO, message, data)
  }

  /**
   * Log verbose message
   */
  public verbose(message: string, ...data: LogContextData): void {
    this.processMainLog(LEVEL.VERBOSE, message, data)
  }

  /**
   * Log debug message
   */
  public debug(message: string, ...data: LogContextData): void {
    this.processMainLog(LEVEL.DEBUG, message, data)
  }

  /**
   * Log silly level message
   */
  public silly(message: string, ...data: LogContextData): void {
    this.processMainLog(LEVEL.SILLY, message, data)
  }

  /**
   * Process log messages from main process
   * @param level - The log level
   * @param message - The log message
   * @param data - Additional data to log
   */
  private processMainLog(level: LogLevel, message: string, data: any[]): void {
    this.processLog({ process: 'main' }, level, message, data)
  }

  /**
   * Process log messages from renderer process (bound to preserve context)
   * @param source - The log source with context
   * @param level - The log level
   * @param message - The log message
   * @param data - Additional data to log
   */
  private processRendererLog = (source: LogSourceWithContext, level: LogLevel, message: string, data: any[]): void => {
    this.processLog(source, level, message, data)
  }

  /**
   * Set the minimum log level
   * @param level - The log level to set
   */
  public setLevel(level: LogLevel): void {
    this.logger.level = level
  }

  /**
   * Get the current log level
   * @returns The current log level
   */
  public getLevel(): LogLevel {
    return this.logger.level as LogLevel
  }

  /**
   * Check whether a log level will actually be emitted by either Winston or dev console.
   */
  public isLevelEnabled(level: LogLevel): boolean {
    if (this.logger.isLevelEnabled(level)) {
      return true
    }
    if (!DEV_LOGGING) {
      return false
    }
    if (this.envLevel !== LEVEL.NONE && LEVEL_MAP[level] < LEVEL_MAP[this.envLevel]) {
      return false
    }
    if (this.module && this.envShowModules.length > 0 && !this.envShowModules.includes(this.module)) {
      return false
    }
    return true
  }

  /**
   * Reset log level to environment default
   */
  public resetLevel(): void {
    this.setLevel(DEFAULT_LEVEL)
  }

  /**
   * Get the underlying Winston logger instance
   * @returns The Winston logger instance
   */
  public getBaseLogger(): winston.Logger {
    return this.logger
  }

  /**
   * Get the logs directory path
   * @returns The logs directory path
   */
  public getLogsDir(): string {
    return this.logsDir
  }

  /**
   * Register IPC handler for renderer process logging.
   *
   * Deliberately NOT routed through `handleGuarded` (unlike other legacy IPC):
   * this runs at module-eval time via the constructor, and importing the
   * `validateSender` chain would pull `@application` into core/logger's init
   * order. The channel only forwards log lines — no privileged action.
   */
  private registerIpcHandler(): void {
    ipcMain.handle(
      IpcChannel.App_LogToMain,
      (_, source: LogSourceWithContext, level: LogLevel, message: string, data: any[]) => {
        this.processRendererLog(source, level, message, data)
      }
    )
  }
}

export const loggerService = new LoggerService()
