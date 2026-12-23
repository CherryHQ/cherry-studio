import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { ExperimentTransport } from '@cherrystudio/analytics-client'
import { experimentBucket } from '@cherrystudio/analytics-client/node'
import { BaseService } from '@main/core/lifecycle'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { AnalyticsService } from '../analytics/AnalyticsService'
import { createExperimentOptions } from '../analytics/config'
import { OnboardingLoginExperiment } from '../analytics/experiments/OnboardingLoginExperiment'
import { desktopRegionService } from '../DesktopRegionService'

const ctx = vi.hoisted(() => ({
  client: '550e8400-e29b-41d4-a716-446655440000',
  file: '',
  fresh: true,
  attribution: false,
  collectionEnabled: true,
  consent: false
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const mocked = mockApplicationFactory({
    PreferenceService: {
      subscribeChange: () => () => {},
      get: (k: string) =>
        ({
          'app.privacy.policy_version': ctx.consent ? LATEST_PRIVACY_POLICY_VERSION : '',
          'app.privacy.data_collection.enabled': ctx.collectionEnabled,
          'app.user.id': ctx.client,
          'app.onboarding.provider_setup.status': 'pending'
        })[k]
    },
    DbService: {
      get createdProfile() {
        return ctx.fresh
      }
    }
  })
  mocked.application.getPath.mockImplementation(() => ctx.file)
  return mocked
})
vi.mock('../DesktopRegionService', () => ({ desktopRegionService: { getEdition: vi.fn(() => 'cn') } }))
vi.mock('@main/utils/systemInfo', () => ({ getClientId: () => ctx.client, generateUserAgent: () => 'test' }))
const remote = { experiment: 'login-ab-v1', revision: 4, enrollment_bps: 7000, state: 'running' }
const server = vi.fn(async (url: string, init: RequestInit) => {
  if (url.endsWith('/api/configs?product=community')) {
    return Response.json({
      configs: {
        theme: 'auto',
        experiments: { 'cherrystudio.onboarding-login': { ...remote, variants: { A: 5000, B: 5000 } } }
      }
    })
  }
  const data = JSON.parse(String(init.body))
  if (data.check_only && url.includes('/api/experiments/decide?')) return Response.json(remote)
  if (url.endsWith('/api/experiments/decide')) {
    const serve =
      remote.state !== 'rollback' &&
      remote.experiment === 'login-ab-v1' &&
      experimentBucket(remote.experiment, 'arm', ctx.client) >= 5000
        ? 'B'
        : 'A'
    return Response.json({
      errors: {},
      decisions: {
        'cherrystudio.onboarding-login': {
          attribution: ctx.attribution,
          serve,
          payload: { provider: serve === 'B' ? 'cherryai' : 'cherryin' },
          experiment: remote.experiment,
          assignment_id: data.experiments[0].assignment_id,
          assigned_at: new Date().toISOString(),
          arm: experimentBucket(remote.experiment, 'arm', ctx.client) < 5000 ? 'A' : 'B'
        }
      }
    })
  }
  if (url.endsWith('/api/experiments/ticket?experiment_id=cherrystudio.onboarding-login'))
    return Response.json({ ticket: 'source-specific' })
  return Response.json({ success: true })
})
function createOnboardingLoginExperiment(transport?: () => ExperimentTransport | undefined) {
  return new OnboardingLoginExperiment(createExperimentOptions().storage, transport)
}
function readLogin() {
  return JSON.parse(readFileSync(ctx.file, 'utf8')).sessions['cherrystudio.onboarding-login']
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'login-test-'))
  ctx.file = join(dir, 'analytics.json')
  ctx.consent = false
  ctx.collectionEnabled = true
  ctx.attribution = false
  ctx.fresh = true
  ctx.client = '550e8400-e29b-41d4-a716-446655440000'
  remote.state = 'running'
  remote.enrollment_bps = 7000
  remote.experiment = 'login-ab-v1'
  server.mockClear()
  vi.stubGlobal('fetch', server)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})
describe('login experiment', () => {
  it('counts a candidate once after consent without an installation or assignment ID', async () => {
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    server.mockClear()
    client.recordAdmission()
    expect(server).not.toHaveBeenCalled()
    ctx.consent = true
    client.recordAdmission()
    client.recordAdmission()
    expect(server).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(server.mock.calls[0][1].body))).toEqual({
      admission: { outcome: 'candidate', revision: 4 }
    })
  })
  it.each([
    { consent: false, collectionEnabled: true },
    { consent: false, collectionEnabled: false },
    { consent: true, collectionEnabled: false }
  ])('only reads public config from startup through shutdown with %o', async ({ consent, collectionEnabled }) => {
    BaseService.resetInstances()
    ctx.consent = consent
    ctx.collectionEnabled = collectionEnabled
    const service = new AnalyticsService()
    await service._doInit()
    const login = service.onboardingLogin
    expect(await login.decide('prepare')).toBe('candidate')
    expect(await login.decide('accept')).toBe('outside')
    login.track('exposure', 'cherryin')
    const bind = vi.fn()
    await login.offerAttribution('cherryin', bind, 'test-account')
    service.trackActivation()
    service.trackForeground()
    service.trackTokenUsage({ provider: 'test', model: 'test', input_tokens: 1, output_tokens: 2, source: 'agent' })
    await service.trackAppUpdate()
    await service._doStop()

    expect(bind).not.toHaveBeenCalled()
    expect(server).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:3378/api/configs?product=community', {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: expect.any(AbortSignal)
    })
  })

  it('retries only erasure for a corrupt pending record with a valid assignment ID', async () => {
    const id = crypto.randomUUID()
    const key = 'cherrystudio.onboarding-login'
    const pending = { status: 'pending', body: { revision: 'broken', assignment_id: id } }
    writeFileSync(ctx.file, JSON.stringify({ version: 1, sessions: { [key]: pending }, experiments: {} }))
    server.mockRejectedValueOnce(new Error('offline'))
    createOnboardingLoginExperiment().syncConsent(false)
    await vi.waitFor(() => expect(readLogin()).toEqual({ status: 'withdraw', id }))
    createOnboardingLoginExperiment().syncConsent(false)
    await vi.waitFor(() => expect(readLogin().status).toBe('outside'))
    expect(server).toHaveBeenCalledTimes(2)
    for (const [url, init] of server.mock.calls) {
      expect(url).toBe('http://127.0.0.1:39843/api/experiments/events?experiment_id=' + key)
      expect(JSON.parse(String(init.body))).toEqual({ assignment_id: id, withdraw: true })
    }
  })

  it('preserves a concurrent study during enrollment and withdrawal in one profile file', async () => {
    const { storage } = createExperimentOptions()
    const login = new OnboardingLoginExperiment(storage)
    await login.decide('prepare')
    ctx.consent = true
    const decision = login.decide('accept')
    const key = 'experiments.v1/' + ctx.client + '/cherrystudio.layout'
    const value = JSON.stringify({ id: crypto.randomUUID(), revision: 1 })
    storage.setItem(key, value)
    await decision
    expect(readLogin().status).toBe('assigned')
    expect(createExperimentOptions().storage.getItem(key)).toBe(value)
    login.syncConsent(false)
    await vi.waitFor(() => expect(readLogin().status).toBe('outside'))
    const restarted = createExperimentOptions().storage
    expect(restarted.getItem(key)).toBe(value)
    restarted.removeItem(key)
    expect(readLogin().status).toBe('outside')
    expect(application.getPath).toHaveBeenCalledWith('app.userdata', 'analytics.json')
  })
  it('uses the canonical experiment key from the shared Ops catalog', async () => {
    remote.enrollment_bps = 10000
    server.mockResolvedValueOnce(
      Response.json({
        configs: { experiments: { 'cherrystudio.onboarding-login': { ...remote, variants: { A: 5000, B: 5000 } } } }
      })
    )
    const client = createOnboardingLoginExperiment()
    expect(await client.decide('prepare')).toBe('candidate')
    expect(server).toHaveBeenCalledTimes(1)
  })
  it('warms an anonymous hint without committing an attempt or sending an identifier', async () => {
    vi.useFakeTimers()
    const client = createOnboardingLoginExperiment()
    client.prefetch()
    client.prefetch()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(server).toHaveBeenCalledTimes(1)
    expect(existsSync(ctx.file)).toBe(false)
    expect(server.mock.calls[0][1].body).toBeUndefined()
    expect(await client.decide('prepare')).toBe('candidate')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('does not prefetch for the global edition or upgrades', () => {
    const client = createOnboardingLoginExperiment()
    vi.mocked(desktopRegionService.getEdition).mockReturnValueOnce('global')
    client.prefetch()
    ctx.fresh = false
    client.prefetch()
    expect(server).not.toHaveBeenCalled()
  })

  it('refreshes a stale startup hint when the window opens late', async () => {
    vi.useFakeTimers()
    const client = createOnboardingLoginExperiment()
    client.prefetch()
    await vi.advanceTimersByTimeAsync(30_001)
    remote.state = 'paused'
    expect(await client.decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(2)
  })

  it('stops waiting at 500 ms and ignores late configuration even if fetch never aborts', async () => {
    vi.useFakeTimers()
    const delayed = Promise.withResolvers<Response>()
    const respond = server.getMockImplementation()!
    server.mockReturnValueOnce(delayed.promise)
    const client = createOnboardingLoginExperiment()
    client.prefetch()
    const done = vi.fn()
    const decision = client.decide('prepare').then(done)
    await vi.advanceTimersByTimeAsync(499)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledWith('outside')
    await decision
    delayed.resolve(await respond(...server.mock.calls[0]))
    await vi.advanceTimersByTimeAsync(1)
    expect(await client.decide('prepare')).toBe('outside')
    ctx.consent = true
    expect(await client.decide('accept')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('recovers a lost ticket response and a transient binding failure without prompting', async () => {
    ctx.attribution = true
    const prompt = vi.spyOn(dialog, 'showMessageBox').mockResolvedValue({ response: 0, checkboxChecked: false })
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    server.mockRejectedValueOnce(new Error('lost response'))
    const send = vi.fn(async () => new Response()).mockResolvedValueOnce(new Response(null, { status: 503 }))
    await client.offerAttribution('cherryin', send, 'same-account')
    expect(send).toHaveBeenCalledTimes(2)
    expect(prompt).not.toHaveBeenCalled()
    expect(
      server.mock.calls.filter(([url]) =>
        url.endsWith('/api/experiments/ticket?experiment_id=cherrystudio.onboarding-login')
      )
    ).toHaveLength(2)
  })
  it('retries an unconfirmed binding on the same account only, including after restart', async () => {
    ctx.attribution = true
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const failed = vi.fn(async () => new Response(null, { status: 503 }))
    await client.offerAttribution('cherryin', failed, 'same-account')
    expect(failed).toHaveBeenCalledTimes(3)
    const restored = createOnboardingLoginExperiment()
    const send = vi.fn(async () => new Response())
    await restored.offerAttribution('cherryin', send, 'other-account')
    expect(send).not.toHaveBeenCalled()
    await restored.offerAttribution('cherryin', send, 'same-account')
    await restored.offerAttribution('cherryin', send, 'same-account')
    expect(send).toHaveBeenCalledTimes(1)
    expect(server.mock.calls[3][1].body).toEqual(server.mock.calls[2][1].body)
    expect(JSON.stringify(readLogin())).not.toContain('same-account')
  })
  it('recovers a transient binding failure in the same authorized session', async () => {
    ctx.attribution = true
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    vi.useFakeTimers()
    let online = false
    const send = vi.fn(async () => new Response(null, { status: online ? 200 : 503 }))
    const initial = client.offerAttribution('cherryai', send, 'account')
    await vi.advanceTimersByTimeAsync(1800)
    await initial
    expect(client.pendingBinding('cherryai')).toBe(true)
    expect(send).toHaveBeenCalledTimes(3)
    online = true
    await vi.advanceTimersByTimeAsync(15000)
    expect(send).toHaveBeenCalledTimes(4)
    expect(client.pendingBinding('cherryai')).toBe(false)
  })
  it('stops retrying when consent is revoked', async () => {
    ctx.attribution = true
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const send = vi.fn(async () => {
      ctx.consent = false
      throw new Error('lost response')
    })
    await client.offerAttribution('cherryai', send, 'same-account')
    expect(send).toHaveBeenCalledTimes(1)
  })
  it.each(['cherryai', 'cherryin'] as const)(
    'sends a %s ticket once without a dialog, regardless of initial route',
    async (source) => {
      ctx.attribution = true
      const prompt = vi.spyOn(dialog, 'showMessageBox').mockResolvedValue({ response: 0, checkboxChecked: false })
      const client = createOnboardingLoginExperiment()
      const send = vi.fn(async () => new Response())
      await client.decide('prepare')
      ctx.consent = true
      await client.decide('accept')
      await client.offerAttribution(source, send, 'same-account')
      await client.offerAttribution(source, send, 'same-account')
      expect(prompt).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith('source-specific', expect.any(AbortSignal))
      expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({
        assignment_id: expect.any(String),
        source,
        retry_id: expect.any(String),
        consent_version: 'login-attribution-v1'
      })
      ctx.consent = false
      client.syncConsent(false)
      await client.offerAttribution(source === 'cherryai' ? 'cherryin' : 'cherryai', send, 'same-account')
      expect(send).toHaveBeenCalledTimes(1)
    }
  )
  it('preserves prior provider decisions after restart and skips attribution after opt-out', async () => {
    ctx.attribution = true
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const saved = JSON.parse(readFileSync(ctx.file, 'utf8'))
    // Earlier versions marked a provider as seen even when the user declined.
    saved.sessions['cherrystudio.onboarding-login'].seen.push('attribution/cherryin')
    writeFileSync(ctx.file, JSON.stringify(saved))
    const restarted = createOnboardingLoginExperiment()
    const send = vi.fn(async () => new Response())
    await restarted.offerAttribution('cherryin', send, 'same-account')
    ctx.consent = false
    await restarted.offerAttribution('cherryai', send, 'same-account')
    expect(send).not.toHaveBeenCalled()
    expect(server).toHaveBeenCalledTimes(2)
  })
  it('does not request a ticket when the server disables attribution', async () => {
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const send = vi.fn(async () => new Response())
    await client.offerAttribution('cherryin', send, 'same-account')
    expect(server).toHaveBeenCalledTimes(2)
    expect(send).not.toHaveBeenCalled()
  })
  it('skips configuration altogether on upgrades', async () => {
    ctx.fresh = false
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    expect(server).not.toHaveBeenCalled()
  })
  it('recovers a lost acknowledgement without creating a new assignment', async () => {
    const first = createOnboardingLoginExperiment()
    expect(await first.decide('prepare')).toBe('candidate')
    ctx.consent = true
    server.mockRejectedValueOnce(new Error('timeout'))
    expect(await first.decide('accept')).toBe('cherryin')
    const original = JSON.parse(String(server.mock.calls[1][1].body))
    expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({
      ...original,
      experiments: [{ ...original.experiments[0], recover_only: true }]
    })
  })
  it('honors a recovered B route before the user sees a login button', async () => {
    remote.enrollment_bps = 10000
    while (experimentBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const experiment = createOnboardingLoginExperiment()
    expect(await experiment.decide('prepare')).toBe('candidate')
    ctx.consent = true
    server.mockRejectedValueOnce(new Error('lost response'))
    expect(await experiment.decide('accept')).toBe('cherryai')
  })
  it('withdraws instead of retrying a queued event when consent was revoked during an upgrade', async () => {
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    server.mockRejectedValueOnce(new Error('offline'))
    client.track('activated')
    ctx.consent = false
    const upgraded = createOnboardingLoginExperiment()
    expect(server).toHaveBeenCalledTimes(3)
    upgraded.syncConsent(false)
    expect(server).toHaveBeenCalledTimes(4)
    expect(server.mock.calls[3][0]).toBe(
      'http://127.0.0.1:39843/api/experiments/events?experiment_id=cherrystudio.onboarding-login'
    )
    expect(JSON.parse(String(server.mock.calls[3][1].body))).toEqual({
      assignment_id: JSON.parse(String(server.mock.calls[1][1].body)).experiments[0].assignment_id,
      withdraw: true
    })
  })
  it('persists cancellation after losing both enrollment responses and retries on restart', async () => {
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    for (let i = 0; i < 3; i++) server.mockRejectedValueOnce(new Error('offline'))
    expect(await client.decide('accept')).toBe('outside')
    createOnboardingLoginExperiment().syncConsent(true)
    expect(server).toHaveBeenCalledTimes(5)
    expect(server.mock.calls[3][1].body).toBe(server.mock.calls[4][1].body)
    expect(JSON.parse(String(server.mock.calls[4][1].body))).toEqual({
      assignment_id: JSON.parse(String(server.mock.calls[1][1].body)).experiments[0].assignment_id,
      withdraw: true
    })
  })
  it('matches the shared Go hash vector and never resamples outside installs', async () => {
    expect(experimentBucket(remote.experiment, 'admission', ctx.client)).toBe(5602)
    expect(experimentBucket(remote.experiment, 'arm', ctx.client)).toBe(3988)
    remote.enrollment_bps = 2000
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    remote.enrollment_bps = 7000
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })
  it('sends no identifier or event before consent, even under double mount', async () => {
    const client = createOnboardingLoginExperiment()
    expect(await Promise.all([client.decide('prepare'), client.decide('prepare')])).toEqual(['candidate', 'candidate'])
    expect(await client.decide('accept')).toBe('outside')
    client.track('activated')
    expect(server).toHaveBeenCalledTimes(1)
    expect(server.mock.calls[0][0]).toBe('http://127.0.0.1:3378/api/configs?product=community')
    expect(server.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
    expect(server.mock.calls[0][1].body).toBeUndefined()
    expect(server.mock.calls[0][1].headers).toBeUndefined()
  })
  it.each([
    { configs: { theme: 'light' } },
    {
      configs: {
        experiments: {
          'cherrystudio.onboarding-login': {
            experiment: 'login-ab-v1',
            revision: 1,
            state: 'running',
            enrollment_bps: 10000,
            variants: { A: 9000, B: 1000 }
          }
        }
      }
    },
    { configs: { experiments: { 'cherrystudio.onboarding-login': null } } }
  ])('keeps the default route without a usable public experiment', async (payload) => {
    server.mockResolvedValueOnce(Response.json(payload))
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('does not bypass Ops when it is unavailable or resample after recovery', async () => {
    server.mockRejectedValueOnce(new Error('offline'))
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('uses the simulator only in lab mode and sends the admission revision to Analytics', async () => {
    vi.stubEnv('CHERRY_ANALYTICS_LAB_ENABLED', 'true')
    const client = createOnboardingLoginExperiment()
    expect(await client.decide('prepare')).toBe('candidate')
    expect(server.mock.calls[0][0]).toBe('http://127.0.0.1:39843/api/configs?product=community')
    ctx.consent = true
    expect(await client.decide('accept')).toBe('cherryin')
    expect(server.mock.calls[1][0]).toBe('http://127.0.0.1:39843/api/experiments/decide')
    expect(JSON.parse(String(server.mock.calls[1][1].body)).experiments[0].revision).toBe(4)
  })

  it('honors a server rollback on the first B decision without a second request', async () => {
    remote.enrollment_bps = 10000
    while (experimentBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const client = createOnboardingLoginExperiment()
    expect(await client.decide('prepare')).toBe('candidate')
    ctx.consent = true
    remote.state = 'rollback'
    expect(await client.decide('accept')).toBe('cherryin')
    expect(server.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/configs',
      '/api/experiments/decide',
      '/api/experiments/events'
    ])
    expect(JSON.parse(String(server.mock.calls[2][1].body)).events).toMatchObject([
      { kind: 'fallback', route: 'rollback' }
    ])
  })

  it('batches exposure with the first action and retains it until acknowledged', async () => {
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    vi.useFakeTimers()
    server.mockResolvedValueOnce(Response.json({ success: false }))
    client.track('exposure', 'cherryin')
    client.track('click', 'cherryin')
    const batch = JSON.parse(String(server.mock.calls[2][1].body))
    expect(batch.events).toMatchObject([{ kind: 'exposure' }, { kind: 'click' }])
    expect(batch).not.toHaveProperty('client_id')
    await vi.advanceTimersByTimeAsync(100)
    expect(server.mock.calls).toHaveLength(3)
    expect(readLogin().events).toEqual(batch.events)
    createOnboardingLoginExperiment().syncConsent(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(server.mock.calls).toHaveLength(4)
    expect(server.mock.calls[3][1].body).toEqual(server.mock.calls[2][1].body)
    await vi.waitFor(() => expect(readLogin().events).toEqual([]))
  })

  it('sends a standalone exposure through the SDK and cancels its retries on withdrawal', async () => {
    vi.useFakeTimers()
    const sendBatch = vi.fn<NonNullable<ExperimentTransport['sendBatch']>>().mockResolvedValue(undefined)
    const client = createOnboardingLoginExperiment(() => ({ sendBatch }))
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    client.track('exposure', 'cherryin')
    await vi.advanceTimersByTimeAsync(80)
    expect(sendBatch).toHaveBeenCalledOnce()
    const [key, id, events, current] = sendBatch.mock.calls[0]
    expect(key).toBe('cherrystudio.onboarding-login')
    expect(events).toMatchObject([{ kind: 'exposure', route: 'cherryin' }])
    expect(current()).toBe(true)
    ctx.consent = false
    client.syncConsent(false)
    expect(current()).toBe(false)
    expect(JSON.parse(String(server.mock.calls.at(-1)?.[1].body))).toEqual({ assignment_id: id, withdraw: true })
  })

  it('persists a B assignment, follows pause and rollback, stops after revocation', async () => {
    remote.enrollment_bps = 10000
    while (experimentBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const first = createOnboardingLoginExperiment()
    expect(await first.decide('prepare')).toBe('candidate')
    expect(await first.decide('prepare')).toBe('candidate')
    first.track('exposure', 'cherryai')
    expect(server).toHaveBeenCalledTimes(1)
    expect(server.mock.calls[0][1].body).toBeUndefined()
    ctx.consent = true
    expect(await first.decide('accept')).toBe('cherryai')
    remote.state = 'paused'
    const restored = createOnboardingLoginExperiment()
    expect(await restored.decide('prepare')).toBe('cherryai')
    remote.state = 'rollback'
    expect(await restored.decide('check')).toBe('cherryin')
    expect(
      server.mock.calls.filter(
        ([url, init]) =>
          url.endsWith('/api/experiments/decide?experiment_id=cherrystudio.onboarding-login') &&
          init.body === JSON.stringify({ check_only: true })
      )
    ).toHaveLength(2)
    ctx.consent = false
    restored.syncConsent(false)
    await vi.waitFor(() =>
      expect(server.mock.calls.some(([, init]) => String(init.body).includes('"withdraw":true'))).toBe(true)
    )
    const n = server.mock.calls.length
    restored.track('activated')
    expect(server).toHaveBeenCalledTimes(n)
  })
  it('uses CherryIN in AA, retries a failed event after restart and deduplicates activation', async () => {
    remote.experiment = 'login-aa-v1'
    remote.enrollment_bps = 10000
    while (experimentBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const first = createOnboardingLoginExperiment()
    expect(await first.decide('prepare')).toBe('candidate')
    ctx.consent = true
    expect(await first.decide('accept')).toBe('cherryin')
    server.mockRejectedValueOnce(new Error('offline'))
    first.track('activated')
    const second = createOnboardingLoginExperiment()
    second.syncConsent(true)
    await vi.waitFor(() => expect(server).toHaveBeenCalledTimes(4))
    expect(server.mock.calls[3][1].body).toBe(server.mock.calls[2][1].body)
    second.track('activated')
    expect(server).toHaveBeenCalledTimes(4)
  })
})

it.each([400, 409])('does not retry or cancel definite rejection %i', async (status) => {
  const c = createOnboardingLoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  server.mockResolvedValueOnce(new Response(null, { status }))
  expect(await c.decide('accept')).toBe('outside')
  expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
  expect(server).toHaveBeenCalledTimes(2)
  expect(readLogin()).toEqual({ status: 'outside' })
})

it('recovers the exact durable ID after a crash during POST and can withdraw it', async () => {
  const c = createOnboardingLoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  server.mockImplementationOnce(() => new Promise<Response>(() => {}))
  void c.decide('accept')
  const original = JSON.parse(String(server.mock.calls[1][1].body))
  expect(readLogin()).toMatchObject({
    status: 'pending',
    body: { assignment_id: original.experiments[0].assignment_id }
  })
  ctx.fresh = false
  const restored = createOnboardingLoginExperiment()
  expect(await restored.decide('prepare')).toBe('cherryin')
  expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({
    ...original,
    experiments: [{ ...original.experiments[0], recover_only: true }]
  })
  restored.syncConsent(false)
  await vi.waitFor(() =>
    expect(
      server.mock.calls.some(
        ([, init]) =>
          JSON.stringify({ assignment_id: original.experiments[0].assignment_id, withdraw: true }) === init.body
      )
    ).toBe(true)
  )
})

it('does not resurrect an in-flight enrollment on withdrawal', async () => {
  const c = createOnboardingLoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  const enrolled = c.decide('accept')
  const original = JSON.parse(String(server.mock.calls[1][1].body))
  ctx.consent = false
  c.syncConsent(false)
  expect(await enrolled).toBe('outside')
  expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({
    assignment_id: original.experiments[0].assignment_id,
    withdraw: true
  })
  expect(readLogin().status).toBe('outside')
})

it.each([32, 187])('minimizes local state at day %i', async (days) => {
  const c = createOnboardingLoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  await c.decide('accept')
  const id = JSON.parse(String(server.mock.calls[1][1].body)).experiments[0].assignment_id
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + days * 86400000)
  const restored = createOnboardingLoginExperiment()
  restored.syncConsent(true)
  const saved = readLogin()
  if (days < 186) {
    expect(saved).toEqual({ status: 'expired', id, until: expect.any(Number) })
    restored.syncConsent(false)
    expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({ assignment_id: id, withdraw: true })
  } else expect(saved).toEqual({ status: 'outside' })
})

it('bounds the combined enrollment and recovery wait and cancels an uncertain assignment', async () => {
  vi.useFakeTimers()
  const client = createOnboardingLoginExperiment()
  await client.decide('prepare')
  ctx.consent = true
  server.mockRejectedValueOnce(new Error('lost')).mockImplementationOnce(() => new Promise<Response>(() => {}))
  const done = vi.fn()
  void client.decide('accept').then(done)
  await vi.advanceTimersByTimeAsync(800)
  expect(done).toHaveBeenCalledWith('outside')
  const id = JSON.parse(String(server.mock.calls[1][1].body)).experiments[0].assignment_id
  expect(JSON.parse(String(server.mock.calls.at(-1)?.[1].body))).toEqual({ assignment_id: id, withdraw: true })
})
