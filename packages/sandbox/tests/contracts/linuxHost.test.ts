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
