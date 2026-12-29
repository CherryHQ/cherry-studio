import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import { posix as posixPath, win32 as win32Path } from 'node:path'

import { CancellationError, HttpError, type ProgressInfo, type UpdateInfo } from 'builder-util-runtime'
import { net } from 'electron'

import { loggerService } from '@logger'
import { resolveWindowsLauncherContext, type WindowsLauncherContext } from '@main/core/preboot/windowsLauncher'

const logger = loggerService.withContext('WindowsRustUpdater')

export const WINDOWS_RUST_UPDATER_FEED_BASE = 'https://releases.cherry-ai.com'
export const ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY = 'CHERRY_WIN_UPDATER_PUBLIC_KEY'
export const ENV_WINDOWS_RUST_UPDATER_FEED_BASE = 'CHERRY_WIN_UPDATER_FEED_BASE'

const MANIFEST_FETCH_TIMEOUT_MS = 10_000
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024
const SUPPORTED_MANIFEST_SCHEMA = 1

export interface WindowsRustManifest {
  schemaVersion: number
  version: string
  arch: string
  channel: string
  bundle: {
    filename: string
    sha256: string
    size: number
  }
  files: Array<{
    path: string
    size: number
    sha256: string
    range: { offset: number; length: number }
  }>
  signature?: {
    alg: string
    keyId: string
    sig: string
  }
  releaseDate?: string
  releaseName?: string
  releaseNotes?: string
}

export interface RustUpdaterProgressEvent {
  phase: string
  fraction?: number | null
  message: string
  detail?: string
  transferredBytes?: number
  totalBytes?: number
}

export interface WindowsRustUpdaterConfig {
  context: WindowsLauncherContext
  publicKeyB64: string
  feedBase: string
}

export interface StagedWindowsRustUpdate {
  version: string
  manifestFile: string
  bundleUrl: string
  publicKeyB64: string
  updateInfo: UpdateInfo
}

export interface ActiveRustStageTask {
  child: ChildProcess
  promise: Promise<StagedWindowsRustUpdate>
  cancel: () => void
}

function isWindowsPath(value: string): boolean {
  return value.includes('\\') || /^[a-z]:/i.test(value)
}

function pathApi(value: string) {
  return isWindowsPath(value) ? win32Path : posixPath
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

/**
 * Resolve configuration for the Windows Rust incremental updater (`updater.exe`).
 * Returns `undefined` when not running under the Windows stub launcher, when `updater.exe`
 * is missing, or when no trusted Ed25519 manifest public key is configured yet.
 */
export function getWindowsRustUpdaterConfig(
  context = resolveWindowsLauncherContext()
): WindowsRustUpdaterConfig | undefined {
  if (!context || !isExistingFile(context.updaterExe)) return undefined

  const publicKeyB64 = process.env[ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY]?.trim()
  if (!publicKeyB64) return undefined

  const feedBase = (process.env[ENV_WINDOWS_RUST_UPDATER_FEED_BASE]?.trim() || WINDOWS_RUST_UPDATER_FEED_BASE).replace(
    /\/+$/,
    ''
  )

  return { context, publicKeyB64, feedBase }
}

export function normalizeWindowsArch(arch = process.arch): 'x64' | 'arm64' {
  return arch === 'arm64' ? 'arm64' : 'x64'
}

export function buildWindowsRustManifestUrl(feedBase: string, channel: string, arch = process.arch): string {
  const base = feedBase.replace(/\/+$/, '')
  return `${base}/${channel}-win-${normalizeWindowsArch(arch)}-manifest.json`
}

export function buildWindowsRustBundleUrl(feedBase: string, filename: string): string {
  if (
    !filename ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    filename.includes(':')
  ) {
    throw Object.assign(new Error(`Invalid Windows bundle filename: ${filename}`), {
      code: 'ERR_UPDATER_INVALID_MANIFEST'
    })
  }
  const base = feedBase.replace(/\/+$/, '')
  return `${base}/${encodeURIComponent(filename)}`
}

export function validateWindowsRustManifest(raw: unknown): WindowsRustManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('Windows update manifest must be a JSON object'), {
      code: 'ERR_UPDATER_INVALID_MANIFEST'
    })
  }
  const m = raw as Partial<WindowsRustManifest>
  if (
    m.schemaVersion !== SUPPORTED_MANIFEST_SCHEMA ||
    typeof m.version !== 'string' ||
    !m.version.trim() ||
    !m.bundle ||
    typeof m.bundle.filename !== 'string' ||
    typeof m.bundle.sha256 !== 'string' ||
    typeof m.bundle.size !== 'number' ||
    !Array.isArray(m.files) ||
    m.files.length === 0 ||
    m.signature?.alg !== 'ed25519' ||
    typeof m.signature.sig !== 'string'
  ) {
    throw Object.assign(new Error('Windows update manifest is missing required signed fields'), {
      code: 'ERR_UPDATER_INVALID_MANIFEST'
    })
  }
  return m as WindowsRustManifest
}

/**
 * Fetch the signed Rust update manifest. Non-OK responses throw `HttpError` so callers
 * report feed errors or back off cleanly without falling back to NSIS.
 */
export async function fetchWindowsRustManifest(
  url: string,
  headers: Record<string, string>
): Promise<WindowsRustManifest> {
  const response = await net.fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS)
  })

  if (!response.ok) {
    throw new HttpError(response.status, `Windows update manifest request failed with HTTP ${response.status}`)
  }

  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > MANIFEST_MAX_BYTES) {
    throw Object.assign(new Error('Windows update manifest exceeds size limit'), {
      code: 'ERR_UPDATER_INVALID_MANIFEST'
    })
  }

  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MANIFEST_MAX_BYTES) {
    throw Object.assign(new Error('Windows update manifest exceeds size limit'), {
      code: 'ERR_UPDATER_INVALID_MANIFEST'
    })
  }

  const parsed: unknown = JSON.parse(text)
  return validateWindowsRustManifest(parsed)
}

export function manifestToUpdateInfo(manifest: WindowsRustManifest, bundleUrl: string): UpdateInfo {
  return {
    version: manifest.version,
    files: [
      {
        url: bundleUrl,
        sha512: manifest.bundle.sha256,
        size: manifest.bundle.size
      }
    ],
    path: manifest.bundle.filename,
    sha512: manifest.bundle.sha256,
    releaseDate: manifest.releaseDate || new Date().toISOString(),
    releaseName: manifest.releaseName,
    releaseNotes: manifest.releaseNotes
  }
}

export function parseRustProgressLine(line: string): RustUpdaterProgressEvent | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<RustUpdaterProgressEvent>
    if (typeof parsed.phase !== 'string' || typeof parsed.message !== 'string') return null
    return parsed as RustUpdaterProgressEvent
  } catch {
    return null
  }
}

function writeManifestAtomically(installDir: string, manifest: WindowsRustManifest): string {
  const api = pathApi(installDir)
  const stagingDir = api.join(installDir, 'staging')
  fs.mkdirSync(stagingDir, { recursive: true })
  const manifestFile = api.join(stagingDir, `${manifest.version}.manifest.json`)
  const tmpFile = `${manifestFile}.tmp.${process.pid}`
  fs.writeFileSync(tmpFile, JSON.stringify(manifest, null, 2), 'utf8')
  fs.renameSync(tmpFile, manifestFile)
  return manifestFile
}

/**
 * Spawn `<InstallRoot>\updater.exe stage --json-progress` to incrementally stage `manifest`
 * via NTFS hardlink reuse + HTTP Range fetches while streaming `ProgressInfo` updates.
 */
export function stageWindowsRustUpdate(params: {
  config: WindowsRustUpdaterConfig
  manifest: WindowsRustManifest
  bundleUrl: string
  updateInfo: UpdateInfo
  onProgress: (info: ProgressInfo) => void
  spawnFn?: typeof spawn
}): ActiveRustStageTask {
  const { config, manifest, bundleUrl, updateInfo, onProgress, spawnFn = spawn } = params
  const manifestFile = writeManifestAtomically(config.context.installDir, manifest)

  const args = [
    'stage',
    '--install-dir',
    config.context.installDir,
    '--manifest-file',
    manifestFile,
    '--bundle-url',
    bundleUrl,
    '--public-key-b64',
    config.publicKeyB64,
    '--json-progress'
  ]

  const child = spawnFn(config.context.updaterExe, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })

  let cancelled = false
  let stdoutBuffer = ''
  let lastErrorDetail = ''
  let lastTransferred = 0
  let lastTimestamp = Date.now()

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    try {
      child.kill()
    } catch {
      // Child already exited.
    }
  }

  const promise = new Promise<StagedWindowsRustUpdate>((resolve, reject) => {
    const handleLine = (line: string) => {
      const event = parseRustProgressLine(line)
      if (!event) return

      if (event.phase === 'failed') {
        lastErrorDetail = event.detail || event.message
        return
      }

      const now = Date.now()
      const total = event.totalBytes ?? manifest.bundle.size
      const transferred =
        event.transferredBytes ??
        (typeof event.fraction === 'number' ? Math.round(total * Math.max(0, Math.min(1, event.fraction))) : 0)
      const delta = Math.max(0, transferred - lastTransferred)
      const elapsedSec = Math.max(0.05, (now - lastTimestamp) / 1000)
      const bytesPerSecond = delta > 0 ? Math.round(delta / elapsedSec) : 0
      lastTransferred = transferred
      lastTimestamp = now

      const percent =
        typeof event.fraction === 'number'
          ? Math.max(0, Math.min(100, event.fraction * 100))
          : total > 0
            ? Math.max(0, Math.min(100, (transferred / total) * 100))
            : 0

      onProgress({
        percent,
        transferred,
        total,
        bytesPerSecond,
        delta
      })
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuffer += chunk.toString()
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) {
        handleLine(line)
      }
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString().trim()
      if (text) lastErrorDetail = text
    })

    child.once('error', (err) => {
      reject(cancelled ? new CancellationError() : err)
    })

    child.once('close', (code) => {
      if (stdoutBuffer.trim()) {
        handleLine(stdoutBuffer)
        stdoutBuffer = ''
      }
      if (cancelled) {
        reject(new CancellationError())
        return
      }
      if (code === 0) {
        resolve({
          version: manifest.version,
          manifestFile,
          bundleUrl,
          publicKeyB64: config.publicKeyB64,
          updateInfo
        })
        return
      }
      reject(
        Object.assign(
          new Error(lastErrorDetail || `Windows Rust updater stage failed with exit code ${String(code)}`),
          { code: 'ERR_UPDATER_RUST_STAGE' }
        )
      )
    })
  })

  return { child, promise, cancel }
}

export interface LaunchWindowsRustApplyOptions {
  silent?: boolean
  noRelaunch?: boolean
  spawnFn?: typeof spawn
}

/**
 * Spawn `<InstallRoot>\updater.exe apply` detached with `--wait-pid` so it waits for
 * Electron to exit, atomically promotes the staged version, refreshes Shell metadata,
 * and optionally relaunches `<InstallRoot>\Cherry Studio.exe`.
 */
export function launchWindowsRustApply(
  staged: StagedWindowsRustUpdate,
  context: WindowsLauncherContext,
  optionsOrSpawnFn?: LaunchWindowsRustApplyOptions | typeof spawn
): void {
  const options: LaunchWindowsRustApplyOptions =
    typeof optionsOrSpawnFn === 'function' ? { spawnFn: optionsOrSpawnFn } : (optionsOrSpawnFn ?? {})
  const { silent = false, noRelaunch = false, spawnFn = spawn } = options

  const args = [
    'apply',
    '--install-dir',
    context.installDir,
    '--manifest-file',
    staged.manifestFile,
    '--bundle-url',
    staged.bundleUrl,
    '--public-key-b64',
    staged.publicKeyB64,
    '--wait-pid',
    String(process.pid)
  ]
  if (silent) args.push('--silent')
  if (noRelaunch) args.push('--no-relaunch')

  logger.info('Launching Windows Rust updater apply', {
    version: staged.version,
    updaterExe: context.updaterExe,
    installDir: context.installDir,
    silent,
    noRelaunch
  })

  const child = spawnFn(context.updaterExe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: silent
  })
  child.unref()
}
