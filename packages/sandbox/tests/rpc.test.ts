import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { prepareRpc } from '../examples/runtime.mjs'
import { SandboxManager } from '../src/host/SandboxManager.js'
import { nativeTestsEnabled, spec, readAll } from './fixtures.js'

describe.skipIf(!nativeTestsEnabled)('MXC stdio RPC', () => {
  const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
  const guests: ReturnType<typeof prepareRpc>[] = []
  afterEach(() => {
    for (const guest of guests.splice(0)) guest.cleanup()
  })
  function request(python = false) {
    const guest = prepareRpc(root, python)
    guests.push(guest)
    guest.spec.ownerId = 'test'
    return guest.spec
  }

  it('decodes multiple JSON-RPC frames received in one stdout chunk', async () => {
    const manager = new SandboxManager()
    const value = request()
    copyFileSync(join(root, 'tests/fixtures/coalescedRpc.mjs'), join(value.command.cwd, 'examples/coalescedRpc.mjs'))
    value.command.args = [...value.command.args.slice(0, -1), join(value.command.cwd, 'examples/coalescedRpc.mjs')]
    const instance = manager.start(value, { rpc: { configure() {}, authorize: async () => false } })
    const errors = readAll(instance.stderr)
    try {
      await instance.ready
      await expect(instance.rpc.request('fixture.coalesced', {})).resolves.toEqual({ value: 41 })
    } finally {
      await manager.dispose()
      await errors
    }
  })

  it('does not execute a target if host RPC registration fails', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-rpc-setup-')))
    const marker = join(root, 'executed')
    const manager = new SandboxManager()
    try {
      const requestSpec = spec(process.execPath, [
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], "executed")',
        marker
      ])
      requestSpec.filesystem.write = [root]
      const instance = manager.start(
        { ...requestSpec, channel: 'stdio' },
        {
          rpc: {
            authorize: async () => true,
            configure() {
              throw new Error('Registration failed')
            }
          }
        }
      )
      await expect(instance.ready).rejects.toThrow('Registration failed')
      await manager.dispose()
      expect(existsSync(marker)).toBe(false)
      expect(await manager.dispose()).toEqual([])
    } finally {
      await manager.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([false, true])('runs a request with a guest-to-host callback (python=%s)', async (python) => {
    const manager = new SandboxManager()
    const authorized: string[] = []
    try {
      const instance = manager.start(request(python), {
        rpc: {
          authorize: async (context) => {
            authorized.push(context.instanceId)
            return context.ownerId === 'test' && context.method === 'example.double'
          },
          configure(peer) {
            peer.handle('example.double', async ({ value }) => {
              if (typeof value !== 'number') throw new Error('Invalid value')
              return { value: value * 2 }
            })
          }
        }
      })
      const errors = readAll(instance.stderr)
      await expect(instance.rpc.request('example.compute', { value: 20 })).rejects.toThrow('not ready')
      await instance.ready
      expect(instance.stdin).toBeNull()
      expect(instance.stdout).toBeNull()
      await expect(instance.rpc.request('example.compute', { value: 20 })).resolves.toEqual({ value: 41 })
      expect(authorized).toEqual([instance.id])
      expect(await instance.stop()).toMatchObject({ tree: 'unverified', cleanup: 'complete' })
      await errors
      await expect(instance.rpc.request('example.compute', { value: 20 })).rejects.toThrow('disconnected')
    } finally {
      await manager.dispose()
    }
  })

  it('rejects an unauthorized callback without invoking the host handler; timed-out requests do not block later work', async () => {
    const manager = new SandboxManager()
    let secretReads = 0
    const instance = manager.start(request(), {
      rpc: {
        authorize: async ({ method }) => method === 'example.double',
        configure(peer) {
          peer.handle('example.secret', async () => {
            secretReads++
            return 'secret'
          })
          peer.handle('example.double', async ({ value }) => ({ value: Number(value) * 2 }))
        }
      }
    })
    const errors = readAll(instance.stderr)
    try {
      await instance.ready
      await expect(instance.rpc.request('example.forbidden', {})).rejects.toThrow('Access denied')
      expect(secretReads).toBe(0)
      await expect(instance.rpc.request('example.wait', {}, { timeoutMs: 100 })).rejects.toThrow('timed out')
      await expect(instance.rpc.request('example.compute', { value: 20 })).resolves.toEqual({ value: 41 })
    } finally {
      await manager.dispose()
      await errors
    }
  })

  it('streams more than 1.5 MiB over stdio RPC without hitting the 64 KiB outputBytes limit', async () => {
    const manager = new SandboxManager()
    const value = request()
    value.limits.outputBytes = 65536
    const scriptPath = join(value.command.cwd, 'examples/streamGuest.mjs')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(
      scriptPath,
      `import { connectSandboxRpc } from '@cherrystudio/sandbox/rpc'
void connectSandboxRpc((peer) => {
  peer.handleStream('stream.bytes', async ({ chunks, size }, sink) => {
    const payload = 'a'.repeat(Number(size))
    for (let i = 0; i < Number(chunks); i++) {
      await sink.push({ i, payload })
    }
    return { sent: Number(chunks) }
  })
})
`
    )
    value.command.args = [...value.command.args.slice(0, -1), scriptPath]
    const instance = manager.start(value, {
      rpc: {
        configure() {},
        authorize: async () => false
      }
    })
    const errors = readAll(instance.stderr)
    try {
      await instance.ready
      const stream = instance.rpc.requestStream('stream.bytes', { chunks: 48, size: 32768 }, { creditWindow: 8 })
      let totalChars = 0
      let count = 0
      for await (const chunk of stream) {
        count++
        totalChars += String((chunk as { payload: string }).payload).length
      }
      expect(count).toBe(48)
      expect(totalChars).toBe(48 * 32768)
      expect(await stream.done).toEqual({ sent: 48 })
      const completion = await instance.stop()
      expect(completion).toMatchObject({ target: { status: 'exited', exitCode: 0 }, cleanup: 'complete' })
    } finally {
      await manager.dispose()
      await errors
    }
  })

  it('fails instance.ready with START_TIMEOUT when a stdio guest never completes sandbox.hello/sandbox.ready', async () => {
    const manager = new SandboxManager()
    const value = request()
    value.limits.startupTimeoutMs = 400
    value.command.args = ['-e', 'setInterval(() => {}, 1000)']
    const instance = manager.start(value, {
      rpc: {
        configure() {},
        authorize: async () => false
      }
    })
    const errors = readAll(instance.stderr)
    try {
      await expect(instance.ready).rejects.toMatchObject({ code: 'START_TIMEOUT' })
      const completion = await instance.completion
      expect(completion.reason).toBe('startup-error')
    } finally {
      await manager.dispose()
      await errors
    }
  })
})
