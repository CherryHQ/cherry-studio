import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { isWin } from '@main/core/platform'

const APP_MODEL_REPOSITORY_KEY =
  'Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository'

const MSIX_PACKAGE_FULL_NAME_RE =
  /^([A-Za-z0-9.-]+)_(\d+\.\d+\.\d+\.\d+)_(x64|arm64|x86|neutral|arm)_([A-Za-z0-9.-]*)_([0-9a-hjkmnp-tv-z]{13})$/i

const WINDOWS_APPS_SEGMENT_RE = /[\\/]windowsapps[\\/]/gi

interface ParsedMsixPackage {
  fullName: string
  packageName: string
  version: [number, number, number, number]
  arch: string
  resourceId: string
  publisherId: string
}

interface ParsedWindowsAppsPath {
  windowsAppsDir: string
  pkg: ParsedMsixPackage
  relativeSegments: string[]
  defaultSep: '\\' | '/'
}

export interface WindowsAppsRegistryReader {
  enumerateKeys(subkey: string): readonly string[]
  enumerateStringValues(subkey: string): ReadonlyArray<{ name: string; data: string }>
}

export interface AppxPackageRecord {
  PackageFullName?: string
  InstallLocation?: string
}

export interface WindowsAppsResolveOptions {
  isWindows?: boolean
  readdir?: (dirPath: string) => Promise<string[]>
  stat?: (filePath: string) => Promise<{ isFile(): boolean }>
  access?: (filePath: string, mode?: number) => Promise<void>
  readRegistry?: () => Promise<WindowsAppsRegistryReader | null>
  queryAppxPackages?: (packageName: string) => Promise<readonly AppxPackageRecord[]>
}

function parseMsixPackageFullName(dirName: string): ParsedMsixPackage | undefined {
  const match = MSIX_PACKAGE_FULL_NAME_RE.exec(dirName)
  if (!match) return undefined
  const [, packageName, rawVersion, arch, resourceId, publisherId] = match
  const parts = rawVersion.split('.').map((segment) => Number.parseInt(segment, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return undefined
  return {
    fullName: dirName,
    packageName,
    version: [parts[0], parts[1], parts[2], parts[3]],
    arch,
    resourceId,
    publisherId
  }
}

function isSamePackageIdentity(a: ParsedMsixPackage, b: ParsedMsixPackage): boolean {
  return (
    a.packageName.toLowerCase() === b.packageName.toLowerCase() &&
    a.publisherId.toLowerCase() === b.publisherId.toLowerCase() &&
    a.arch.toLowerCase() === b.arch.toLowerCase() &&
    a.resourceId.toLowerCase() === b.resourceId.toLowerCase()
  )
}

function compareVersionsDesc(a: ParsedMsixPackage, b: ParsedMsixPackage): number {
  for (let i = 0; i < 4; i++) {
    if (a.version[i] !== b.version[i]) return b.version[i] - a.version[i]
  }
  return 0
}

function parseWindowsAppsExecutablePath(executablePath: string): ParsedWindowsAppsPath | undefined {
  if (!path.win32.isAbsolute(executablePath) && !path.posix.isAbsolute(executablePath)) return undefined
  const defaultSep: '\\' | '/' = executablePath.includes('\\') || /^[A-Za-z]:/.test(executablePath) ? '\\' : '/'

  WINDOWS_APPS_SEGMENT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = WINDOWS_APPS_SEGMENT_RE.exec(executablePath)) !== null) {
    const windowsAppsEnd = match.index + match[0].length - 1
    const windowsAppsDir = executablePath.slice(0, windowsAppsEnd)
    const remainder = executablePath.slice(windowsAppsEnd + 1)
    const slashIndex = remainder.search(/[\\/]/)
    if (slashIndex <= 0) continue

    const packageDirName = remainder.slice(0, slashIndex)
    const pkg = parseMsixPackageFullName(packageDirName)
    if (!pkg) continue

    const relativeRaw = remainder.slice(slashIndex + 1)
    const relativeSegments = relativeRaw.split(/[\\/]/)
    if (relativeSegments.some((segment) => !segment || segment === '.' || segment === '..')) continue

    return { windowsAppsDir, pkg, relativeSegments, defaultSep }
  }
  return undefined
}

function joinCandidatePath(root: string, segments: readonly string[], defaultSep: '\\' | '/'): string {
  const sep = root.includes('\\') || /^[A-Za-z]:/.test(root) ? '\\' : defaultSep
  const cleanRoot = root.replace(/[\\/]+$/, '')
  return [cleanRoot, ...segments].join(sep)
}

async function defaultReadRegistry(): Promise<WindowsAppsRegistryReader | null> {
  try {
    const { HKEY, RegistryValueType, enumerateKeysSafe, enumerateValuesSafe } = await import('registry-js')
    return {
      enumerateKeys: (subkey) => enumerateKeysSafe(HKEY.HKEY_CURRENT_USER, subkey),
      enumerateStringValues: (subkey) =>
        enumerateValuesSafe(HKEY.HKEY_CURRENT_USER, subkey).flatMap((entry) =>
          (entry.type === RegistryValueType.REG_SZ || entry.type === RegistryValueType.REG_EXPAND_SZ) &&
          typeof entry.data === 'string'
            ? [{ name: entry.name, data: entry.data.replace(/\0/g, '') }]
            : []
        )
    }
  } catch {
    return null
  }
}

async function defaultQueryAppxPackages(packageName: string): Promise<readonly AppxPackageRecord[]> {
  if (!/^[A-Za-z0-9.-]+$/.test(packageName)) return []
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-AppxPackage -Name '${packageName}' | Select-Object PackageFullName, InstallLocation | ConvertTo-Json -Compress`
      ],
      { timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error || !stdout?.trim()) {
          resolve([])
          return
        }
        try {
          const parsed: unknown = JSON.parse(stdout.trim())
          const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
          resolve(items as AppxPackageRecord[])
        } catch {
          resolve([])
        }
      }
    )
  })
}

/**
 * Resolve the active Microsoft Store (`WindowsApps`) versioned executable for the exact same
 * MSIX package identity (`PackageName`, `PublisherId`, `Arch`, `ResourceId`) and relative subpath
 * when an older versioned directory has been removed by an auto-update.
 */
export async function resolveUpdatedWindowsAppsExecutable(
  executablePath: string,
  options?: WindowsAppsResolveOptions
): Promise<string | undefined> {
  if (!(options?.isWindows ?? isWin)) return undefined
  const parsed = parseWindowsAppsExecutablePath(executablePath)
  if (!parsed) return undefined

  const readdir = options?.readdir ?? ((dirPath: string) => fs.readdir(dirPath))
  const stat = options?.stat ?? ((filePath: string) => fs.stat(filePath))
  const access = options?.access ?? ((filePath: string, mode?: number) => fs.access(filePath, mode))

  const validatePackageRoot = async (packageRoot: string): Promise<string | undefined> => {
    const cleanRoot = packageRoot.replace(/\0/g, '').trim()
    if (!cleanRoot) return undefined
    const candidate = joinCandidatePath(cleanRoot, parsed.relativeSegments, parsed.defaultSep)
    try {
      const stats = await stat(candidate)
      if (!stats.isFile()) return undefined
      await access(candidate, constants.F_OK)
      return candidate
    } catch {
      return undefined
    }
  }

  // 1. Fast path: direct directory enumeration when WindowsApps ACL permits reading.
  try {
    const entries = await readdir(parsed.windowsAppsDir)
    const candidates = entries
      .map(parseMsixPackageFullName)
      .filter((entry): entry is ParsedMsixPackage => Boolean(entry && isSamePackageIdentity(entry, parsed.pkg)))
      .sort(compareVersionsDesc)
    for (const candidate of candidates) {
      const packageRoot = joinCandidatePath(parsed.windowsAppsDir, [candidate.fullName], parsed.defaultSep)
      const resolved = await validatePackageRoot(packageRoot)
      if (resolved) return resolved
    }
  } catch {
    // Windows 11 normally restricts listing WindowsApps to TrustedInstaller; fall back to AppModel registry.
  }

  // 2. Standard non-admin path: HKCU AppModel Repository package index.
  const readRegistry = options?.readRegistry ?? defaultReadRegistry
  const registry = await readRegistry()
  if (registry) {
    const familyName = `${parsed.pkg.packageName}_${parsed.pkg.publisherId}`
    const familyKeys = registry.enumerateKeys(`${APP_MODEL_REPOSITORY_KEY}\\Families\\${familyName}`)
    const rawPackageNames =
      familyKeys.length > 0 ? familyKeys : registry.enumerateKeys(`${APP_MODEL_REPOSITORY_KEY}\\Packages`)
    const candidates = rawPackageNames
      .map(parseMsixPackageFullName)
      .filter((entry): entry is ParsedMsixPackage => Boolean(entry && isSamePackageIdentity(entry, parsed.pkg)))
      .sort(compareVersionsDesc)

    for (const candidate of candidates) {
      const values = registry.enumerateStringValues(`${APP_MODEL_REPOSITORY_KEY}\\Packages\\${candidate.fullName}`)
      const rootFolder = values
        .find((entry) => entry.name.toLowerCase() === 'packagerootfolder')
        ?.data.replace(/\0/g, '')
        .trim()
      const defaultRoot = joinCandidatePath(parsed.windowsAppsDir, [candidate.fullName], parsed.defaultSep)
      const roots = rootFolder && rootFolder !== defaultRoot ? [rootFolder, defaultRoot] : [rootFolder || defaultRoot]
      for (const root of roots) {
        const resolved = await validatePackageRoot(root)
        if (resolved) return resolved
      }
    }
  }

  // 3. Fallback path: PowerShell Get-AppxPackage query with strict identity verification.
  const queryAppxPackages = options?.queryAppxPackages ?? defaultQueryAppxPackages
  const packages = await queryAppxPackages(parsed.pkg.packageName)
  const appxCandidates = packages
    .flatMap((record) => {
      if (!record.PackageFullName) return []
      const pkg = parseMsixPackageFullName(record.PackageFullName)
      return pkg && isSamePackageIdentity(pkg, parsed.pkg) ? [{ pkg, installLocation: record.InstallLocation }] : []
    })
    .sort((a, b) => compareVersionsDesc(a.pkg, b.pkg))

  for (const { pkg, installLocation } of appxCandidates) {
    const defaultRoot = joinCandidatePath(parsed.windowsAppsDir, [pkg.fullName], parsed.defaultSep)
    const cleanLocation = installLocation?.replace(/\0/g, '').trim()
    const roots =
      cleanLocation && cleanLocation !== defaultRoot ? [cleanLocation, defaultRoot] : [cleanLocation || defaultRoot]
    for (const root of roots) {
      const resolved = await validatePackageRoot(root)
      if (resolved) return resolved
    }
  }

  return undefined
}
