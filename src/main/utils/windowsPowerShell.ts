import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { application } from '@application'

import { dedupePathSegments, isWindowsAppsPathSegment } from './binaryEnv'

const POWERSHELL_INSTALL_VERSIONS = ['7', '7-preview', '6'] as const

export interface PowerShellRuntimePackage {
  version: string
  arch: 'x64' | 'arm64'
  assetName: string
  url: string
  chinaMirrorUrl?: string
  size: number
  sha256: string
}

export const POWERSHELL_RUNTIME_MANIFEST = {
  'win32-x64': {
    version: '7.5.13',
    arch: 'x64',
    assetName: 'PowerShell-7.5.13-win-x64.zip',
    url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.5.13/PowerShell-7.5.13-win-x64.zip',
    size: 118431142,
    sha256: '120b8f0b04f3b3f6e8c351ddbe568bf596cdca15eeb2ecb7e724060051a36d65'
  },
  'win32-arm64': {
    version: '7.5.13',
    arch: 'arm64',
    assetName: 'PowerShell-7.5.13-win-arm64.zip',
    url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.5.13/PowerShell-7.5.13-win-arm64.zip',
    size: 112069097,
    sha256: 'fc850ea69b8d476a4c1bab1a2321a0b656260efa425681a62c290d1f7054c9e8'
  },
  'win32-x64-legacy': {
    version: '7.2.24',
    arch: 'x64',
    assetName: 'PowerShell-7.2.24-win-x64.zip',
    url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.2.24/PowerShell-7.2.24-win-x64.zip',
    size: 107886044,
    sha256: 'a1ccb6d8ad52f917470a136c3752af4465f261bcbe570cf44f52aa69ae6e867e'
  }
} as const satisfies Record<string, PowerShellRuntimePackage>

export interface FindSystemPowerShell7Options {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  existsSync?: (candidate: string) => boolean
  isFile?: (candidate: string) => boolean
}

interface InstalledPowerShellReceipt {
  version: string
  sha256: string
  executableSize: number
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

/** Return true when an `os.release()` version string belongs to Windows 7/8/8.1 (NT major < 10). */
export function isWindowsLegacyRelease(osRelease: string): boolean {
  const match = /^(\d+)\./.exec(osRelease.trim())
  if (!match) return false
  return Number(match[1]) < 10
}

/** Select the pinned PowerShell 7 portable archive for the host OS/architecture, or null if unsupported. */
export function resolvePowerShellRuntimePackage(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  osRelease: string = os.release()
): PowerShellRuntimePackage | null {
  if (platform !== 'win32') return null
  if (isWindowsLegacyRelease(osRelease)) {
    return arch === 'x64' ? POWERSHELL_RUNTIME_MANIFEST['win32-x64-legacy'] : null
  }
  if (arch === 'x64') return POWERSHELL_RUNTIME_MANIFEST['win32-x64']
  if (arch === 'arm64') return POWERSHELL_RUNTIME_MANIFEST['win32-arm64']
  return null
}

/** Build ordered candidate download URLs: user `githubMirror` -> optional China mirror -> official GitHub URL. */
export function resolvePowerShellDownloadUrls(
  pkg: PowerShellRuntimePackage,
  options: { githubMirror?: string | null; isInChina?: boolean } = {}
): string[] {
  const urls: string[] = []
  const mirrorRaw = options.githubMirror?.trim()
  if (mirrorRaw) {
    try {
      const parsed = new URL(mirrorRaw)
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) {
        urls.push(`${mirrorRaw.replace(/\/+$/u, '')}/${pkg.url}`)
      }
    } catch {
      // Ignore malformed user mirror overrides and fall through to built-in sources.
    }
  }
  if (options.isInChina && pkg.chinaMirrorUrl) {
    urls.push(pkg.chinaMirrorUrl)
  }
  urls.push(pkg.url)
  return [...new Set(urls)]
}

/** Resolve the version-scoped install directory for a PowerShell package (`<root>/<version>/<arch>`). */
export function getManagedPowerShellInstallDir(root: string, pkg: PowerShellRuntimePackage): string {
  return path.join(root, pkg.version, pkg.arch)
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

/** Return the verified Cherry-managed PowerShell install directory if present on disk, else null. */
export function getManagedPowerShellDir(
  options: { pkg?: PowerShellRuntimePackage | null; root?: string } = {}
): string | null {
  const pkg = options.pkg !== undefined ? options.pkg : resolvePowerShellRuntimePackage()
  if (!pkg) return null

  const root = options.root ?? application.getPath('feature.binary.powershell')
  const installDir = getManagedPowerShellInstallDir(root, pkg)
  const receiptPath = path.join(installDir, 'installed.json')
  const executable = path.join(installDir, 'pwsh.exe')

  try {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Partial<InstalledPowerShellReceipt>
    const stat = fs.statSync(executable)
    if (
      receipt.version === pkg.version &&
      receipt.sha256 === pkg.sha256 &&
      stat.isFile() &&
      stat.size > 0 &&
      receipt.executableSize === stat.size
    ) {
      return installDir
    }
  } catch {
    return null
  }
  return null
}

/** Directories for Cherry-managed PowerShell runtimes, inserted in the `beforeWindowsApps` PATH tier. */
export function getManagedPowerShellDirs(): string[] {
  const dir = getManagedPowerShellDir()
  return dir ? [dir] : []
}

const WINDOWS_POWERSHELL_EXECUTABLE_PATTERN = /^powershell(?:\.exe)?$/i

/** Return true when `command` targets Windows PowerShell 5.1 (`powershell` / `powershell.exe`), excluding `pwsh`. */
export function isWindowsPowerShellExecutable(command: string): boolean {
  return WINDOWS_POWERSHELL_EXECUTABLE_PATTERN.test(path.win32.basename(command.trim()))
}

/**
 * Strip inherited `PSModulePath` variants before launching Windows PowerShell 5.1 so an
 * inherited PowerShell 7 module path cannot shadow `Microsoft.PowerShell.Utility` / `Get-FileHash`.
 */
export function sanitizeWindowsPowerShellEnv<T extends NodeJS.ProcessEnv>(command: string, env: T): T {
  if (!isWindowsPowerShellExecutable(command)) return env

  const psModulePathKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'psmodulepath')
  if (psModulePathKeys.length === 0) return env

  const sanitized: NodeJS.ProcessEnv = { ...env }
  for (const key of psModulePathKeys) {
    delete sanitized[key]
  }
  return sanitized as T
}
