import { application } from '@application'
import { bindExperimentAccount } from '@cherrystudio/analytics-client/node'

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
  void Promise.resolve()
    .then(() => {
      const { onboardingLogin, experiments } = application.get('AnalyticsService')
      return bindExperimentAccount(
        source,
        identity,
        (request) => send(routes[source], request),
        onboardingLogin,
        experiments
      )
    })
    .catch(() => undefined)
}
