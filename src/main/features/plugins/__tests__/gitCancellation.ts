import * as fs from 'node:fs'
import { createServer } from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

import { expect, vi } from 'vitest'

import * as proxyEnv from '@main/services/proxy/proxyEnv'
import * as shellEnv from '@main/utils/shellEnv'

import { fetchViaGitClone } from '../package/sourceFetcher'

export async function expectGitHttpCancellation(tempRoot: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(all|http|https|no)_proxy$/i.test(key)) env[key] = value
  }
  vi.spyOn(shellEnv, 'getShellEnv').mockResolvedValue({
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    ...extraEnv
  })
  vi.spyOn(proxyEnv, 'getProxyEnvironment').mockReturnValue({})
  const started = Promise.withResolvers<void>()
  const disconnected = vi.fn()
  const server = createServer((request, response) => {
    if (request.url?.split('?')[0] !== '/repo.git/info/refs') {
      response.writeHead(404).end()
      return
    }
    const timeout = setTimeout(() => response.end(), 4000)
    response.on('close', () => {
      clearTimeout(timeout)
      disconnected(response.writableEnded)
    })
    started.resolve()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const controller = new AbortController()
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing HTTP address')
    const url = `http://127.0.0.1:${address.port}/repo.git`
    const result = fetchViaGitClone(url, undefined, path.join(tempRoot, 'clone'), controller.signal)
    await Promise.race([started.promise, result])
    const rejected = vi.fn()
    const settled = result.catch(rejected)
    controller.abort()
    try {
      await vi.waitFor(
        () => {
          expect(disconnected).toHaveBeenCalledWith(false)
          expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/cancel/i) }))
        },
        { timeout: 3000 }
      )
    } finally {
      server.closeAllConnections()
      await settled
    }
    expect(fs.readdirSync(tempRoot).filter((name) => name.startsWith('repo-'))).toEqual([])
  } finally {
    server.close()
  }
}
