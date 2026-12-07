import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'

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
  parentPID?: number
  /** Startup failure text shown on Doctor's first screen. */
  reason?: string
}

function binaryName(): string {
  return process.platform === 'win32' ? 'cherry-studio-doctor.exe' : 'cherry-studio-doctor'
}

/** A staged-but-not-executable payload (e.g. a broken download) is not available. */
function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the self-contained Go Doctor binary: staged under `resources/doctor`
 * in packaged builds, downloaded into `packages/doctor/bin` during development.
 */
export function resolveDoctorPlan(options: DoctorPlanOptions): DoctorCommandPlan | null {
  const root = options.isPackaged
    ? join(options.resourcesPath ?? '', 'doctor')
    : join(options.appPath, 'packages', 'doctor', 'bin')
  const candidates = options.isPackaged
    ? [join(root, binaryName())]
    : [join(root, `${process.platform}-${process.arch}`, binaryName()), join(root, binaryName())]
  const command = candidates.find(isExecutableFile)
  if (!command) return null

  const locale = options.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const args = [
    '--user-data',
    options.userDataPath,
    '--executable',
    options.executablePath,
    '--locale',
    locale,
    '--parent-pid',
    String(options.parentPID ?? process.pid),
    '--skip-boot-check',
    '--open'
  ]
  if (options.reason) args.push('--reason', options.reason)
  return { command, args }
}

export function resolveCurrentDoctorPlan(reason?: string): DoctorCommandPlan | null {
  return resolveDoctorPlan({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath('userData'),
    executablePath: process.execPath,
    locale: app.getLocale(),
    reason
  })
}

export function isDoctorAvailable(): boolean {
  return resolveCurrentDoctorPlan() !== null
}

/**
 * Launch Doctor detached so it survives the crashing app; it opens its repair UI
 * in the default browser and waits for the app process to exit before touching
 * the database. Resolves true once the child process has spawned.
 */
export function launchDoctor(reason?: string): Promise<boolean> {
  const plan = resolveCurrentDoctorPlan(reason)
  if (!plan) {
    logger.warn('Doctor binary is not available in this build')
    return Promise.resolve(false)
  }
  try {
    const child = spawn(plan.command, plan.args, { detached: true, stdio: 'ignore', windowsHide: true })
    const spawned = new Promise<boolean>((resolve) => {
      child.once('spawn', () => resolve(true))
      child.once('error', (error) => {
        logger.error(`Failed to launch Doctor via ${plan.command}`, error)
        resolve(false)
      })
    })
    child.unref()
    return spawned
  } catch (error) {
    logger.error('Failed to launch Doctor', error instanceof Error ? error : new Error(String(error)))
    return Promise.resolve(false)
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
export async function showStartupFailureDialog(reason?: string): Promise<void> {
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
      await launchDoctor(reason)
    }
  } catch (error) {
    logger.error('Failed to show the startup failure dialog', error instanceof Error ? error : new Error(String(error)))
  }
}

/**
 * A renderer that crashes twice within a minute is about to be force-exited.
 * Offer Doctor instead of quitting silently when it is available.
 */
export async function showRendererCrashDialog(reason: string): Promise<void> {
  if (!isDoctorAvailable()) return
  try {
    const text = startupFailureStrings()
    const language = resolveSystemLanguage(app.getLocale())
    const result = await dialog.showMessageBox({
      type: 'error',
      title: t('dialog.renderer_crash.title', undefined, language),
      message: t('dialog.renderer_crash.message', undefined, language),
      detail: t('dialog.renderer_crash.detail', { reason }, language),
      buttons: [text.exit, text.runDoctor],
      defaultId: 1,
      cancelId: 0
    })

    if (result.response === 1) {
      logger.info('User chose to run Doctor after repeated renderer crashes')
      await launchDoctor(`Renderer crash: ${reason}`)
    }
  } catch (error) {
    logger.error('Failed to show the renderer crash dialog', error instanceof Error ? error : new Error(String(error)))
  }
}
