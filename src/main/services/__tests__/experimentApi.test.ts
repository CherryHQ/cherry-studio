import { afterEach, expect, it, vi } from 'vitest'

import { requestExperiment } from '../experimentApi'

vi.mock('electron', () => ({ app: { isPackaged: true } }))

afterEach(() => vi.unstubAllGlobals())

it('reads only the selected public configuration and sends events without credentials', async () => {
  const request = vi.fn(async () => Response.json({ success: true }))
  vi.stubGlobal('fetch', request)
  const { signal } = new AbortController()
  await requestExperiment('cherrystudio.onboarding-login', signal, 'decide', { check_only: true })
  expect(request).toHaveBeenCalledWith(
    'https://analytics.cherry-ai.com/api/experiments/decide?experiment_id=cherrystudio.onboarding-login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ check_only: true }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: expect.anything()
    }
  )
  const batch = { assignment_id: crypto.randomUUID(), withdraw: true }
  await requestExperiment('cherrystudio.onboarding-login', signal, 'events', batch)
  expect(request).toHaveBeenCalledWith(
    'https://analytics.cherry-ai.com/api/events?experiment_id=cherrystudio.onboarding-login',
    {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: expect.anything(),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch)
    }
  )
})
