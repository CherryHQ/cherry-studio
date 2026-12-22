import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ExperimentTransport } from '@cherrystudio/analytics-client'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { desktopRegionService } from '../DesktopRegionService'
import { LoginExperiment, loginBucket } from '../experiments/LoginExperiment'

const ctx = vi.hoisted(() => ({
  client: '550e8400-e29b-41d4-a716-446655440000',
  file: '',
  fresh: true,
  attribution: false,
  consent: false
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const mocked = mockApplicationFactory({
    PreferenceService: {
      get: (k: string) =>
        ({
          'app.privacy.policy_version': ctx.consent ? LATEST_PRIVACY_POLICY_VERSION : '',
          'app.privacy.data_collection.enabled': ctx.consent,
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
vi.mock('@main/utils/systemInfo', () => ({ getClientId: () => ctx.client }))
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
  if (url.endsWith('/api/experiments/decide?experiment_id=cherrystudio.onboarding-login')) {
    const serve =
      remote.state !== 'rollback' &&
      remote.experiment === 'login-ab-v1' &&
      loginBucket(remote.experiment, 'arm', ctx.client) >= 5000
        ? 'B'
        : 'A'
    return Response.json({
      attribution: ctx.attribution,
      serve,
      payload: { provider: serve === 'B' ? 'cherryai' : 'cherryin' },
      experiment: remote.experiment,
      assignment_id: data.assignment_id,
      assigned_at: new Date().toISOString(),
      arm: loginBucket(remote.experiment, 'arm', ctx.client) < 5000 ? 'A' : 'B'
    })
  }
  if (url.endsWith('/api/experiments/ticket?experiment_id=cherrystudio.onboarding-login'))
    return Response.json({ ticket: 'source-specific' })
  return Response.json({ success: true })
})
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'login-test-'))
  ctx.file = join(dir, 'state.json')
  ctx.consent = false
  ctx.attribution = false
  ctx.fresh = true
  ctx.client = '550e8400-e29b-41d4-a716-446655440000'
  remote.state = 'running'
  remote.enrollment_bps = 7000
  remote.experiment = 'login-ab-v1'
  server.mockClear()
  vi.stubEnv('CHERRY_ANALYTICS_LOGIN_EXPERIMENT', 'true')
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
  it('uses the canonical experiment key from the shared Ops catalog', async () => {
    remote.enrollment_bps = 10000
    server.mockResolvedValueOnce(
      Response.json({
        configs: { experiments: { 'cherrystudio.onboarding-login': { ...remote, variants: { A: 5000, B: 5000 } } } }
      })
    )
    const client = new LoginExperiment()
    expect(await client.decide('prepare')).toMatch(/^preview_/)
    expect(server).toHaveBeenCalledTimes(1)
  })
  it('warms an anonymous hint without committing an attempt or sending an identifier', async () => {
    vi.useFakeTimers()
    const client = new LoginExperiment()
    client.prefetch()
    client.prefetch()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(server).toHaveBeenCalledTimes(1)
    expect(existsSync(ctx.file)).toBe(false)
    expect(server.mock.calls[0][1].body).toBeUndefined()
    expect(await client.decide('prepare')).toBe('preview_cherryin')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('does not prefetch for the global edition, upgrades or disabled builds', () => {
    const client = new LoginExperiment()
    vi.mocked(desktopRegionService.getEdition).mockReturnValueOnce('global')
    client.prefetch()
    ctx.fresh = false
    client.prefetch()
    ctx.fresh = true
    vi.stubEnv('CHERRY_ANALYTICS_LOGIN_EXPERIMENT', 'false')
    client.prefetch()
    expect(server).not.toHaveBeenCalled()
  })

  it('refreshes a stale startup hint when the window opens late', async () => {
    vi.useFakeTimers()
    const client = new LoginExperiment()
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
    const client = new LoginExperiment()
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
    const client = new LoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    server.mockRejectedValueOnce(new Error('lost response'))
    const send = vi.fn(async () => new Response()).mockResolvedValueOnce(new Response(null, { status: 503 }))
    await client.offerAttribution('cherryin', send)
    expect(send).toHaveBeenCalledTimes(2)
    expect(prompt).not.toHaveBeenCalled()
    expect(
      server.mock.calls.filter(([url]) =>
        url.endsWith('/api/experiments/ticket?experiment_id=cherrystudio.onboarding-login')
      )
    ).toHaveLength(2)
  })
  it('stops retrying when consent is revoked', async () => {
    ctx.attribution = true
    const client = new LoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const send = vi.fn(async () => {
      ctx.consent = false
      throw new Error('lost response')
    })
    await client.offerAttribution('cherryai', send)
    expect(send).toHaveBeenCalledTimes(1)
  })
  it.each(['cherryai', 'cherryin'] as const)(
    'sends a %s ticket once without a dialog, regardless of initial route',
    async (source) => {
      ctx.attribution = true
      const prompt = vi.spyOn(dialog, 'showMessageBox').mockResolvedValue({ response: 0, checkboxChecked: false })
      const client = new LoginExperiment()
      const send = vi.fn(async () => new Response())
      await client.decide('prepare')
      ctx.consent = true
      await client.decide('accept')
      await client.offerAttribution(source, send)
      await client.offerAttribution(source, send)
      expect(prompt).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith('source-specific', expect.any(AbortSignal))
      expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({
        assignment_id: expect.any(String),
        source,
        consent_version: 'login-attribution-v1'
      })
      ctx.consent = false
      client.syncConsent(false)
      await client.offerAttribution(source === 'cherryai' ? 'cherryin' : 'cherryai', send)
      expect(send).toHaveBeenCalledTimes(1)
    }
  )
  it('preserves prior provider decisions after restart and skips attribution after opt-out', async () => {
    ctx.attribution = true
    const client = new LoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const saved = JSON.parse(readFileSync(ctx.file, 'utf8'))
    // Earlier versions marked a provider as seen even when the user declined.
    saved.seen.push('attribution/cherryin')
    writeFileSync(ctx.file, JSON.stringify(saved))
    const restarted = new LoginExperiment()
    const send = vi.fn(async () => new Response())
    await restarted.offerAttribution('cherryin', send)
    ctx.consent = false
    await restarted.offerAttribution('cherryai', send)
    expect(send).not.toHaveBeenCalled()
    expect(server).toHaveBeenCalledTimes(2)
  })
  it('does not request a ticket when the server disables attribution', async () => {
    const client = new LoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const send = vi.fn(async () => new Response())
    await client.offerAttribution('cherryin', send)
    expect(server).toHaveBeenCalledTimes(2)
    expect(send).not.toHaveBeenCalled()
  })
  it('skips configuration altogether on upgrades and when the build flag is off', async () => {
    vi.stubEnv('CHERRY_ANALYTICS_LOGIN_EXPERIMENT', 'false')
    expect(await new LoginExperiment().decide('prepare')).toBe('outside')
    vi.stubEnv('CHERRY_ANALYTICS_LOGIN_EXPERIMENT', 'true')
    ctx.fresh = false
    expect(await new LoginExperiment().decide('prepare')).toBe('outside')
    expect(server).not.toHaveBeenCalled()
  })
  it('recovers a lost acknowledgement without creating a new assignment', async () => {
    const first = new LoginExperiment()
    expect(await first.decide('prepare')).toBe('preview_cherryin')
    ctx.consent = true
    server.mockRejectedValueOnce(new Error('timeout'))
    expect(await first.decide('accept')).toBe('cherryin')
    const original = JSON.parse(String(server.mock.calls[1][1].body))
    expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({ ...original, recover_only: true })
  })
  it('permits only withdrawals after an upgrade disables the experiment', async () => {
    const client = new LoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    server.mockRejectedValueOnce(new Error('offline'))
    client.track('activated')
    vi.stubEnv('CHERRY_ANALYTICS_LOGIN_EXPERIMENT', 'false')
    const upgraded = new LoginExperiment()
    upgraded.syncConsent(true)
    expect(server).toHaveBeenCalledTimes(3)
    ctx.consent = false
    upgraded.syncConsent(false)
    expect(server).toHaveBeenCalledTimes(4)
    expect(server.mock.calls[3][0]).toBe(
      'http://127.0.0.1:39843/api/events?experiment_id=cherrystudio.onboarding-login'
    )
    expect(JSON.parse(String(server.mock.calls[3][1].body))).toEqual({
      assignment_id: JSON.parse(String(server.mock.calls[1][1].body)).assignment_id,
      withdraw: true
    })
  })
  it('persists cancellation after losing both enrollment responses and retries on restart', async () => {
    const client = new LoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    for (let i = 0; i < 3; i++) server.mockRejectedValueOnce(new Error('offline'))
    expect(await client.decide('accept')).toBe('outside')
    new LoginExperiment().syncConsent(true)
    expect(server).toHaveBeenCalledTimes(5)
    expect(server.mock.calls[3][1].body).toBe(server.mock.calls[4][1].body)
    expect(JSON.parse(String(server.mock.calls[4][1].body))).toEqual({
      assignment_id: JSON.parse(String(server.mock.calls[1][1].body)).assignment_id,
      withdraw: true
    })
  })
  it('matches the shared Go hash vector and never resamples outside installs', async () => {
    expect(loginBucket(remote.experiment, 'admission', ctx.client)).toBe(5602)
    expect(loginBucket(remote.experiment, 'arm', ctx.client)).toBe(3988)
    remote.enrollment_bps = 2000
    expect(await new LoginExperiment().decide('prepare')).toBe('outside')
    remote.enrollment_bps = 7000
    expect(await new LoginExperiment().decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })
  it('sends no identifier or event before consent, even under double mount', async () => {
    const client = new LoginExperiment()
    expect(await Promise.all([client.decide('prepare'), client.decide('prepare')])).toEqual([
      'preview_cherryin',
      'preview_cherryin'
    ])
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
    expect(await new LoginExperiment().decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('does not bypass Ops when it is unavailable or resample after recovery', async () => {
    server.mockRejectedValueOnce(new Error('offline'))
    expect(await new LoginExperiment().decide('prepare')).toBe('outside')
    expect(await new LoginExperiment().decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('uses the simulator only in lab mode and sends the admission revision to Analytics', async () => {
    vi.stubEnv('CHERRY_ANALYTICS_LAB_ENABLED', 'true')
    const client = new LoginExperiment()
    expect(await client.decide('prepare')).toBe('preview_cherryin')
    expect(server.mock.calls[0][0]).toBe('http://127.0.0.1:39843/api/configs?product=community')
    ctx.consent = true
    expect(await client.decide('accept')).toBe('cherryin')
    expect(server.mock.calls[1][0]).toBe(
      'http://127.0.0.1:39843/api/experiments/decide?experiment_id=cherrystudio.onboarding-login'
    )
    expect(JSON.parse(String(server.mock.calls[1][1].body)).revision).toBe(4)
  })

  it('honors a server rollback on the first B decision without a second request', async () => {
    remote.enrollment_bps = 10000
    while (loginBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const client = new LoginExperiment()
    expect(await client.decide('prepare')).toBe('preview_cherryai')
    ctx.consent = true
    remote.state = 'rollback'
    expect(await client.decide('accept')).toBe('cherryin')
    expect(server.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/configs',
      '/api/experiments/decide',
      '/api/events'
    ])
    expect(JSON.parse(String(server.mock.calls[2][1].body)).events).toMatchObject([
      { kind: 'fallback', route: 'rollback' }
    ])
  })

  it('batches exposure with the first action and retains it until acknowledged', async () => {
    const client = new LoginExperiment()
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
    expect(JSON.parse(readFileSync(ctx.file, 'utf8')).events).toEqual(batch.events)
    new LoginExperiment().syncConsent(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(server.mock.calls).toHaveLength(4)
    expect(server.mock.calls[3][1].body).toEqual(server.mock.calls[2][1].body)
    await vi.waitFor(() => expect(JSON.parse(readFileSync(ctx.file, 'utf8')).events).toEqual([]))
  })

  it('sends a standalone exposure through the SDK and cancels its retries on withdrawal', async () => {
    vi.useFakeTimers()
    const sendBatch = vi.fn<NonNullable<ExperimentTransport['sendBatch']>>().mockResolvedValue(undefined)
    const client = new LoginExperiment(() => ({ sendBatch }))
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
    while (loginBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const first = new LoginExperiment()
    expect(await first.decide('prepare')).toBe('preview_cherryai')
    expect(await first.decide('prepare')).toBe('preview_cherryai')
    first.track('exposure', 'cherryai')
    expect(server).toHaveBeenCalledTimes(1)
    expect(server.mock.calls[0][1].body).toBeUndefined()
    ctx.consent = true
    expect(await first.decide('accept')).toBe('cherryai')
    remote.state = 'paused'
    const restored = new LoginExperiment()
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
    while (loginBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const first = new LoginExperiment()
    expect(await first.decide('prepare')).toBe('preview_cherryin')
    ctx.consent = true
    expect(await first.decide('accept')).toBe('cherryin')
    server.mockRejectedValueOnce(new Error('offline'))
    first.track('activated')
    const second = new LoginExperiment()
    second.syncConsent(true)
    await vi.waitFor(() => expect(server).toHaveBeenCalledTimes(4))
    expect(server.mock.calls[3][1].body).toBe(server.mock.calls[2][1].body)
    second.track('activated')
    expect(server).toHaveBeenCalledTimes(4)
  })
})

it.each([400, 409])('does not retry or cancel definite rejection %i', async (status) => {
  const c = new LoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  server.mockResolvedValueOnce(new Response(null, { status }))
  expect(await c.decide('accept')).toBe('outside')
  expect(await new LoginExperiment().decide('prepare')).toBe('outside')
  expect(server).toHaveBeenCalledTimes(2)
  expect(JSON.parse(readFileSync(ctx.file, 'utf8'))).toEqual({ status: 'outside' })
})

it('recovers the exact durable ID after a crash during POST and can withdraw it', async () => {
  const c = new LoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  server.mockImplementationOnce(() => new Promise<Response>(() => {}))
  void c.decide('accept')
  const original = JSON.parse(String(server.mock.calls[1][1].body))
  expect(JSON.parse(readFileSync(ctx.file, 'utf8'))).toMatchObject({ status: 'pending', body: original })
  ctx.fresh = false
  const restored = new LoginExperiment()
  expect(await restored.decide('prepare')).toBe('cherryin')
  expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({ ...original, recover_only: true })
  restored.syncConsent(false)
  await vi.waitFor(() =>
    expect(
      server.mock.calls.some(
        ([, init]) => JSON.stringify({ assignment_id: original.assignment_id, withdraw: true }) === init.body
      )
    ).toBe(true)
  )
})

it('does not resurrect an in-flight enrollment on withdrawal', async () => {
  const c = new LoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  const enrolled = c.decide('accept')
  const original = JSON.parse(String(server.mock.calls[1][1].body))
  ctx.consent = false
  c.syncConsent(false)
  expect(await enrolled).toBe('outside')
  expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({
    assignment_id: original.assignment_id,
    withdraw: true
  })
  expect(JSON.parse(readFileSync(ctx.file, 'utf8')).status).toBe('outside')
})

it.each([32, 187])('minimizes local state at day %i', async (days) => {
  const c = new LoginExperiment()
  await c.decide('prepare')
  ctx.consent = true
  await c.decide('accept')
  const id = JSON.parse(String(server.mock.calls[1][1].body)).assignment_id
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + days * 86400000)
  const restored = new LoginExperiment()
  restored.syncConsent(true)
  const saved = JSON.parse(readFileSync(ctx.file, 'utf8'))
  if (days < 186) {
    expect(saved).toEqual({ status: 'expired', id, until: expect.any(Number) })
    restored.syncConsent(false)
    expect(JSON.parse(String(server.mock.calls[2][1].body))).toEqual({ assignment_id: id, withdraw: true })
  } else expect(saved).toEqual({ status: 'outside' })
})

it('bounds the combined enrollment and recovery wait and cancels an uncertain assignment', async () => {
  vi.useFakeTimers()
  const client = new LoginExperiment()
  await client.decide('prepare')
  ctx.consent = true
  server.mockRejectedValueOnce(new Error('lost')).mockImplementationOnce(() => new Promise<Response>(() => {}))
  const done = vi.fn()
  void client.decide('accept').then(done)
  await vi.advanceTimersByTimeAsync(800)
  expect(done).toHaveBeenCalledWith('outside')
  const id = JSON.parse(String(server.mock.calls[1][1].body)).assignment_id
  expect(JSON.parse(String(server.mock.calls.at(-1)?.[1].body))).toEqual({ assignment_id: id, withdraw: true })
})
