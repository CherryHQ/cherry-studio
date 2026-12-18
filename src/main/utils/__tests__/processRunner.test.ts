import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

vi.mock('@main/utils/shellEnv', () => ({ getShellEnv: vi.fn() }))

import { waitForProcessExit } from '../processRunner'

describe('waitForProcessExit', () => {
  it('resolves when exit precedes stdio close', async () => {
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess
    const exited = waitForProcessExit(child, 1000)

    child.emit('exit', 0, null)

    await expect(exited).resolves.toBe(true)
  })

  it('resolves immediately for an already-exited child', async () => {
    const child = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null }) as unknown as ChildProcess

    await expect(waitForProcessExit(child, 1000)).resolves.toBe(true)
  })
})
