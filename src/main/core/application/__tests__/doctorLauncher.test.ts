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

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'doctor-plan-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const base = {
  userDataPath: '/data/cherry',
  executablePath: '/Applications/Cherry Studio.app/Contents/MacOS/Cherry Studio',
  locale: 'zh-CN'
}

describe('resolveDoctorPlan', () => {
  it('runs the development payload with a bundled Bun when one exists', () => {
    const root = fixture()
    mkdirSync(join(root, 'packages', 'doctor', 'dist'), { recursive: true })
    writeFileSync(join(root, 'packages', 'doctor', 'dist', 'doctor.mjs'), '')
    const bun = join(root, 'resources', 'binaries', `${process.platform}-${process.arch}`, 'bun')
    mkdirSync(join(bun, '..'), { recursive: true })
    writeFileSync(bun, '')

    expect(resolveDoctorPlan({ ...base, isPackaged: false, appPath: root, resourcesPath: undefined })).toEqual({
      command: bun,
      args: [
        join(root, 'packages', 'doctor', 'dist', 'doctor.mjs'),
        '--user-data',
        '/data/cherry',
        '--executable',
        base.executablePath,
        '--locale',
        'zh'
      ]
    })
  })

  it('falls back to Bun from PATH when development has no bundled binary', () => {
    const root = fixture()
    mkdirSync(join(root, 'packages', 'doctor', 'dist'), { recursive: true })
    writeFileSync(join(root, 'packages', 'doctor', 'dist', 'doctor.mjs'), '')

    const plan = resolveDoctorPlan({
      ...base,
      isPackaged: false,
      appPath: root,
      resourcesPath: undefined,
      locale: 'en-US'
    })
    expect(plan?.command).toBe('bun')
    expect(plan?.args.at(-2)).toBe('--locale')
    expect(plan?.args.at(-1)).toBe('en')
  })

  it('uses the staged resources payload and its Bun in packaged builds', () => {
    const root = fixture()
    const payload = join(root, 'doctor')
    mkdirSync(payload, { recursive: true })
    writeFileSync(join(payload, 'doctor.mjs'), '')
    const bun = join(payload, process.platform === 'win32' ? 'bun.exe' : 'bun')
    writeFileSync(bun, '')

    const plan = resolveDoctorPlan({ ...base, isPackaged: true, appPath: '/app.asar', resourcesPath: root })
    expect(plan?.command).toBe(bun)
    expect(plan?.args[0]).toBe(join(payload, 'doctor.mjs'))
  })

  it('reports no plan when the payload is missing', () => {
    const root = fixture()
    expect(resolveDoctorPlan({ ...base, isPackaged: true, appPath: '/app.asar', resourcesPath: root })).toBeNull()
    expect(resolveDoctorPlan({ ...base, isPackaged: false, appPath: root, resourcesPath: undefined })).toBeNull()
  })
})

describe('showStartupFailureDialog', () => {
  it('offers Doctor and launches it when chosen', async () => {
    const root = fixture()
    mkdirSync(join(root, 'packages', 'doctor', 'dist'), { recursive: true })
    writeFileSync(join(root, 'packages', 'doctor', 'dist', 'doctor.mjs'), '')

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
