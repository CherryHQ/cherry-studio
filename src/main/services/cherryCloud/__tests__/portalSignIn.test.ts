import type { CherryAccountOptions, RegionRegistration } from '@cherryinternal/accounts-portal/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createCherryAccount: vi.fn((options: unknown) => options),
  netFetch: vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>(async () => new Response(null))
}))

vi.mock('@cherryinternal/accounts-portal/client', () => ({
  createCherryAccount: mocks.createCherryAccount
}))

vi.mock('electron', () => ({
  app: { getVersion: () => 'v2.1.0' },
  net: { fetch: mocks.netFetch }
}))

import { createPortalSignIn } from '../portalSignIn'

function accountOptions(): CherryAccountOptions {
  const options = mocks.createCherryAccount.mock.calls.at(-1)?.[0]
  if (!options) throw new Error('Expected an accounts-portal sign-in')
  return options as CherryAccountOptions
}

function registration(redirectUri: string): RegionRegistration {
  return {
    region: 'GLOBAL',
    endpoints: { portalUrl: 'https://accounts.example.test', issuer: 'https://accounts.example.test' },
    clientId: 'community-desktop',
    redirectUri,
    scopes: ['openid']
  }
}

function redirectFor(redirectUri: string): string {
  const option = accountOptions().redirectUri
  if (typeof option !== 'function') throw new Error('Expected a per-region redirect')
  return option(registration(redirectUri))
}

describe('createPortalSignIn', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('signs in as the community desktop with the official config-service by default', () => {
    vi.stubEnv('MAIN_VITE_CHERRY_CONFIG_ORIGIN', '')
    createPortalSignIn(49152, new AbortController().signal)

    expect(accountOptions()).toMatchObject({ client: 'community_desktop', appVersion: '2.1.0' })
    expect(accountOptions()).not.toHaveProperty('configOrigin')
  })

  it('uses the configured config-service', () => {
    vi.stubEnv('MAIN_VITE_CHERRY_CONFIG_ORIGIN', ' https://config.example.test ')
    createPortalSignIn(49152, new AbortController().signal)

    expect(accountOptions().configOrigin).toBe('https://config.example.test')
  })

  it('returns to the registered loopback callback on the port this login listens on', () => {
    createPortalSignIn(49152, new AbortController().signal)

    expect(redirectFor('http://127.0.0.1/cloud-auth/callback')).toBe('http://127.0.0.1:49152/cloud-auth/callback')
  })

  it.each([
    ['a remote host', 'http://desktop.example.test/cloud-auth/callback'],
    ['a host name for the loopback address', 'http://localhost/cloud-auth/callback'],
    ['HTTPS', 'https://127.0.0.1/cloud-auth/callback'],
    ['another path', 'http://127.0.0.1/oauth/callback']
  ])('refuses a region whose registered callback is %s', (_label, redirectUri) => {
    createPortalSignIn(49152, new AbortController().signal)

    expect(() => redirectFor(redirectUri)).toThrow('not registered')
  })

  it('bounds every sign-in request and keeps the SDK able to cancel it', async () => {
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    createPortalSignIn(49152, new AbortController().signal)
    const cancellable = new AbortController()

    const fetch = accountOptions().fetch
    await fetch?.('https://accounts.example.test/oauth/v2/token', { method: 'POST', signal: cancellable.signal })
    await fetch?.('https://cloud.example.test/accounts-portal/v1/enter', { method: 'POST' })
    const [withSdkSignal, withoutSdkSignal] = mocks.netFetch.mock.calls.map(([, init]) => init?.signal)

    expect(timeout).toHaveBeenCalledWith(30_000)
    cancellable.abort()
    expect(withSdkSignal?.aborted).toBe(true)
    expect(withoutSdkSignal?.aborted).toBe(false)
    deadline.abort()
    expect(withoutSdkSignal?.aborted).toBe(true)
  })
})
