import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { clearDiagnosticData, collectCrashDumpCleanupTargets } from '../diagnosticData'
import { measurePaths, toSizeSnapshot } from '../shared'

describe('read-only diagnostic measurement', () => {
  let root: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), 'doctor-size-'))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  it('measures files without deleting or changing their contents', async () => {
    await fs.writeFile(path.join(root, 'log'), 'diagnostic')
    const measurement = await measurePaths([{ item: 'logs', path: root }])
    expect(toSizeSnapshot(measurement, 'exact')).toEqual({ bytes: 10, accuracy: 'exact', completeness: 'complete' })
    expect(await fs.readFile(path.join(root, 'log'), 'utf8')).toBe('diagnostic')
  })

  it('distinguishes unavailable size from an empty directory', async () => {
    vi.spyOn(fs, 'lstat').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    const measurement = await measurePaths([{ item: 'logs', path: root }])
    expect(toSizeSnapshot(measurement, 'exact')).toEqual({
      bytes: null,
      accuracy: 'unavailable',
      completeness: 'partial'
    })
  })

  it('stops traversal after cancellation even if a pending stat succeeds', async () => {
    await fs.writeFile(path.join(root, 'log'), 'diagnostic')
    const stat = fs.lstat.bind(fs)
    const controller = new AbortController()
    vi.spyOn(fs, 'lstat').mockImplementationOnce(async (...args) => {
      const result = await stat(...args)
      controller.abort()
      return result
    })
    const list = vi.spyOn(fs, 'readdir')
    await expect(measurePaths([{ item: 'logs', path: root }], controller.signal)).rejects.toThrow()
    expect(list).not.toHaveBeenCalled()
    expect(await fs.readFile(path.join(root, 'log'), 'utf8')).toBe('diagnostic')
  })
})

describe('diagnostic data cleanup', () => {
  let userDataDir: string
  let logsDir: string
  let crashDumpsDir: string
  let traceDir: string
  let homeDir: string
  let cleanLocalData: ReturnType<typeof vi.fn<() => Promise<void>>>

  async function writeFile(targetPath: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(targetPath), { recursive: true })
    await fs.writeFile(targetPath, content)
  }

  beforeEach(async () => {
    userDataDir = await fs.mkdtemp(path.join(tmpdir(), 'diag-userdata-'))
    logsDir = await fs.mkdtemp(path.join(tmpdir(), 'diag-logs-'))
    crashDumpsDir = await fs.mkdtemp(path.join(tmpdir(), 'diag-crashes-'))
    traceDir = path.join(userDataDir, 'Trace')
    homeDir = await fs.mkdtemp(path.join(tmpdir(), 'diag-home-'))
    cleanLocalData = vi.fn(async () => {
      await fs.rm(traceDir, { recursive: true, force: true })
    })

    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      const paths: Record<string, string> = {
        'app.userdata': userDataDir,
        'app.logs': logsDir,
        'feature.mini_app.logs': path.join(logsDir, 'mini-apps'),
        'app.crash_dumps': crashDumpsDir,
        'feature.trace': traceDir,
        'cherry.home': homeDir
      }
      const base = paths[key]
      if (!base) throw new Error(`Unexpected path key: ${key}`)
      return filename ? path.join(base, filename) : base
    })
    vi.mocked(application.get).mockImplementation(((name: string) => {
      if (name === 'TraceStorageService') return { cleanLocalData }
      throw new Error(`Unexpected service: ${name}`)
    }) as typeof application.get)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all([
      fs.rm(userDataDir, { recursive: true, force: true }),
      fs.rm(logsDir, { recursive: true, force: true }),
      fs.rm(crashDumpsDir, { recursive: true, force: true }),
      fs.rm(homeDir, { recursive: true, force: true })
    ])
  })

  it('collects only dump artifacts up to depth 3 outside userData and keeps Crashpad metadata', async () => {
    const dumpRoot = path.join(crashDumpsDir, 'root.dmp')
    const dumpGz = path.join(crashDumpsDir, 'completed', 'old.dmp.gz')
    const reportTxt = path.join(crashDumpsDir, 'a', 'b', 'c', 'report.txt')
    const tooDeep = path.join(crashDumpsDir, 'a', 'b', 'c', 'd', 'deep.dmp')
    const settingsDat = path.join(crashDumpsDir, 'settings.dat')
    const metadata = path.join(crashDumpsDir, 'completed', 'metadata')

    for (const file of [dumpRoot, dumpGz, reportTxt, tooDeep, settingsDat, metadata]) {
      await writeFile(file, 'data')
    }

    const plan = await collectCrashDumpCleanupTargets(crashDumpsDir)
    expect(plan.issues).toEqual([])
    expect(plan.targets.map((target) => target.path).sort()).toEqual([dumpRoot, dumpGz, reportTxt].sort())

    const result = await clearDiagnosticData()
    expect(result.status).toBe('cleared')
    expect(result.bytesBefore).toBe(24)
    expect(result.bytesAfter).toBe(12)
    await expect(fs.stat(dumpRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(dumpGz)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(reportTxt)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(tooDeep)).resolves.toBeDefined()
    await expect(fs.stat(settingsDat)).resolves.toBeDefined()
    await expect(fs.stat(metadata)).resolves.toBeDefined()
    await expect(fs.stat(crashDumpsDir)).resolves.toBeDefined()
  })

  it('reports partial and continues removing other dumps when one file fails with EBUSY', async () => {
    const locked = path.join(crashDumpsDir, 'a-locked.dmp')
    const removable = path.join(crashDumpsDir, 'b-removable.dmp')
    await writeFile(locked, 'locked')
    await writeFile(removable, 'removable')

    const originalRm = fs.rm.bind(fs)
    vi.spyOn(fs, 'rm').mockImplementation(async (targetPath, options) => {
      if (targetPath === locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalRm(targetPath, options)
    })

    const result = await clearDiagnosticData()
    expect(result.status).toBe('partial')
    await expect(fs.stat(locked)).resolves.toBeDefined()
    await expect(fs.stat(removable)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stops cleanly when aborted before deleting targets', async () => {
    const dump = path.join(crashDumpsDir, 'crash.dmp')
    await writeFile(dump, 'dump')
    const controller = new AbortController()
    controller.abort()

    await expect(clearDiagnosticData(controller.signal)).rejects.toThrow()
    expect(cleanLocalData).not.toHaveBeenCalled()
    await expect(fs.stat(dump)).resolves.toBeDefined()
  })
})
