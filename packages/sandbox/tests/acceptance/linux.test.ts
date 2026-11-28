import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname } from 'node:path'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { SandboxManager } from '../../src/host/SandboxManager.js'
import { readAll, spec } from '../fixtures.js'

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
