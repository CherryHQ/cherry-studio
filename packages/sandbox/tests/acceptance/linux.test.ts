import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { SandboxManager } from '../../src/host/SandboxManager.js'
import { readAll, spec } from '../fixtures.js'

// oxlint-disable-next-line native-platform/explicit-tags -- The Sandbox suite has a dedicated test entry point.
it.skipIf(process.platform !== 'linux')('denies access to a reachable host loopback listener', async () => {
  const server = createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener')
  const connect = `
    const net = require('node:net');
    const socket = net.connect(${address.port}, '127.0.0.1');
    socket.on('connect', () => { process.stdout.write('CONNECTED'); socket.end(); });
    socket.on('error', error => {
      if (['ECONNREFUSED', 'ENETUNREACH', 'EACCES', 'EPERM'].includes(error.code)) process.stdout.write('BLOCKED');
      else { process.stderr.write(String(error)); process.exitCode = 1; }
    });
  `
  const manager = new SandboxManager()
  try {
    const control = await promisify(execFile)(process.execPath, ['-e', connect], { timeout: 3000 })
    expect(control.stdout).toBe('CONNECTED')
    const request = spec(realpathSync(process.execPath), ['-e', connect])
    request.filesystem.read = [dirname(request.command.executable)]
    const instance = manager.start(request)
    await instance.ready
    expect(await readAll(instance.stdout)).toBe('BLOCKED')
    expect((await instance.completion).target).toMatchObject({ status: 'exited', exitCode: 0 })
  } finally {
    await manager.dispose()
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})

// oxlint-disable-next-line native-platform/explicit-tags -- The Sandbox suite has a dedicated test entry point.
it.skipIf(process.platform !== 'linux').each(['executable', 'cwd'] as const)(
  'launches a direct API request through a symlinked %s without granting its parent',
  async (kind) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-api-alias-')))
    const manager = new SandboxManager()
    try {
      const target = join(root, 'target')
      const alias = join(root, kind === 'executable' ? 'printf' : 'alias')
      mkdirSync(target)
      const request = spec()
      if (kind === 'executable') {
        symlinkSync(realpathSync('/usr/bin/printf'), alias)
        request.command.executable = alias
        request.command.args = ['%s', 'alias-executable']
      } else {
        symlinkSync(target, alias)
        request.command.executable = realpathSync('/usr/bin/pwd')
        request.command.args = ['-P']
        request.command.cwd = alias
        request.filesystem.read = [alias]
      }
      const expected = kind === 'executable' ? 'alias-executable' : `${target}\n`
      const control = await promisify(execFile)(request.command.executable, request.command.args, {
        cwd: request.command.cwd,
        env: request.command.env,
        timeout: 3000
      })
      expect(control.stdout).toBe(expected)
      const instance = manager.start(request)
      const errors = readAll(instance.stderr)
      await instance.ready
      const stdout = await readAll(instance.stdout)
      expect(await instance.completion, await errors).toMatchObject({
        reason: 'exited',
        target: { status: 'exited', exitCode: 0 },
        cleanup: 'complete'
      })
      expect(stdout).toBe(expected)
    } finally {
      await manager.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  }
)
