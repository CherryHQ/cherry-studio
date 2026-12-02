import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { app, dialog } from 'electron'

import { loggerService } from '@logger'
import { resolveSystemLanguage, t } from '@main/i18n'
import type { LanguageVarious } from '@shared/data/preference/preferenceTypes'

const logger = loggerService.withContext('DoctorLauncher')

export interface DoctorCommandPlan {
  command: string
  args: string[]
}

export interface DoctorPlanOptions {
  isPackaged: boolean
  /** Repository root in development, app.asar path in production. */
  appPath: string
  /** Electron's process.resourcesPath — holds the staged payload in packaged builds. */
  resourcesPath: string | undefined
  userDataPath: string
  executablePath: string
  locale: string
}

function bunName(): string {
  return process.platform === 'win32' ? 'bun.exe' : 'bun'
}

function bundledDevBun(appPath: string): string | null {
  const target = `${process.platform}-${process.arch}`
  const candidate = join(appPath, 'resources', 'binaries', target, bunName())
  return existsSync(candidate) ? candidate : null
}

/**
 * Resolve the bundled Doctor payload. Packaged builds ship `bun` + `doctor.mjs`
 * under `resources/doctor`; development falls back to `packages/doctor/dist`
 * and a repo-provided or PATH-provided Bun.
 */
export function resolveDoctorPlan(options: DoctorPlanOptions): DoctorCommandPlan | null {
  const root = options.isPackaged
    ? join(options.resourcesPath ?? '', 'doctor')
    : join(options.appPath, 'packages', 'doctor', 'dist')
  const script = join(root, 'doctor.mjs')
  if (!existsSync(script)) return null

  const command = options.isPackaged ? join(root, bunName()) : (bundledDevBun(options.appPath) ?? 'bun')
  if (command !== 'bun' && !existsSync(command)) return null

  const locale = options.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  return {
    command,
    args: [script, '--user-data', options.userDataPath, '--executable', options.executablePath, '--locale', locale]
  }
}

export function resolveCurrentDoctorPlan(): DoctorCommandPlan | null {
  return resolveDoctorPlan({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath('userData'),
    executablePath: process.execPath,
    locale: app.getLocale()
  })
}

export function isDoctorAvailable(): boolean {
  return resolveCurrentDoctorPlan() !== null
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function spawnDetached(command: string, args: string[], cwd?: string): void {
  const child = spawn(command, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false })
  child.on('error', (error) => logger.error(`Failed to launch Doctor via ${command}`, error))
  child.unref()
}

function openInMacTerminal(plan: DoctorCommandPlan): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'cherry-doctor-'))
  const script = join(dir, 'run-doctor.command')
  const command = [plan.command, ...plan.args].map(shellQuote).join(' ')
  writeFileSync(script, `#!/bin/sh\n${command}\nstatus=$?\nrm -f "$0"\nexit $status\n`, { mode: 0o700 })
  spawnDetached('open', ['-a', 'Terminal', script])
  return true
}

function findOnPath(binary: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, binary)
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Not in this PATH entry.
    }
  }
  return null
}

function openInLinuxTerminal(plan: DoctorCommandPlan): boolean {
  const terminals: Array<[string, string[]]> = [
    ['x-terminal-emulator', ['-e']],
    ['gnome-terminal', ['--']],
    ['konsole', ['-e']],
    ['xfce4-terminal', ['-x']],
    ['alacritty', ['-e']],
    ['xterm', ['-e']]
  ]
  for (const [terminal, prefix] of terminals) {
    if (!findOnPath(terminal)) continue
    spawnDetached(terminal, [...prefix, plan.command, ...plan.args])
    return true
  }
  logger.warn('No terminal emulator found to run Doctor')
  return false
}

function openInWindowsTerminal(plan: DoctorCommandPlan): boolean {
  spawnDetached('cmd.exe', ['/c', 'start', '', plan.command, ...plan.args], app.getPath('userData'))
  return true
}

/**
 * Open Doctor in a fresh terminal. Doctor needs an interactive TTY, so handing
 * the process to a terminal emulator is required on GUI launches.
 */
export function launchDoctor(): boolean {
  const plan = resolveCurrentDoctorPlan()
  if (!plan) {
    logger.warn('Doctor payload is not available in this build')
    return false
  }
  try {
    if (process.platform === 'darwin') return openInMacTerminal(plan)
    if (process.platform === 'win32') return openInWindowsTerminal(plan)
    return openInLinuxTerminal(plan)
  } catch (error) {
    logger.error('Failed to launch Doctor', error instanceof Error ? error : new Error(String(error)))
    return false
  }
}

export function startupFailureStrings(language: LanguageVarious = resolveSystemLanguage(app.getLocale())) {
  return {
    title: t('dialog.startup_failure.title', undefined, language),
    message: (service: string) => t('dialog.startup_failure.message', { service }, language),
    unexpectedMessage: t('dialog.startup_failure.unexpected_message', undefined, language),
    detail: t('dialog.startup_failure.detail', undefined, language),
    exit: t('dialog.startup_failure.exit', undefined, language),
    restart: t('dialog.startup_failure.restart', undefined, language),
    runDoctor: t('dialog.startup_failure.run_doctor', undefined, language)
  }
}

/**
 * Startup safety net for failures that escape bootstrap's own handling: show a
 * dialog that can hand the user off to Doctor, then let the caller exit.
 */
export async function showStartupFailureDialog(): Promise<void> {
  try {
    await app.whenReady()
    const text = startupFailureStrings()
    const doctorAvailable = isDoctorAvailable()
    const buttons = doctorAvailable ? [text.exit, text.runDoctor] : [text.exit]
    const result = await dialog.showMessageBox({
      type: 'error',
      title: text.title,
      message: text.unexpectedMessage,
      detail: text.detail,
      buttons,
      defaultId: doctorAvailable ? 1 : 0,
      cancelId: 0
    })

    if (doctorAvailable && result.response === 1) {
      logger.info('User chose to run Doctor after a fatal startup error')
      launchDoctor()
    }
  } catch (error) {
    logger.error('Failed to show the startup failure dialog', error instanceof Error ? error : new Error(String(error)))
  }
}
