import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, statSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'

import { net } from 'electron'
import StreamZip from 'node-stream-zip'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { regionService } from '@main/services/RegionService'
import {
  findSystemPowerShell7,
  getManagedPowerShellDir,
  getManagedPowerShellInstallDir,
  type PowerShellRuntimePackage,
  resolvePowerShellDownloadUrls,
  resolvePowerShellRuntimePackage
} from '@main/utils/windowsPowerShell'
import { BINARY_INSTALL_PREFERENCE_KEY } from '@shared/data/presets/binaryTools'

const logger = loggerService.withContext('PowerShellRuntimeService')
const execFileAsync = promisify(execFile)

const STALL_TIMEOUT_MS = 30_000
const PROBE_TIMEOUT_MS = 10_000
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024
const S_IFMT = 0xf000
const S_IFLNK = 0xa000

export type PowerShellRuntimePhase = 'missing' | 'downloading' | 'installing' | 'ready' | 'skipped' | 'error'

export interface PowerShellRuntimeStatus {
  phase: PowerShellRuntimePhase
  version?: string
  error?: 'network' | 'integrity' | 'storage' | 'installation'
}

class PowerShellIntegrityError extends Error {}
class PowerShellStorageError extends Error {}

function formatSafeDownloadSource(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return 'unknown'
  }
}

/**
 * Manages silent background acquisition of a portable PowerShell 7 runtime on
 * Windows hosts lacking a non-Store `pwsh.exe` installation.
 */
@Injectable('PowerShellRuntimeService')
@ServicePhase(Phase.WhenReady)
export class PowerShellRuntimeService extends BaseService {
  private status: PowerShellRuntimeStatus = { phase: 'missing' }
  private pending?: Promise<void>
  private controller?: AbortController

  getStatus(): PowerShellRuntimeStatus {
    return { ...this.status }
  }

  getInstalledExecutable(): string | undefined {
    const pkg = resolvePowerShellRuntimePackage()
    if (!pkg) return undefined
    const dir = getManagedPowerShellDir({ pkg })
    return dir ? path.join(dir, 'pwsh.exe') : undefined
  }

  ensure(): PowerShellRuntimeStatus {
    if (this.pending) return this.getStatus()

    const pkg = resolvePowerShellRuntimePackage()
    if (!pkg) {
      this.status = { phase: 'skipped' }
      return this.getStatus()
    }

    if (findSystemPowerShell7()) {
      this.status = { phase: 'skipped', version: pkg.version }
      return this.getStatus()
    }

    const root = application.getPath('feature.binary.powershell')
    if (getManagedPowerShellDir({ pkg, root })) {
      this.status = { phase: 'ready', version: pkg.version }
      this.pending = this.cleanupOtherVersions(root, pkg.version).finally(() => {
        this.pending = undefined
      })
      return this.getStatus()
    }

    this.controller = new AbortController()
    this.status = { phase: 'downloading', version: pkg.version }
    this.pending = this.install(root, pkg, this.controller.signal)
      .catch((error) => {
        logger.warn('Managed PowerShell 7 installation failed', { version: pkg.version, error })
        const code = (error as NodeJS.ErrnoException).code
        this.status = {
          phase: 'error',
          version: pkg.version,
          error:
            error instanceof PowerShellStorageError ||
            ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'ENOTDIR'].includes(code ?? '')
              ? 'storage'
              : error instanceof PowerShellIntegrityError
                ? 'integrity'
                : this.status.phase === 'installing'
                  ? 'installation'
                  : 'network'
        }
      })
      .finally(() => {
        this.pending = undefined
        this.controller = undefined
      })

    return this.getStatus()
  }

  private async install(root: string, pkg: PowerShellRuntimePackage, signal: AbortSignal): Promise<void> {
    await mkdir(root, { recursive: true }).catch((error) => {
      throw new PowerShellStorageError('Could not create PowerShell runtime root directory', { cause: error })
    })
    const staging = await mkdtemp(path.join(root, '.download-')).catch((error) => {
      throw new PowerShellStorageError('Could not create PowerShell runtime staging directory', { cause: error })
    })

    try {
      const githubMirror = application.get('PreferenceService').get(BINARY_INSTALL_PREFERENCE_KEY)?.githubMirror
      const isInChina = pkg.chinaMirrorUrl
        ? await regionService.isInChina(signal).catch((error) => {
            signal.throwIfAborted()
            logger.debug('Region lookup unavailable for PowerShell runtime download', { error })
            return false
          })
        : false
      const urls = resolvePowerShellDownloadUrls(pkg, { githubMirror, isInChina })
      const archivePath = path.join(staging, pkg.assetName)

      for (const [index, url] of urls.entries()) {
        try {
          signal.throwIfAborted()
          await this.downloadArchive(url, archivePath, pkg.size, pkg.sha256, signal)
          break
        } catch (error) {
          signal.throwIfAborted()
          if (index === urls.length - 1) throw error
          logger.warn('PowerShell download source failed; trying fallback', {
            source: formatSafeDownloadSource(url),
            error
          })
        }
      }

      signal.throwIfAborted()
      this.status = { phase: 'installing', version: pkg.version }
      const unpacked = path.join(staging, 'unpacked')
      await mkdir(unpacked, { recursive: true })
      await this.extractSafeZip(archivePath, unpacked)

      const executable = path.join(unpacked, 'pwsh.exe')
      const executableSize = statSync(executable).size
      if (!executableSize) throw new Error('Extracted pwsh.exe is empty')

      await this.verifyExecutable(executable, unpacked, signal)
      signal.throwIfAborted()

      await writeFile(
        path.join(unpacked, 'installed.json'),
        JSON.stringify({ version: pkg.version, sha256: pkg.sha256, executableSize })
      )

      const installDir = getManagedPowerShellInstallDir(root, pkg)
      await this.commitInstallDir(unpacked, installDir)

      this.status = { phase: 'ready', version: pkg.version }
      await this.cleanupOtherVersions(root, pkg.version, path.basename(staging))
    } finally {
      await rm(staging, { recursive: true, force: true }).catch((error) => {
        logger.warn('Could not remove PowerShell runtime staging directory', { error })
      })
    }
  }

  private async commitInstallDir(unpacked: string, installDir: string): Promise<void> {
    await mkdir(path.dirname(installDir), { recursive: true })
    const backupDir = `${installDir}.backup-${randomUUID()}`
    let movedExisting = false
    try {
      await rename(installDir, backupDir)
      movedExisting = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    try {
      await rename(unpacked, installDir)
    } catch (error) {
      if (movedExisting) {
        await rename(backupDir, installDir).catch((rollbackError) => {
          logger.warn('Could not restore PowerShell runtime directory after commit failure', { error: rollbackError })
        })
      }
      throw error
    }

    if (movedExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch((error) => {
        logger.debug('Skipped locked PowerShell runtime backup cleanup', { error })
      })
    }
  }

  private async downloadArchive(
    url: string,
    destination: string,
    expectedSize: number,
    expectedSha256: string,
    signal: AbortSignal
  ): Promise<void> {
    const timeout = new AbortController()
    const combined = AbortSignal.any([signal, timeout.signal])
    combined.throwIfAborted()
    let timer = setTimeout(() => timeout.abort(), STALL_TIMEOUT_MS)
    let receivedBytes = 0

    try {
      const response = await net.fetch(url, { signal: combined })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)

      const hash = createHash('sha256')
      const verifier = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          clearTimeout(timer)
          timer = setTimeout(() => timeout.abort(), STALL_TIMEOUT_MS)
          receivedBytes += chunk.length
          if (receivedBytes > expectedSize) {
            callback(new PowerShellIntegrityError('PowerShell archive exceeded declared byte size'))
            return
          }
          hash.update(chunk)
          callback(null, chunk)
        }
      })

      await pipeline(
        Readable.fromWeb(response.body as NodeWebReadableStream<Uint8Array>),
        verifier,
        createWriteStream(destination),
        { signal: combined }
      )

      if (receivedBytes !== expectedSize || hash.digest('hex') !== expectedSha256) {
        throw new PowerShellIntegrityError('PowerShell archive integrity verification failed')
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private async extractSafeZip(archivePath: string, destination: string): Promise<void> {
    const destRoot = path.resolve(destination)
    const zip = new StreamZip.async({ file: archivePath })
    try {
      let entries: StreamZip.ZipEntry[]
      try {
        entries = Object.values(await zip.entries())
      } catch (error) {
        throw new PowerShellIntegrityError('PowerShell archive failed entry validation', { cause: error })
      }
      let totalBytes = 0
      for (const entry of entries) {
        totalBytes += entry.size
        if (totalBytes > MAX_EXTRACTED_BYTES) {
          throw new PowerShellIntegrityError('PowerShell archive extracted size exceeded limit')
        }
        const mode = (entry.attr >>> 16) & 0xffff & S_IFMT
        if (mode === S_IFLNK) {
          throw new PowerShellIntegrityError(`PowerShell archive contains symlink entry: ${entry.name}`)
        }
        const normalized = entry.name.replace(/\\/g, '/')
        if (path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
          throw new PowerShellIntegrityError(`Unsafe PowerShell archive entry: ${entry.name}`)
        }
        const resolved = path.resolve(destRoot, normalized)
        if (resolved !== destRoot && !resolved.startsWith(destRoot + path.sep)) {
          throw new PowerShellIntegrityError(`PowerShell archive entry escapes destination: ${entry.name}`)
        }
      }
      await zip.extract(null, destRoot)
    } finally {
      await zip.close().catch(() => {})
    }
  }

  private async verifyExecutable(executable: string, cwd: string, signal: AbortSignal): Promise<void> {
    await execFileAsync(
      executable,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
      { cwd, timeout: PROBE_TIMEOUT_MS, windowsHide: true, signal }
    )
  }

  private async cleanupOtherVersions(root: string, activeVersion: string, activeStagingName?: string): Promise<void> {
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const isOldVersion = /^\d+\.\d+\.\d+/.test(entry.name) && entry.name !== activeVersion
        const isStaleStaging = entry.name.startsWith('.download-') && entry.name !== activeStagingName
        if (!isOldVersion && !isStaleStaging) continue
        try {
          await rm(path.join(root, entry.name), { recursive: true, force: true })
        } catch (error) {
          // Windows keeps DLL handles open while a background pwsh process is running; retry on next startup.
          logger.debug('Skipped locked PowerShell runtime directory cleanup', { entry: entry.name, error })
        }
      }
      const activeVersionDir = path.join(root, activeVersion)
      for (const entry of await readdir(activeVersionDir, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || !entry.name.includes('.backup-')) continue
        await rm(path.join(activeVersionDir, entry.name), { recursive: true, force: true }).catch((error) => {
          logger.debug('Skipped locked PowerShell runtime backup cleanup', { entry: entry.name, error })
        })
      }
    } catch (error) {
      logger.debug('Could not scan PowerShell runtime root for cleanup', { error })
    }
  }

  protected onAllReady(): void {
    this.ensure()
  }

  protected async onStop(): Promise<void> {
    this.controller?.abort()
    await this.pending
  }
}
