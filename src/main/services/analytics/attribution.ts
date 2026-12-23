import { application } from '@application'

const routes = {
  cherryai: '/api/v1/account/experiments/bind',
  cherryin: '/api/v1/oauth/experiments/bind'
}

// The provider owns the session and validates it again on each delivery attempt.
export function bindAccount(
  source: keyof typeof routes,
  identity: string,
  send: (path: string, request: RequestInit & { body: string }) => Promise<Response>
) {
  if (import.meta.env.CHERRY_ANALYTICS_LOGIN_EXPERIMENT !== 'true') return
  void Promise.resolve()
    .then(() =>
      application.get('AnalyticsService').onboardingLogin.offerAttribution(
        source,
        (ticket, signal) =>
          send(routes[source], {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'omit',
            signal,
            redirect: 'error',
            body: JSON.stringify({ ticket })
          }),
        identity
      )
    )
    .catch(() => undefined)
}
