import { existsSync, mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ExperimentTransport } from '@cherrystudio/analytics-client'
import {
  type ExperimentDefinition,
  ExperimentRegistry,
  experimentBucket,
  StagedExperiment
} from '@cherrystudio/analytics-client/node'
import { PersistenceListener } from '@main/ai/streamManager/listeners/PersistenceListener'
import { BaseService } from '@main/core/lifecycle'
import type { CherryUIMessage } from '@shared/data/types/message'
import { analyticsRequestSchemas } from '@shared/ipc/schemas/analytics'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { AnalyticsService } from '../analytics/AnalyticsService'
import loginDefinition from '../analytics/experiments/onboardingLogin.experiment'
import { experimentHost } from '../analytics/experiments/registry'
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
  return new StagedExperiment({
    ...experimentHost,
    ...loginDefinition.staged,
    key: 'cherrystudio.onboarding-login',
    transport
  })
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
  rmSync(dir, { recursive: true, force: true })
})
it('accepts all shipped experiment definitions without runtime fallback', () => {
  const definitions = import.meta.glob<ExperimentDefinition>('../analytics/experiments/*.experiment.ts', {
    eager: true,
    import: 'default'
  })
  expect(Object.values(definitions)).toContain(loginDefinition)
  expect(() => new ExperimentRegistry(experimentHost, Object.values(definitions))).not.toThrow()
})

describe('login experiment', () => {
  it('observes only successful user text replies while collection is active', async () => {
    BaseService.resetInstances()
    ctx.consent = true
    const service = new AnalyticsService()
    const observed = vi.spyOn(service.experiments, 'observe')
    const listener = (userInitiated?: boolean) =>
      new PersistenceListener({
        topicId: 'private-topic',
        userInitiated,
        backend:
          userInitiated === undefined
            ? { kind: 'temp', persistAssistant: () => undefined }
            : {
                kind: 'agents-db',
                persistAssistant: () => ({ messageId: 'm', messageRevision: '1', historyRevision: '1' })
              },
        onPersistFailed: vi.fn()
      })
    const reply: CherryUIMessage = { id: 'm', role: 'assistant', parts: [{ type: 'text', text: 'private reply' }] }
    const done = { status: 'success', finalMessage: reply } as const
    await service._doInit()
    try {
      await listener(false).onDone({ ...done })
      await listener().onPaused({ ...done, status: 'paused' })
      await listener().onDone({
        status: 'success',
        finalMessage: { ...reply, parts: [{ type: 'reasoning', text: 'thinking' }] }
      })
      expect(observed).not.toHaveBeenCalled()

      await listener().onDone({ ...done })
      await listener(true).onDone({ ...done })
      ctx.consent = false
      await listener(true).onDone({ ...done })
      expect(observed.mock.calls).toEqual([['activated'], ['activated']])
    } finally {
      await service._doStop()
    }
    ctx.consent = true
    await listener().onDone({ ...done })
    expect(observed).toHaveBeenCalledTimes(2)

    await service._doInit()
    try {
      const chat = new PersistenceListener({
        topicId: 'persisted-chat',
        backend: { kind: 'sqlite', persistAssistant: () => ({ messageId: 'm' }) },
        onPersistFailed: vi.fn()
      })
      await chat.onDone({ ...done })
      expect(observed).toHaveBeenCalledTimes(3)
    } finally {
      await service._doStop()
    }
  })

  it('keeps renderer events scoped to a known experiment and allowed provider', async () => {
    const input = analyticsRequestSchemas['analytics.experiments.track'].input
    const name = 'onboarding-login'
    const event = { kind: 'click', route: 'cherryin' }
    expect(input.safeParse({ name: 'other.onboarding-login', event }).success).toBe(false)
    expect(input.safeParse({ name, event: { ...event, account: 'not-allowed' } }).success).toBe(false)
    expect(analyticsRequestSchemas['analytics.observe'].input.safeParse(event).success).toBe(false)
    BaseService.resetInstances()
    const service = new AnalyticsService()
    await service._doInit()
    const { experiments } = service
    try {
      expect(await experiments.decide(name, 'prepare')).toBe('candidate')
      ctx.consent = true
      expect(await experiments.decide(name, 'accept')).toBe('cherryin')
      server.mockClear()
      await experiments.track('unknown', event)
      await experiments.track(name, { kind: 'activated' })
      await experiments.track(name, { kind: 'click', route: 'unregistered' })
      await experiments.track(name, { kind: 'click' })
      expect(server).not.toHaveBeenCalled()
      await experiments.track(name, event)
      await vi.waitFor(() => expect(server).toHaveBeenCalledTimes(1))
      expect(JSON.parse(String(server.mock.calls[0][1].body)).events).toEqual([expect.objectContaining(event)])
    } finally {
      await service._doStop()
    }
  })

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
    const login = service.experiments
    expect(await login.decide('onboarding-login', 'prepare')).toBe(collectionEnabled ? 'candidate' : 'outside')
    expect(await login.decide('onboarding-login', 'accept')).toBe('outside')
    await login.track('onboarding-login', { kind: 'exposure', route: 'cherryin' })
    const bind = vi.fn()
    await login.bindAccount('cherryin', 'test-account', bind)
    service.observe('activated')
    service.observe('foreground')
    service.trackTokenUsage({ provider: 'test', model: 'test', input_tokens: 1, output_tokens: 2, source: 'agent' })
    await service.trackAppUpdate()
    await service._doStop()

    expect(bind).not.toHaveBeenCalled()
    if (!collectionEnabled) {
      expect(server).not.toHaveBeenCalled()
      return
    }
    expect(server).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:3378/api/configs?product=community', {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: expect.any(AbortSignal)
    })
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

  it('does not request a catalog for a returning global profile with no eligible experiments', async () => {
    BaseService.resetInstances()
    ctx.fresh = false
    ctx.consent = true
    vi.mocked(desktopRegionService.getEdition).mockReturnValue('global')
    const service = new AnalyticsService()
    try {
      await service._doInit()
      await service.experiments.observe('foreground')
      expect(
        server.mock.calls.filter(([url]) => url.includes('/api/configs') || url.includes('/api/experiments'))
      ).toEqual([])
    } finally {
      await service._doStop()
      vi.mocked(desktopRegionService.getEdition).mockReturnValue('cn')
    }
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
  it('retries an unconfirmed binding on the same account only within the process', async () => {
    ctx.attribution = true
    const client = createOnboardingLoginExperiment()
    await client.decide('prepare')
    ctx.consent = true
    await client.decide('accept')
    const failed = vi.fn(async () => new Response(null, { status: 503 }))
    await client.offerAttribution('cherryin', failed, 'same-account')
    expect(failed).toHaveBeenCalledTimes(3)
    const restored = client
    const send = vi.fn(async () => new Response())
    await restored.offerAttribution('cherryin', send, 'other-account')
    expect(send).not.toHaveBeenCalled()
    await restored.offerAttribution('cherryin', send, 'same-account')
    await restored.offerAttribution('cherryin', send, 'same-account')
    expect(send).toHaveBeenCalledTimes(1)
    expect(server.mock.calls[3][1].body).toEqual(server.mock.calls[2][1].body)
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
  it('matches the shared Go hash vector and never resamples outside installs', async () => {
    expect(experimentBucket(remote.experiment, 'admission', ctx.client)).toBe(5602)
    expect(experimentBucket(remote.experiment, 'arm', ctx.client)).toBe(3988)
    remote.enrollment_bps = 2000
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    remote.enrollment_bps = 7000
    ctx.fresh = false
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
    ctx.fresh = false
    expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
    expect(server).toHaveBeenCalledTimes(1)
  })

  it('sends the admission revision from Ops to Analytics', async () => {
    const client = createOnboardingLoginExperiment()
    expect(await client.decide('prepare')).toBe('candidate')
    expect(server.mock.calls[0][0]).toBe('http://127.0.0.1:3378/api/configs?product=community')
    ctx.consent = true
    expect(await client.decide('accept')).toBe('cherryin')
    expect(server.mock.calls[1][0]).toBe('http://127.0.0.1:39843/api/experiments/decide')
    const request = JSON.parse(String(server.mock.calls[1][1].body))
    expect(request.client_id).toBe(ctx.client)
    expect(request.experiments[0]).toMatchObject({ revision: 4, assignment_id: '7d2cbd90-2baf-428c-91ab-4940014063d3' })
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
    client.syncConsent(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(server.mock.calls).toHaveLength(4)
    expect(server.mock.calls[3][1].body).toEqual(server.mock.calls[2][1].body)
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

  it.each(['cherryin', 'cherryai'] as const)(
    'reuses only fresh decisions and checks rollback equally for %s',
    async (provider) => {
      vi.useFakeTimers()
      remote.enrollment_bps = 10000
      while (experimentBucket(remote.experiment, 'arm', ctx.client) < 5000 !== (provider === 'cherryin'))
        ctx.client = crypto.randomUUID()
      const login = createOnboardingLoginExperiment()
      await login.decide('prepare')
      ctx.consent = true
      expect(await login.decide('accept')).toBe(provider)
      const checks = () => server.mock.calls.filter(([, init]) => String(init.body).includes('check_only')).length
      expect(await login.decide('check')).toBe(provider)
      expect(checks()).toBe(0)
      await vi.advanceTimersByTimeAsync(2000)
      expect(await login.decide('check')).toBe(provider)
      expect(await login.decide('check')).toBe(provider)
      expect(checks()).toBe(1)
      remote.state = 'rollback'
      await vi.advanceTimersByTimeAsync(2000)
      expect(await login.decide('check')).toBe('cherryin')
      expect(checks()).toBe(2)
    }
  )

  it('restores a B assignment from the server, follows pause and rollback, stops after revocation', async () => {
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
    expect(readdirSync(dir)).toEqual([])
    ctx.fresh = false
    const restored = createOnboardingLoginExperiment()
    restored.restore(ctx.client, JSON.parse(String(server.mock.calls[1][1].body)).experiments[0].assignment_id, {
      experiment: remote.experiment,
      arm: 'B',
      assigned_at: new Date().toISOString()
    })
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
  it('uses CherryIN in AA, retries a failed event on foreground and deduplicates activation', async () => {
    remote.experiment = 'login-aa-v1'
    remote.enrollment_bps = 10000
    while (experimentBucket(remote.experiment, 'arm', ctx.client) < 5000) ctx.client = crypto.randomUUID()
    const first = createOnboardingLoginExperiment()
    expect(await first.decide('prepare')).toBe('candidate')
    ctx.consent = true
    expect(await first.decide('accept')).toBe('cherryin')
    server.mockRejectedValueOnce(new Error('offline'))
    first.track('activated')
    await new Promise((resolve) => setImmediate(resolve))
    const second = first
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
  ctx.fresh = false
  expect(await createOnboardingLoginExperiment().decide('prepare')).toBe('outside')
  expect(server).toHaveBeenCalledTimes(2)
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

it('recovers through one read-only request, delivers foreground during startup and creates no experiment files', async () => {
  BaseService.resetInstances()
  ctx.fresh = false
  ctx.consent = true
  const key = 'cherrystudio.onboarding-login'
  const expectedId = '7d2cbd90-2baf-428c-91ab-4940014063d3'
  server.mockImplementation(async (url, init) => {
    if (url.includes('/api/configs'))
      return Response.json({ configs: { experiments: { [key]: { ...remote, dedicated: true, observing: true } } } })
    const data = JSON.parse(String(init.body))
    if (data.resume)
      return Response.json({
        observations: {
          [key]: { arm: 'A', experiment: remote.experiment, assigned_at: new Date(Date.now() - 60000).toISOString() }
        }
      })
    return Response.json({ success: true })
  })
  const service = new AnalyticsService()
  await service._doInit()
  service.observe('foreground')
  await vi.waitFor(() =>
    expect(server.mock.calls.some(([, init]) => String(init.body).includes('foreground'))).toBe(true)
  )
  const bodies = server.mock.calls
    .filter(([u]) => u.includes('/experiments/decide'))
    .map(([, init]) => JSON.parse(String(init.body)))
  expect(bodies).toEqual([
    {
      client_id: ctx.client,
      consented: true,
      resume: [{ key, assignment_id: expectedId, usage_notice: 'login-usage-20261218' }]
    }
  ])
  await service._doStop()
  expect(readdirSync(dir)).toEqual([])
})
