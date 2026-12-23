import { createHash } from 'node:crypto'

import { application } from '@application'

const routes = {
  cherryai: '/api/v1/account/experiments/bind',
  cherryin: '/api/v1/oauth/experiments/bind'
}

export const accountScope = (source: keyof typeof routes, identity: string) => (id: string) =>
  createHash('sha256').update([id, source, identity].join('\n')).digest('hex')

// The provider owns the session and validates it again on each delivery attempt.
export function bindAccount(
  source: keyof typeof routes,
  identity: string,
  send: (path: string, request: RequestInit & { body: string }) => Promise<Response>,
  resume = false
) {
  const deliver = (ticket: string, signal: AbortSignal) =>
    send(routes[source], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      signal,
      redirect: 'error',
      body: JSON.stringify({ ticket })
    })
  void Promise.resolve()
    .then(() => {
      const analytics = application.get('AnalyticsService')
      if (resume && !analytics.onboardingLogin.pendingBinding(source)) return
      return Promise.allSettled([
        analytics.experiments?.bindAccount(source, deliver, accountScope(source, identity)),
        analytics.onboardingLogin.offerAttribution(source, deliver, identity)
      ])
    })
    .catch(() => undefined)
}
