import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app, dialog } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveDoctorPlan, showStartupFailureDialog } from '../doctorLauncher'

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }))
}))

const roots: string[] = []
const binary = process.platform === 'win32' ? 'cherry-studio-doctor.exe' : 'cherry-studio-doctor'

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'doctor-plan-'))
  roots.push(root)
  return root
}

function writeBinary(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '')
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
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
})

describe('showStartupFailureDialog', () => {
  it('offers Doctor and launches it when chosen', async () => {
    const root = fixture()
    writeBinary(join(root, 'packages', 'doctor', 'bin', `${process.platform}-${process.arch}`, binary))

    const originalGetAppPath = app.getAppPath
    Object.assign(app, { getAppPath: () => root, isPackaged: false })
    const showMessageBox = vi.fn(async () => ({ response: 1, checkboxChecked: false }))
    Object.assign(dialog, { showMessageBox })

    try {
      await showStartupFailureDialog()
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Unable to Start',
          buttons: ['Exit', 'Run Doctor'],
          defaultId: 1
        })
      )
      expect(spawn).toHaveBeenCalled()
    } finally {
      Object.assign(app, { getAppPath: originalGetAppPath })
    }
  })
})
