import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { crushTarget, downloadCrush } from '../src/crush/download'

const roots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createArchive(root: string): { file: string; bytes: Buffer; sha256: string } {
  const source = join(root, 'crush')
  writeFileSync(source, '#!/bin/sh\necho crush\n', { mode: 0o755 })
  const file = 'crush_test_Linux_x86_64.tar.gz'
  const archive = join(root, file)
  execFileSync('tar', ['-czf', archive, '-C', root, 'crush'], { stdio: 'ignore' })
  const bytes = readFileSync(archive)
  return { file, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

async function serve(bytes: Buffer, file: string): Promise<{ baseUrl: string; requests: () => number }> {
  let count = 0
  const server = createServer((request, response) => {
    count++
    if (request.url === `/${file}`) {
      response.writeHead(200, { 'content-type': 'application/gzip' })
      response.end(bytes)
      return
    }
    response.writeHead(404)
    response.end()
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server did not bind a port')
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests: () => count }
}

describe('downloadCrush', () => {
  it('downloads, verifies, extracts, and reuses a verified binary', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-crush-'))
    roots.push(root)
    const archiveRoot = join(root, 'archive')
    mkdirSync(archiveRoot)
    const { file, bytes, sha256 } = createArchive(archiveRoot)
    const { baseUrl, requests } = await serve(bytes, file)
    const targetDir = join(root, 'downloads')

    const first = await downloadCrush({
      targetDir,
      platform: 'linux',
      arch: 'x64',
      asset: { file, sha256 },
      baseUrl
    })
    expect(first).toBe(join(targetDir, '0.104.0-linux-x64', 'crush'))
    expect(readFileSync(first, 'utf8')).toBe('#!/bin/sh\necho crush\n')
    expect(requests()).toBe(1)

    const second = await downloadCrush({
      targetDir,
      platform: 'linux',
      arch: 'x64',
      asset: { file, sha256 },
      baseUrl
    })
    expect(second).toBe(first)
    expect(requests()).toBe(1)
  })

  it('rejects an archive whose checksum does not match the pinned value', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-crush-'))
    roots.push(root)
    const archiveRoot = join(root, 'archive')
    mkdirSync(archiveRoot)
    const { file, bytes } = createArchive(archiveRoot)
    const { baseUrl } = await serve(bytes, file)
    const targetDir = join(root, 'downloads')

    await expect(
      downloadCrush({
        targetDir,
        platform: 'linux',
        arch: 'x64',
        asset: { file, sha256: '0'.repeat(64) },
        baseUrl
      })
    ).rejects.toThrow('Crush checksum mismatch')
    expect(existsSync(join(targetDir, '0.104.0-linux-x64', 'crush'))).toBe(false)
  })

  it('rejects unsupported targets instead of guessing an asset', () => {
    expect(() => crushTarget('freebsd', 'x64')).toThrow('Unsupported platform')
    expect(() => crushTarget('darwin', 'ia32')).toThrow('Unsupported architecture')
  })
})
