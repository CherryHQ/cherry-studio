import type { ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import * as childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { createPowerShellToolDefinition } from '@earendil-works/pi-coding-agent'
import { net } from 'electron'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { loggerService } from '@logger'
import { createPiPowerShellOperations, mergePiShellExecutionEnv } from '@main/ai/runtime/piDurable/piShell'
import { BaseService } from '@main/core/lifecycle'
import type * as Platform from '@main/core/platform'
import { regionService } from '@main/services/RegionService'
import * as windowsPowerShell from '@main/utils/windowsPowerShell'
import type { PowerShellRuntimePackage } from '@main/utils/windowsPowerShell'

import { PowerShellRuntimeService } from '../PowerShellRuntimeService'

const platformState = vi.hoisted(() => ({ isWin: process.platform === 'win32' }))

vi.mock('@main/core/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof Platform>()),
  get isWin() {
    return platformState.isWin
  }
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return { ...actual, execFile: vi.fn() }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return { ...actual, rename: vi.fn(actual.rename), rm: vi.fn(actual.rm) }
})

vi.mock('@main/services/RegionService', () => ({
  regionService: { isInChina: vi.fn(async () => false) }
}))

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

async function createZipFixture(entries: Record<string, string | Buffer>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, data] of Object.entries(entries)) {
    zip.file(name, data)
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

function webStreamOf(buffer: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(buffer)
      controller.close()
    }
  })
}

async function waitForSettled(service: PowerShellRuntimeService) {
  await vi.waitFor(() => {
    expect(['ready', 'skipped', 'error']).toContain(service.getStatus().phase)
  })
  return service.getStatus()
}

describe('PowerShellRuntimeService', () => {
  let root: string
  let archiveBuffer: Buffer
  let pkg: PowerShellRuntimePackage
  let githubMirror: string | undefined
  let service: PowerShellRuntimeService

  beforeEach(async () => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    platformState.isWin = process.platform === 'win32'
    const actualFsPromises = await vi.importActual<typeof FsPromises>('node:fs/promises')
    vi.mocked(rename).mockImplementation(actualFsPromises.rename)
    vi.mocked(rm).mockImplementation(actualFsPromises.rm)
    root = await mkdtemp(path.join(os.tmpdir(), 'cherry-pwsh-svc-'))
    githubMirror = undefined
    archiveBuffer = await createZipFixture({ 'pwsh.exe': 'fake-pwsh-executable', 'Modules/stub.txt': 'ok' })
    pkg = {
      version: '7.5.13',
      arch: 'x64',
      assetName: 'PowerShell-7.5.13-win-x64.zip',
      url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.5.13/PowerShell-7.5.13-win-x64.zip',
      size: archiveBuffer.length,
      sha256: sha256Hex(archiveBuffer)
    }

    const originalGetPath = vi.mocked(application.getPath).getMockImplementation()
    if (!originalGetPath) throw new Error('The unified application mock must provide paths')
    vi.spyOn(application, 'getPath').mockImplementation((key, ...args) => {
      if (key === 'feature.binary.powershell') return root
      return originalGetPath(key, ...args)
    })
    vi.spyOn(application.get('PreferenceService'), 'get').mockImplementation(() => ({ githubMirror }) as never)

    vi.spyOn(windowsPowerShell, 'resolvePowerShellRuntimePackage').mockImplementation(() => pkg)
    vi.spyOn(windowsPowerShell, 'findSystemPowerShell7').mockReturnValue(null)
    vi.mocked(regionService.isInChina).mockResolvedValue(false)
    vi.mocked(childProcess.execFile).mockImplementation(
      (_file: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
        const callback = typeof _opts === 'function' ? _opts : (cb as (err: Error | null, stdout?: string) => void)
        callback(null, '7.5.13\n')
        return {} as childProcess.ChildProcess
      }
    )

    service = new PowerShellRuntimeService()
  })

  afterEach(async () => {
    await service?._doStop()
    await rm(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('skips silently when host platform/arch is unsupported', async () => {
    vi.spyOn(windowsPowerShell, 'resolvePowerShellRuntimePackage').mockReturnValue(null)
    const fetchSpy = vi.mocked(net.fetch)

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'skipped' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('skips silently when a real non-WindowsApps system pwsh.exe is already installed', async () => {
    vi.spyOn(windowsPowerShell, 'findSystemPowerShell7').mockReturnValue('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
    const fetchSpy = vi.mocked(net.fetch)

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'skipped', version: '7.5.13' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('tries configured githubMirror first, logs sanitized source on failure, skips region lookup without chinaMirrorUrl, and commits atomically', async () => {
    githubMirror = 'https://gh-mirror.example/'
    const requestedUrls: string[] = []
    vi.mocked(net.fetch).mockImplementation(async (url) => {
      requestedUrls.push(String(url))
      if (String(url).startsWith('https://gh-mirror.example/')) {
        return new Response(null, { status: 502 })
      }
      return new Response(webStreamOf(archiveBuffer), { status: 200 })
    })

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'ready', version: '7.5.13' })
    expect(regionService.isInChina).not.toHaveBeenCalled()
    expect(requestedUrls).toEqual([`https://gh-mirror.example/${pkg.url}`, pkg.url])
    expect(loggerService.warn).toHaveBeenCalledWith(
      'PowerShell download source failed; trying fallback',
      expect.objectContaining({ source: 'https://gh-mirror.example' })
    )
    const fallbackWarnCall = vi
      .mocked(loggerService.warn)
      .mock.calls.find(([msg]) => msg === 'PowerShell download source failed; trying fallback')
    expect(fallbackWarnCall?.[1]).not.toHaveProperty('url')

    const installDir = path.join(root, '7.5.13', 'x64')
    expect(service.getInstalledExecutable()).toBe(path.join(installDir, 'pwsh.exe'))
    expect(await readFile(path.join(installDir, 'pwsh.exe'), 'utf8')).toBe('fake-pwsh-executable')
    expect(JSON.parse(await readFile(path.join(installDir, 'installed.json'), 'utf8'))).toEqual({
      version: '7.5.13',
      sha256: pkg.sha256,
      executableSize: 'fake-pwsh-executable'.length
    })
  })

  it('rejects credential-bearing githubMirror URLs and queries regionService only when chinaMirrorUrl is defined', async () => {
    githubMirror = 'https://user:secret@gh-mirror.example/'
    pkg = {
      ...pkg,
      chinaMirrorUrl: 'https://mirror.example.cn/powershell/PowerShell-7.5.13-win-x64.zip'
    }
    vi.mocked(regionService.isInChina).mockResolvedValue(true)
    const requestedUrls: string[] = []
    vi.mocked(net.fetch).mockImplementation(async (url) => {
      requestedUrls.push(String(url))
      return new Response(webStreamOf(archiveBuffer), { status: 200 })
    })

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'ready', version: '7.5.13' })
    expect(regionService.isInChina).toHaveBeenCalledTimes(1)
    expect(requestedUrls).toEqual([pkg.chinaMirrorUrl])
  })

  it('preserves and restores a preexisting install directory when repair commit rename fails', async () => {
    const installDir = path.join(root, '7.5.13', 'x64')
    await mkdir(installDir, { recursive: true })
    await writeFile(path.join(installDir, 'existing.txt'), 'keep-me')
    await writeFile(path.join(installDir, 'installed.json'), '{"version":"corrupt"}')

    const actualRename = (await vi.importActual<typeof FsPromises>('node:fs/promises')).rename
    vi.mocked(rename).mockImplementation(async (src, dest) => {
      if (String(dest) === installDir && !String(src).includes('.backup-')) {
        throw Object.assign(new Error('access denied during commit'), { code: 'EACCES' })
      }
      return actualRename(src, dest)
    })
    vi.mocked(net.fetch).mockResolvedValue(new Response(webStreamOf(archiveBuffer), { status: 200 }))

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'error', version: '7.5.13', error: 'storage' })
    expect(await readFile(path.join(installDir, 'existing.txt'), 'utf8')).toBe('keep-me')
    expect(await readdir(path.dirname(installDir))).toEqual(['x64'])
  })

  it('wires newly installed managed pwsh.exe into Pi powershell tool ahead of Store stubs without host PATH pwsh', async () => {
    platformState.isWin = true
    vi.mocked(net.fetch).mockResolvedValue(new Response(webStreamOf(archiveBuffer), { status: 200 }))

    await service._doAllReady()
    const status = await waitForSettled(service)
    expect(status).toEqual({ phase: 'ready', version: '7.5.13' })

    const installDir = path.join(root, '7.5.13', 'x64')
    const managedDir = windowsPowerShell.getManagedPowerShellDir({ pkg, root })
    expect(managedDir).toBe(installDir)
    vi.spyOn(windowsPowerShell, 'getManagedPowerShellDirs').mockReturnValue([managedDir!])
    const expectedExe = path.win32.join(installDir, 'pwsh.exe')
    const storeAlias = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe'
    const legacyPs = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    const spawnSpy = vi.fn((shell: string, args: readonly string[], opts: unknown) => {
      void shell
      void args
      void opts
      const child = new EventEmitter() as ChildProcess & {
        stdout: PassThrough
        stderr: PassThrough
      }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      queueMicrotask(() => {
        child.stdout.end('7.5.13\n')
        child.stderr.end()
        child.emit('exit', 0)
        child.emit('close', 0)
      })
      return child
    })

    const hasVirtualOrManagedFile = (candidate: string) => {
      const lower = candidate.toLowerCase()
      if (lower === storeAlias.toLowerCase() || lower === legacyPs.toLowerCase()) return true
      const nativeCandidate = candidate.replaceAll('\\', path.sep)
      return nativeCandidate.startsWith(root) && fs.existsSync(nativeCandidate)
    }

    const tool = createPowerShellToolDefinition(root, {
      operations: createPiPowerShellOperations({
        resolveExecutable: (childEnv) =>
          windowsPowerShell.resolveWindowsPowerShellExecutable({
            env: childEnv,
            platform: 'win32',
            existsSync: hasVirtualOrManagedFile,
            isFile: hasVirtualOrManagedFile
          }),
        spawn: spawnSpy as unknown as typeof nodeSpawn,
        access: async () => undefined
      }),
      spawnHook: (context) => ({
        ...context,
        env: mergePiShellExecutionEnv({
          Path: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps',
          SystemRoot: 'C:\\Windows'
        })
      })
    })

    await tool.execute(
      'call-managed',
      { command: '$PSVersionTable.PSVersion.ToString()' },
      undefined,
      undefined,
      undefined as never
    )

    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(spawnSpy.mock.calls[0][0]).toBe(expectedExe)
    expect(spawnSpy.mock.calls[0][1].at(-1)).not.toContain('NativeCommandError*')
  })

  it('rejects corrupted archive hashes and leaves no installed directory behind', async () => {
    const tampered = Buffer.from(`${archiveBuffer.toString('binary')}`, 'binary')
    pkg = { ...pkg, sha256: '0'.repeat(64) }
    vi.mocked(net.fetch).mockResolvedValue(new Response(webStreamOf(tampered), { status: 200 }))

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'error', version: '7.5.13', error: 'integrity' })
    expect(service.getInstalledExecutable()).toBeUndefined()
    expect(await readdir(root)).toEqual([])
  })

  it('rejects zip-slip traversal entries before extracting to disk', async () => {
    const traversalZip = await createZipFixture({
      'pwsh.exe': 'fake-pwsh',
      '../escaped.txt': 'evil'
    })
    pkg = { ...pkg, size: traversalZip.length, sha256: sha256Hex(traversalZip) }
    vi.mocked(net.fetch).mockResolvedValue(new Response(webStreamOf(traversalZip), { status: 200 }))

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'error', version: '7.5.13', error: 'integrity' })
    expect(service.getInstalledExecutable()).toBeUndefined()
  })

  it('cleans old versions on ready and tolerates Windows EPERM locks during cleanup', async () => {
    const oldVersionDir = path.join(root, '7.4.6', 'x64')
    const staleStagingDir = path.join(root, '.download-stale')
    await mkdir(oldVersionDir, { recursive: true })
    await mkdir(staleStagingDir, { recursive: true })
    await writeFile(path.join(oldVersionDir, 'pwsh.exe'), 'old')

    const actualRm = (await vi.importActual<typeof FsPromises>('node:fs/promises')).rm
    vi.mocked(rm).mockImplementation(async (target, opts) => {
      if (String(target) === path.join(root, '7.4.6')) {
        throw Object.assign(new Error('resource busy'), { code: 'EPERM' })
      }
      return actualRm(target, opts)
    })
    vi.mocked(net.fetch).mockResolvedValue(new Response(webStreamOf(archiveBuffer), { status: 200 }))

    await service._doAllReady()
    const status = await waitForSettled(service)

    expect(status).toEqual({ phase: 'ready', version: '7.5.13' })
    expect(await readdir(root)).not.toContain('.download-stale')
  })

  it('aborts in-flight downloads and removes staging directories on stop', async () => {
    let downloadAborted = false
    vi.mocked(net.fetch).mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              downloadAborted = true
              reject(new DOMException('Aborted', 'AbortError'))
            },
            { once: true }
          )
        })
    )

    await service._doAllReady()
    expect(service.getStatus()).toEqual({ phase: 'downloading', version: '7.5.13' })
    await vi.waitFor(() => expect(net.fetch).toHaveBeenCalledTimes(1))

    await service._doStop()

    expect(downloadAborted).toBe(true)
    expect(await readdir(root)).toEqual([])
  })
})
