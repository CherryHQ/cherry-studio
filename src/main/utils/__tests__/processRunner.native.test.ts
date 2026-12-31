import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

vi.mock('@main/utils/shellEnv', () => ({ getShellEnv: vi.fn() }))

import { executeCommand, terminateProcessTree } from '../processRunner'

const printStdout = ['-e', "process.stdout.write('command output')"]

describe('executeCommand', () => {
  it('returns stdout when capture is omitted', async () => {
    await expect(executeCommand(process.execPath, printStdout, { env: process.env })).resolves.toBe('command output')
  })

  it('spawns cleanly when options.env contains embedded NUL bytes', async () => {
    const poisonedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CHERRY_TEST_NUL: 'before\0after',
      'CHERRY_BAD\0KEY': 'dropped'
    }
    await expect(
      executeCommand(process.execPath, ['-e', 'process.stdout.write(process.env.CHERRY_TEST_NUL ?? "")'], {
        env: poisonedEnv
      })
    ).resolves.toBe('beforeafter')
  })

  it('can include status written to stderr without changing default stdout capture', async () => {
    const args = ['-e', "process.stderr.write('account status')"]
    await expect(executeCommand(process.execPath, args, { env: process.env, includeStderr: true })).resolves.toContain(
      'account status'
    )
    await expect(executeCommand(process.execPath, args, { env: process.env })).resolves.toBe('')
  })

  it('decodes a UTF-8 character whose bytes arrive in separate chunks', async () => {
    const writeSplit = (stream: string) =>
      `const b = Buffer.from('中'); process.${stream}.write(b.subarray(0, 2), () => setTimeout(() => process.${stream}.write(b.subarray(2)), 50))`
    await expect(executeCommand(process.execPath, ['-e', writeSplit('stdout')], { env: process.env })).resolves.toBe(
      '中'
    )
    await expect(
      executeCommand(process.execPath, ['-e', writeSplit('stderr')], { env: process.env, includeStderr: true })
    ).resolves.toBe('中')
  })

  it('discards stdout when capture is explicitly disabled', async () => {
    await expect(executeCommand(process.execPath, printStdout, { capture: false, env: process.env })).resolves.toBe('')
  })

  it('terminates a command whose captured stdout exceeds the configured limit', async () => {
    await expect(
      executeCommand(process.execPath, ['-e', "process.stdout.write('x'.repeat(64))"], {
        capture: true,
        env: process.env,
        maxOutputBytes: 16
      })
    ).rejects.toThrow('output exceeded 16 bytes')
  })
})

describe('terminateProcessTree', () => {
  it.skipIf(process.platform === 'win32')(
    'ignores a reclaimed process group only after the owned child has exited',
    { tags: ['native/macos'] },
    async () => {
      const error = Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw error
      })
      try {
        const child = Object.assign(new EventEmitter(), {
          pid: 12345,
          exitCode: 0,
          signalCode: null
        }) as ChildProcess
        await expect(terminateProcessTree(child, false, 'test')).resolves.toBeUndefined()
        Object.assign(child, { exitCode: null })
        await expect(terminateProcessTree(child, false, 'test')).rejects.toBe(error)
      } finally {
        kill.mockRestore()
      }
    }
  )
})
