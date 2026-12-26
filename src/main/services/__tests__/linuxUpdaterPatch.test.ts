import { createRequire } from 'node:module'

import { afterEach, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { DebUpdater } = require('electron-updater/out/DebUpdater.js')
const childProcess = require('node:child_process')

afterEach(() => vi.restoreAllMocks())

function install(status: number | null, stderr: string, signal: string | null = null) {
  const spawn = vi
    .spyOn(childProcess, 'spawnSync')
    .mockReturnValue({ status: 0, stdout: '', stderr: '' })
    .mockReturnValueOnce({ status, signal, stdout: '', stderr })
  const dispatchError = vi.fn()
  const relaunch = vi.fn()
  // Exercise the installed updater chain without Electron or a real package manager.
  const updater = Object.assign(Object.create(DebUpdater.prototype), {
    app: { name: 'Cherry Studio', relaunch: vi.fn() },
    downloadedUpdateHelper: { file: '/tmp/update.deb' },
    _logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    dispatchError,
    hasCommand: () => true,
    isRunningAsRoot: () => false,
    determineSudoCommand: () => 'pkexec'
  })
  updater.setRelaunchHandler?.(relaunch)
  const installed = updater.doInstall({ isForceRunAfter: true })
  return { installed, spawn, dispatchError, relaunch }
}

it.each([
  [126, 'Authorization cancelled', null],
  [127, 'pkexec must be setuid root', null],
  [1, 'dpkg: error: frontend lock is locked', null],
  [null, '', 'SIGTERM']
] as const)('reports %s %s %s without repair or relaunch', (status, stderr, signal) => {
  const { installed, spawn, dispatchError, relaunch } = install(status, stderr, signal)
  expect(installed).toBe(false)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(dispatchError).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining(signal ? 'signal SIGTERM' : `code ${status}: ${stderr}`)
    })
  )
  expect(relaunch).not.toHaveBeenCalled()
})

it('sets the dpkg locale inside pkexec and repairs missing dependencies before relaunch', () => {
  const { installed, spawn, relaunch } = install(1, 'dpkg: dependency problems prevent configuration of cherry-studio:')
  expect(spawn.mock.calls[0][0]).toBe('pkexec')
  expect(spawn.mock.calls[0][1]).toContain("'env LC_ALL=C dpkg -i /tmp/update.deb'")
  expect(spawn.mock.calls[1][1]).toContain("'apt-get install -f -y'")
  expect(installed).toBe(true)
  expect(relaunch).toHaveBeenCalledTimes(1)
})

it('uses the registered relaunch handler once after successful installation', () => {
  const { installed, spawn, relaunch } = install(0, '')
  expect(installed).toBe(true)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(relaunch).toHaveBeenCalledTimes(1)
})
