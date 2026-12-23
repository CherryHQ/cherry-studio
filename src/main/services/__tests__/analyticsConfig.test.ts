import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { AnalyticsClient, requestExperiment, syncExperimentConsent } from '@cherrystudio/analytics-client'

import { createExperimentOptions, experimentOrigin } from '../analytics/config'

vi.mock('electron', () => ({ app: { isPackaged: true } }))
vi.mock('@application', async () => (await import('@test-mocks/main/application')).mockApplicationFactory({}))

afterEach(() => vi.unstubAllGlobals())

it('reads only the selected public configuration and sends events without credentials', async () => {
  const request = vi.fn(async () => Response.json({ success: true }))
  vi.stubGlobal('fetch', request)
  const { signal } = new AbortController()
  const key = 'cherrystudio.onboarding-login'
  const check = { check_only: true }
  const batch = { assignment_id: crypto.randomUUID(), withdraw: true }
  await requestExperiment(experimentOrigin(), key, signal, 'decide', check)
  await requestExperiment(experimentOrigin(), key, signal, 'events', batch)
  for (const [path, body] of [
    ['experiments/decide', check],
    ['experiments/events', batch]
  ] as const) {
    expect(request).toHaveBeenCalledWith(`https://analytics.cherry-ai.com/api/${path}?experiment_id=${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: expect.anything()
    })
  }
})

it('persists offline withdrawals and retries without an active analytics client', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'study-'))
  try {
    vi.mocked(application.getPath).mockReturnValue(join(folder, 'state.json'))
    const options = createExperimentOptions()
    const client = crypto.randomUUID()
    const decide = vi.fn<typeof fetch>(async () =>
      Response.json({
        decisions: { 'cherrystudio.layout': { serve: 'A', assigned_at: new Date().toISOString() } },
        errors: {}
      })
    )
    const sdk = new AnalyticsClient({ clientId: client, channel: 'test', fetch: decide, autoBatch: false })
    sdk.experiments.init({
      ...options,
      consented: () => true,
      notice: 'v1',
      hints: async () => ({ 'cherrystudio.layout': { state: 'running', revision: 2 } })
    })
    expect((await sdk.experiments.decide('layout')).variant).toBe('A')
    const id = JSON.parse(String(decide.mock.calls[0][1]!.body)).experiments[0].assignment_id
    await sdk.destroy()
    const request = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ success: false }))
      .mockResolvedValueOnce(Response.json({ success: true }))
    vi.stubGlobal('fetch', request)
    await syncExperimentConsent(options, client)
    expect(request).not.toHaveBeenCalled()
    await expect(syncExperimentConsent(options, null)).rejects.toThrow('offline')
    await expect(syncExperimentConsent(createExperimentOptions(), client)).rejects.toThrow()
    await syncExperimentConsent(createExperimentOptions(), client)
    expect(request).toHaveBeenCalledTimes(3)
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe('https://analytics.cherry-ai.com/api/experiments/events?experiment_id=cherrystudio.layout')
      expect(JSON.parse(String(init?.body))).toEqual({ assignment_id: id, withdraw: true })
    }
    expect(createExperimentOptions().storage.keys()).toEqual([])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
