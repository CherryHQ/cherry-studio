import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import { MxcBackend } from '../../src/backends/mxc/MxcBackend.js'
import { compilePolicy } from '../../src/backends/mxc/policy.js'
import { spec } from '../fixtures.js'

vi.mock('@microsoft/mxc-sdk/v1', () => ({
  getAvailableBackends: () => [],
  probe: () => {
    throw new Error('Linux must use backend discovery')
  }
}))
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
afterEach(() => Object.defineProperty(process, 'platform', platform))

it('selects Bubblewrap with deny networking and preserves direct filesystem grants', () => {
  const request = spec()
  request.filesystem.write = [request.command.cwd]
  Object.defineProperty(process, 'platform', { value: 'linux' })
  const { request: policy, effectivePolicy } = compilePolicy(request)
  expect(policy.containment).toEqual({ type: 'bubblewrap' })
  expect(policy.network).toEqual({ egress: { default: 'deny' }, ingress: { default: 'deny' } })
  expect(policy.filesystem?.readwritePaths).toEqual([request.command.cwd])
  expect(effectivePolicy.network).toEqual({ mode: 'deny' })
})

it('refuses startup when Bubblewrap is unavailable instead of selecting a weaker backend', async () => {
  const request = spec()
  Object.defineProperty(process, 'platform', { value: 'linux' })
  const backend = new MxcBackend()
  const assessment = await backend.probe(request)
  expect(backend.id).toBe('mxc-bubblewrap')
  expect(assessment.status).toBe('unavailable')
  expect(assessment.checks[0].reason).toContain('install bubblewrap')
  await expect(backend.launch('missing-bwrap', request).started).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE' })
})

it('rejects proxy networking until Linux proxy enforcement is integrated', () => {
  const request = spec()
  Object.defineProperty(process, 'platform', { value: 'linux' })
  expect(() =>
    compilePolicy({ ...request, network: { mode: 'proxy', targets: [{ host: 'example.com', port: 443 }] } })
  ).toThrowError(expect.objectContaining({ code: 'POLICY_UNSUPPORTED' }))
})

// oxlint-disable-next-line native-platform/explicit-tags -- The Sandbox suite has a dedicated test entry point.
it.skipIf(process.platform === 'win32')('preserves Linux mount aliases while reporting canonical policy paths', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-policy-alias-')))
  try {
    const target = join(root, 'target')
    const alias = join(root, 'alias')
    const executable = join(root, 'command')
    const actualExecutable = realpathSync('/usr/bin/true')
    mkdirSync(target)
    writeFileSync(join(target, 'secret'), 'private')
    writeFileSync(join(target, 'readonly'), 'read-only')
    symlinkSync(target, alias)
    symlinkSync(actualExecutable, executable)
    const request = spec(executable)
    request.command.executable = executable
    request.command.cwd = alias
    request.filesystem = {
      read: [alias],
      write: [alias],
      denyRead: [join(alias, 'secret')],
      denyWrite: [join(alias, 'readonly')]
    }
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const { request: policy, effectivePolicy } = compilePolicy(request)
    expect(policy.command).toBe(`exec '${executable}'`)
    expect(policy.workingDirectory).toBe(alias)
    expect(policy.filesystem).toEqual({
      readonlyPaths: [executable, alias, join(alias, 'readonly')],
      readwritePaths: [alias],
      deniedPaths: [join(alias, 'secret')]
    })
    expect(effectivePolicy.filesystem).toEqual({
      read: [target],
      write: [target],
      denyRead: [join(target, 'secret')],
      denyWrite: [join(target, 'readonly')]
    })
    request.filesystem.denyWrite = [target]
    expect(compilePolicy(request).request.filesystem?.readwritePaths).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
