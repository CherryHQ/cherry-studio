import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app, dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { launchDoctor, resolveDoctorPlan, showRendererCrashDialog, showStartupFailureDialog } from '../doctorLauncher'

const spawnMock = vi.fn((_command: string, _args: string[], _options: object) => ({
  once: vi.fn((event: string, listener: () => void) => {
    if (event === 'spawn') listener()
  }),
  unref: vi.fn()
}))

vi.mock('node:child_process', () => ({ spawn: (...args: Parameters<typeof spawnMock>) => spawnMock(...args) }))

const roots: string[] = []
const binary = process.platform === 'win32' ? 'cherry-studio-doctor.exe' : 'cherry-studio-doctor'

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'doctor-plan-'))
  roots.push(root)
  return root
}

function writeBinary(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '', { mode: 0o755 })
}

function useDevApp(root: string): () => void {
  const originalGetAppPath = app.getAppPath
  const originalIsPackaged = app.isPackaged
  Object.assign(app, { getAppPath: () => root, isPackaged: false })
  return () => Object.assign(app, { getAppPath: originalGetAppPath, isPackaged: originalIsPackaged })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  spawnMock.mockClear()
})

const base = {
  userDataPath: '/data/cherry',
  executablePath: '/Applications/Cherry Studio.app/Contents/MacOS/Cherry Studio',
  locale: 'zh-CN',
  parentPID: 4242
}

describe('resolveDoctorPlan', () => {
  it('prefers the platform-specific development binary', () => {
    const root = fixture()
    const target = join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary)
    writeBinary(target)
    writeBinary(join(root, 'packages', 'doctor', 'bin', binary))

    expect(resolveDoctorPlan({ ...base, isPackaged: false, appPath: root, resourcesPath: undefined })).toEqual({
      command: target,
      args: [
        '--user-data',
        '/data/cherry',
        '--executable',
        base.executablePath,
        '--locale',
        'zh',
        '--parent-pid',
        '4242',
        '--skip-boot-check',
        '--open'
      ]
    })
  })

  it('falls back to the plain development binary', () => {
    const root = fixture()
    const fallback = join(root, 'packages', 'doctor', 'bin', binary)
    writeBinary(fallback)

    const plan = resolveDoctorPlan({
      ...base,
      isPackaged: false,
      appPath: root,
      resourcesPath: undefined,
      locale: 'en-US'
    })
    expect(plan?.command).toBe(fallback)
    expect(plan?.args.slice(-4)).toEqual(['--parent-pid', '4242', '--skip-boot-check', '--open'])
    expect(plan?.args.at(-5)).toBe('en')
  })

  it('passes the startup failure reason when provided', () => {
    const root = fixture()
    writeBinary(join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary))

    const plan = resolveDoctorPlan({
      ...base,
      isPackaged: false,
      appPath: root,
      resourcesPath: undefined,
      reason: 'DbService: database disk image is malformed'
    })
    expect(plan?.args.slice(-2)).toEqual(['--reason', 'DbService: database disk image is malformed'])
  })

  it('uses the staged resources binary in packaged builds', () => {
    const root = fixture()
    const payload = join(root, 'doctor')
    const command = join(payload, binary)
    writeBinary(command)

    const plan = resolveDoctorPlan({ ...base, isPackaged: true, appPath: '/app.asar', resourcesPath: root })
    expect(plan?.command).toBe(command)
  })

  it('reports no plan when the binary is missing', () => {
    const root = fixture()
    expect(resolveDoctorPlan({ ...base, isPackaged: true, appPath: '/app.asar', resourcesPath: root })).toBeNull()
    expect(resolveDoctorPlan({ ...base, isPackaged: false, appPath: root, resourcesPath: undefined })).toBeNull()
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture exercises the POSIX exec-bit contract; Windows has no equivalent.
  it.skipIf(process.platform === 'win32')('ignores a staged binary without the exec bit', () => {
    const root = fixture()
    const command = join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary)
    mkdirSync(join(command, '..'), { recursive: true })
    writeFileSync(command, '', { mode: 0o644 })

    expect(resolveDoctorPlan({ ...base, isPackaged: false, appPath: root, resourcesPath: undefined })).toBeNull()
  })
})

describe('launchDoctor', () => {
  it('resolves true once the child process has spawned', async () => {
    const root = fixture()
    writeBinary(join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary))
    const restore = useDevApp(root)

    try {
      await expect(launchDoctor()).resolves.toBe(true)
    } finally {
      restore()
    }
  })

  it('resolves false when the child process fails to spawn', async () => {
    const root = fixture()
    writeBinary(join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary))
    const restore = useDevApp(root)
    spawnMock.mockImplementationOnce(() => ({
      once: vi.fn((event: string, listener: (error?: Error) => void) => {
        if (event === 'error') listener(new Error('EACCES'))
      }),
      unref: vi.fn()
    }))

    try {
      await expect(launchDoctor()).resolves.toBe(false)
    } finally {
      restore()
    }
  })
})

describe('showStartupFailureDialog', () => {
  it('offers Doctor, passes the failure reason, and launches it when chosen', async () => {
    const root = fixture()
    writeBinary(join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary))
    const restore = useDevApp(root)
    const showMessageBox = vi.fn(async () => ({ response: 1, checkboxChecked: false }))
    Object.assign(dialog, { showMessageBox })

    try {
      await showStartupFailureDialog('DbService: database disk image is malformed')
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Unable to Start',
          buttons: ['Exit', 'Run Doctor'],
          defaultId: 1
        })
      )
      expect(spawnMock).toHaveBeenCalled()
      const args = spawnMock.mock.lastCall?.[1] ?? []
      expect(args.slice(-2)).toEqual(['--reason', 'DbService: database disk image is malformed'])
    } finally {
      restore()
    }
  })
})

describe('showRendererCrashDialog', () => {
  it('offers Doctor and forwards the renderer crash reason when chosen', async () => {
    const root = fixture()
    writeBinary(join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary))
    const restore = useDevApp(root)
    const showMessageBox = vi.fn(async () => ({ response: 1, checkboxChecked: false }))
    Object.assign(dialog, { showMessageBox })

    try {
      await showRendererCrashDialog('crashed')
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Window Keeps Crashing',
          buttons: ['Exit', 'Run Doctor'],
          defaultId: 1
        })
      )
      const args = spawnMock.mock.lastCall?.[1] ?? []
      expect(args.slice(-2)).toEqual(['--reason', 'Renderer crash: crashed'])
    } finally {
      restore()
    }
  })

  it('does nothing when Doctor is unavailable', async () => {
    const root = fixture()
    const restore = useDevApp(root)
    const showMessageBox = vi.fn(async () => ({ response: 1, checkboxChecked: false }))
    Object.assign(dialog, { showMessageBox })

    try {
      await showRendererCrashDialog('crashed')
      expect(showMessageBox).not.toHaveBeenCalled()
      expect(spawnMock).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })
})
