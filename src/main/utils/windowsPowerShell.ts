import fs from 'node:fs'
import path from 'node:path'

import { dedupePathSegments, isWindowsAppsPathSegment } from './binaryEnv'

const POWERSHELL_INSTALL_VERSIONS = ['7', '7-preview', '6'] as const

export interface FindSystemPowerShell7Options {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  existsSync?: (candidate: string) => boolean
  isFile?: (candidate: string) => boolean
}

function readEnvCaseInsensitive(env: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase()
  const key = Object.keys(env).find((entry) => entry.toLowerCase() === target)
  const value = key ? env[key]?.trim() : undefined
  return value ? value : undefined
}

function collectPathSegments(env: Record<string, string | undefined>): string[] {
  return Object.keys(env)
    .filter((key) => key.toLowerCase() === 'path')
    .flatMap((key) => (env[key] ?? '').split(';'))
    .map((segment) => segment.trim().replace(/^"(.*)"$/u, '$1'))
    .filter(Boolean)
}

function defaultIsFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * Locate a real PowerShell 7+ (`pwsh.exe`) installation on Windows while
 * ignoring Microsoft Store `WindowsApps` stub aliases.
 */
export function findSystemPowerShell7(options: FindSystemPowerShell7Options = {}): string | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return null

  const env = options.env ?? process.env
  const existsSync = options.existsSync ?? fs.existsSync
  const isFile = options.isFile ?? defaultIsFile

  const pathDirs = collectPathSegments(env).filter((dir) => !isWindowsAppsPathSegment(dir))
  const standardDirs = ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)'].flatMap((rootVar) => {
    const root = readEnvCaseInsensitive(env, rootVar)
    if (!root) return []
    return POWERSHELL_INSTALL_VERSIONS.map((version) => path.win32.join(root, 'PowerShell', version))
  })

  for (const dir of dedupePathSegments([...pathDirs, ...standardDirs])) {
    if (isWindowsAppsPathSegment(dir)) continue
    const candidate = path.win32.join(dir, 'pwsh.exe')
    if (existsSync(candidate) && isFile(candidate)) {
      return candidate
    }
  }

  return null
}

/**
 * Resolve the PowerShell executable to launch for a child environment on Windows.
 * Prefers non-Store `pwsh.exe` in effective child `PATH` order, then falls back to `powershell.exe`.
 */
export function resolveWindowsPowerShellExecutable(options: FindSystemPowerShell7Options = {}): string | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return null

  const pwsh7 = findSystemPowerShell7(options)
  if (pwsh7) return pwsh7

  const env = options.env ?? process.env
  const existsSync = options.existsSync ?? fs.existsSync
  const isFile = options.isFile ?? defaultIsFile

  for (const dir of dedupePathSegments(collectPathSegments(env))) {
    if (isWindowsAppsPathSegment(dir)) continue
    const candidate = path.win32.join(dir, 'powershell.exe')
    if (existsSync(candidate) && isFile(candidate)) {
      return candidate
    }
  }

  const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot') ?? readEnvCaseInsensitive(env, 'windir')
  if (systemRoot) {
    const windowsPowerShell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (existsSync(windowsPowerShell) && isFile(windowsPowerShell)) {
      return windowsPowerShell
    }
  }

  return null
}

/** Directories for Cherry-managed PowerShell runtimes, inserted in the `beforeWindowsApps` PATH tier. */
export function getManagedPowerShellDirs(): string[] {
  return []
}
