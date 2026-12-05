import type * as childProcess from 'node:child_process'
import { execFile } from 'node:child_process'

import * as fs from 'fs-extra'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'

import { OvmsManager, parseNumericLines, parseOvmsProcessLines } from '../OvmsManager'

const execFileMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return {
    ...actual,
    execFile: execFileMock
  }
})

vi.mock('@application', () => ({
  application: {
    getPath: vi.fn((key: string) => `C:\\mock\\${key}`)
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    })
  }
}))

vi.mock('fs-extra', () => ({
  pathExists: vi.fn()
}))

describe('OvmsManager PowerShell parsers', () => {
  it('parses numeric PID lines and ignores blank or non-numeric lines', () => {
    expect(parseNumericLines('')).toEqual([])
    expect(parseNumericLines('\r\n 104 \r\n\r\n 208 \n abc \n 0 \n -5 \n')).toEqual([104, 208])
  })

  it('parses Id|Path process lines including paths with spaces', () => {
    expect(parseOvmsProcessLines('')).toEqual([])
    expect(
      parseOvmsProcessLines(
        ['42|C:\\Program Files\\OVMS\\ovms.exe', 'badline', '99|', '108|C:\\ovms\\ovms.exe'].join('\r\n')
      )
    ).toEqual([
      { id: 42, path: 'C:\\Program Files\\OVMS\\ovms.exe' },
      { id: 99, path: '' },
      { id: 108, path: 'C:\\ovms\\ovms.exe' }
    ])
  })
})

describe('OvmsManager', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    execFileMock.mockImplementation((_cmd, _args, callback) => {
      callback(null, { stdout: '', stderr: '' })
    })
  })

  it('queries OVMS status and initializes without ConvertTo-Json (PS 2.0 compatible)', async () => {
    vi.mocked(fs.pathExists).mockResolvedValue(true as never)
    execFileMock.mockImplementation((_cmd, _args, callback) => {
      callback(null, {
        stdout: '512|\r\n734|C:\\Users\\demo\\ovms\\ovms.exe\r\n',
        stderr: ''
      })
    })

    const manager = new OvmsManager()
    await expect(manager.getOvmsStatus()).resolves.toBe('running')
    await expect(manager.initializeOvms()).resolves.toBe(true)

    for (const [, args] of execFileMock.mock.calls) {
      const command = (args as string[]).join(' ')
      expect(command).not.toContain('ConvertTo-Json')
    }
  })

  it('stops child and parent processes cleanly without ConvertTo-Json', async () => {
    execFileMock.mockImplementation((_cmd, args, callback) => {
      const command = (args as string[]).join(' ')
      if (command.includes('Get-Process -Name "ovdnd"')) {
        callback(null, { stdout: '888|C:\\ovms\\ovdnd.exe\r\n', stderr: '' })
        return
      }
      if (command.includes('ParentProcessId=888')) {
        callback(null, { stdout: '999\r\n', stderr: '' })
        return
      }
      if (command.includes('Get-Process -Id 888')) {
        const stopCalled = execFileMock.mock.calls.some(([, prevArgs]) =>
          (prevArgs as string[]).join(' ').includes('Stop-Process -Id 888')
        )
        callback(null, { stdout: stopCalled ? '' : '888\r\n', stderr: '' })
        return
      }
      if (command.includes('Get-Process -Id 999')) {
        const stopCalled = execFileMock.mock.calls.some(([, prevArgs]) =>
          (prevArgs as string[]).join(' ').includes('Stop-Process -Id 999')
        )
        callback(null, { stdout: stopCalled ? '' : '999\r\n', stderr: '' })
        return
      }
      callback(null, { stdout: '', stderr: '' })
    })

    const manager = new OvmsManager()
    await expect(manager.stopAddModel()).resolves.toEqual({
      success: true,
      message: 'Model download process stopped successfully'
    })
    await vi.waitFor(() => {
      const commands = execFileMock.mock.calls.map(([, args]) => (args as string[]).join(' '))
      expect(commands.some((cmd) => cmd.includes('Stop-Process -Id 999'))).toBe(true)
      expect(commands.some((cmd) => cmd.includes('Stop-Process -Id 888'))).toBe(true)
      expect(commands.every((cmd) => !cmd.includes('ConvertTo-Json'))).toBe(true)
    })
    expect(vi.mocked(execFile)).toHaveBeenCalled()
  })
})
