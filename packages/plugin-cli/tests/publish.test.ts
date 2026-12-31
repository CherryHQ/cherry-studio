import type * as childProcess from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished, vi } from 'vitest'

import { communityPolicy, packageDirectory } from '../src/archive'
import { initProject } from '../src/init'
import { publishPackage } from '../src/publish'

const npm = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  execFileSync: npm
}))

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cherry-release-'))
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  npm.mockReset()
  onTestFinished(() => {
    vi.unstubAllGlobals()
    rmSync(root, { recursive: true, force: true })
  })
  initProject(root, { name: 'alice.notes' })
  const fail = 'throw Error("do not load author code")'
  const scripts = Object.fromEntries(
    ['prepublishOnly', 'prepack', 'prepare', 'publish', 'postpublish'].map((k) => [k, 'exit 42'])
  )
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'private-source', private: true, scripts }))
  writeFileSync(join(root, 'vite.config.ts'), fail)
  const build = join(root, 'dist')
  mkdirSync(join(build, 'com.cherryai.studio/server'), { recursive: true })
  writeFileSync(join(build, 'com.cherryai.studio/server/index.mjs'), fail + ';export default {}')
  const manifest = join(root, 'plugin.json')
  writeFileSync(join(build, 'plugin.json'), readFileSync(manifest))
  const {
    path,
    integrity,
    package: name,
    version
  } = await packageDirectory(build, join(root, 'notes.tgz'), communityPolicy)
  const published = (digest = integrity) => Response.json({ name, version, dist: { integrity: digest } })
  return { root, manifest, path, integrity, published, request }
}

it('validates both histories, the exact manifest and the retained digest before contacting npm', async () => {
  const { root, path, integrity, manifest, request } = await fixture()
  await expect(publishPackage(root, path, { dryRun: true, integrity })).resolves.toMatchObject({
    status: 'dry-run',
    package: '@alice/cherry-plugin-notes',
    version: '1.0.0',
    integrity
  })
  await expect(publishPackage(root, path, { integrity: integrity + 'x' })).rejects.toThrow('integrity')
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('alice.notes', 'bob.notes'))
  await expect(publishPackage(root, path, {})).rejects.toThrow('plugin.json')
  writeFileSync(join(root, 'CHANGELOG.zh.md'), '## 0.9.0\n\n旧版\n')
  await expect(publishPackage(root, path, {})).rejects.toThrow('CHANGELOG.zh.md')
  expect(request).not.toHaveBeenCalled()
  expect(npm).not.toHaveBeenCalled()
})

it('sends a snapshot of the approved bytes from outside the source workspace, with scripts disabled and no readback', async () => {
  const { root, path, request, integrity } = await fixture()
  const original = readFileSync(path)
  request.mockImplementationOnce(async () => {
    writeFileSync(path, 'changed after verification')
    return new Response(null, { status: 404 })
  })
  let sent: Buffer | undefined
  npm.mockImplementationOnce((_bin, args, { cwd }) => {
    expect(cwd).not.toBe(root)
    expect(existsSync(join(cwd, 'package.json'))).toBe(false)
    expect(args).toEqual(expect.arrayContaining(['publish', '--ignore-scripts', '--access', 'public']))
    sent = readFileSync(join(cwd, args[args.indexOf('publish') + 1]))
  })
  await expect(publishPackage(root, path, { integrity })).resolves.toMatchObject({ status: 'published', integrity })
  expect(sent).toEqual(original)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][0]).toBe('https://registry.npmjs.org/@alice%2fcherry-plugin-notes/1.0.0')
  expect(npm).toHaveBeenCalledTimes(1)
})

it('recovers an interrupted upload by exact version and keeps the archive without a second upload', async () => {
  const { root, path, request, published, integrity } = await fixture()
  const bytes = readFileSync(path)
  request.mockResolvedValueOnce(new Response(null, { status: 404 }))
  npm.mockImplementationOnce(() => {
    throw new Error('response lost')
  })
  await expect(publishPackage(root, path, { integrity })).rejects.toThrow('--retry')
  expect(readFileSync(path)).toEqual(bytes)
  request.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(published())
  await expect(publishPackage(root, path, { retry: true, integrity })).rejects.toThrow(/pending/i)
  await expect(publishPackage(root, path, { retry: true, integrity })).resolves.toMatchObject({
    status: 'already-published'
  })
  expect(npm).toHaveBeenCalledTimes(1)
})

it('stops on conflicting bytes, substituted identities, malformed metadata and uncertain network responses', async () => {
  const { root, path, request, published } = await fixture()
  request.mockResolvedValueOnce(published('sha512-' + Buffer.alloc(64).toString('base64')))
  await expect(publishPackage(root, path, {})).rejects.toThrow('new version')
  request
    .mockResolvedValueOnce(Response.json({ name: '@bob/different', version: '1.0.0', dist: { integrity: 'other' } }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new Error('offline'))
  for (let i = 0; i < 4; i++) await expect(publishPackage(root, path, {})).rejects.toThrow(/pending/i)
  expect(npm).not.toHaveBeenCalled()
})
