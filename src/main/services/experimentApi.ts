import { app } from 'electron'

export class ExperimentHTTPError extends Error {
  constructor(readonly status: number) {
    super('Experiment unavailable')
  }
}

export type ExperimentRequest = [action: 'decide' | 'events' | 'ticket', body: object]

// Use a stable catalog key across revisions, A/A and A/B. Never send a project token.
export async function requestExperiment(
  experimentId: string,
  signal: AbortSignal,
  ...[action, body]: ExperimentRequest
): Promise<unknown> {
  const origin = app.isPackaged ? 'https://analytics.cherry-ai.com' : 'http://127.0.0.1:39843'
  const query = new URLSearchParams({ experiment_id: experimentId })
  const path = action === 'events' ? 'events' : `experiments/${action}`
  const response = await fetch(`${origin}/api/${path}?${query}`, {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(action === 'decide' ? 700 : 1800)]),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!response.ok) throw new ExperimentHTTPError(response.status)
  const result = await response.json()
  if (action === 'events' && result?.success !== true) throw new Error('Experiment event not acknowledged')
  return result
}
