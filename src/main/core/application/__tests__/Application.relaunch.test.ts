import type * as childProcess from 'node:child_process'
import fs from 'node:fs'

import { app, dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Application } from '../Application'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof fs>()
  return { ...actual, default: { ...actual } }
})
vi.unmock('@application')

afterEach(() => vi.restoreAllMocks())

it.each([false, true])('exits development relaunch with Electron ready=%s', (ready) => {
  const exits: number[] = []
  Object.assign(app, {
    isReady: vi.fn(() => ready),
    exit: vi.fn((code: number) => exits.push(code))
  })
  Object.assign(dialog, {
    showMessageBoxSync: vi.fn(() => {
      if (!ready) throw new Error('dialog module can only be used after app is ready')
      return 0
    })
  })
  Application.getInstance().relaunch()
  expect(exits).toEqual([0])
  if (ready)
    expect(dialog.showMessageBoxSync).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Manual Restart Required' })
    )
})

const platform = vi.hoisted(() => ({ isLinux: true, isDev: false, isWin: false, isPortable: false, isMac: false }))
vi.mock('@main/core/platform', () => platform)
const commands = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof childProcess>()),
  ...commands
}))

describe('packaged relaunch', () => {
  beforeEach(() => {
    Object.assign(app, { isPackaged: true, exit: vi.fn(), relaunch: vi.fn() })
    vi.stubEnv('APPIMAGE', undefined)
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/1000/bus')
    commands.spawn.mockReset().mockReturnValue({ unref: vi.fn(), once: vi.fn() })
    commands.spawnSync.mockReset().mockReturnValue({ status: 0 })
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    Object.assign(platform, { isLinux: true, isWin: false, isPortable: false })
  })
  it.each(['NoNewPrivs:\t0', 'NoNewPrivs:\t10', 'missing'])(
    'keeps argv separate and waits for the parent with %s',
    (status) => {
      vi.spyOn(fs, 'readFileSync').mockReturnValue('Name: Cherry\n' + status + '\nSeccomp: 2')
      const args = ['$(touch unsafe)', 'a " b', '']
      Application.getInstance().relaunch({ execPath: '/opt/Cherry Studio/CherryStudio (deleted)', args })
      expect(commands.spawnSync).not.toHaveBeenCalled()
      expect(commands.spawn).toHaveBeenCalledWith(
        '/bin/sh',
        [
          '-c',
          expect.stringContaining('kill -0 "$pid"'),
          '_',
          String(process.pid),
          '/opt/Cherry Studio/CherryStudio',
          ...args
        ],
        expect.objectContaining({ detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env })
      )
      expect(commands.spawn.mock.calls[0][1][1]).toContain('exec "$@"')
      expect(commands.spawn.mock.results[0].value.unref).toHaveBeenCalledOnce()
      expect(app.exit).toHaveBeenCalledWith(0)
    }
  )
  it.each([0, 1])('delegates restricted relaunch and handles systemd status %i', (status) => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue('NoNewPrivs:\t1\n')
    vi.stubEnv('DISPLAY', ':5')
    commands.spawnSync.mockReturnValue({ status })
    Application.getInstance().relaunch()
    expect(commands.spawnSync).toHaveBeenCalledWith(
      '/usr/bin/systemd-run',
      expect.arrayContaining([
        '--user',
        '--collect',
        '--same-dir',
        '--expand-environment=no',
        '--no-block',
        '--setenv=DISPLAY=:5',
        '/bin/sh',
        process.execPath
      ]),
      expect.anything()
    )
    expect(commands.spawn).toHaveBeenCalledTimes(status)
  })
  it('falls back to Electron on spawn failure', () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue('NoNewPrivs: 0')
    commands.spawn.mockImplementation(() => {
      throw new Error('spawn failed')
    })
    Application.getInstance().relaunch({ args: ['--test'] })
    expect(app.relaunch).toHaveBeenCalledWith({ args: ['--test'] })
  })
  it('retains AppImage arguments', () => {
    vi.stubEnv('APPIMAGE', '/test.AppImage')
    Application.getInstance().relaunch({ args: ['--test'] })
    expect(app.relaunch).toHaveBeenCalledWith({
      execPath: '/test.AppImage',
      args: ['--appimage-extract-and-run', '--test']
    })
  })
  it('retains portable executable', () => {
    Object.assign(platform, { isLinux: false, isWin: true, isPortable: true })
    vi.stubEnv('PORTABLE_EXECUTABLE_FILE', 'test.exe')
    Application.getInstance().relaunch()
    expect(app.relaunch).toHaveBeenCalledWith({ execPath: 'test.exe', args: [] })
  })
})
