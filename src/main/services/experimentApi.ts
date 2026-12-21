import { app } from 'electron'

export class ExperimentHTTPError extends Error {
  constructor(readonly status: number) {
    super('Experiment unavailable')
  }
}

export type ExperimentRequest = [action: 'config'] | [action: 'enroll' | 'events' | 'ticket', body: object]

// Use a stable catalog key across revisions, A/A and A/B. Never send a project token.
export async function requestExperiment(
  experimentId: string,
  signal: AbortSignal,
  ...[action, body]: ExperimentRequest
): Promise<unknown> {
  const origin = app.isPackaged ? 'https://analytics.cherry-ai.com' : 'http://127.0.0.1:39843'
  const query = new URLSearchParams({ experiment_id: experimentId })
  const response = await fetch(`${origin}/api/experiments/${action}?${query}`, {
    method: action === 'config' ? 'GET' : 'POST',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]),
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
  })
  if (!response.ok) throw new ExperimentHTTPError(response.status)
  return response.json()
}
