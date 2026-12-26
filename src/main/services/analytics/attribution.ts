import { application } from '@application'

// The provider owns the session and validates it again on each delivery attempt.
export function bindAccount(
  source: string,
  identity: string,
  send: (request: RequestInit & { body: string }) => Promise<Response>
) {
  void Promise.resolve()
    .then(() => application.get('AnalyticsService').experiments.bindAccount(source, identity, send))
    .catch(() => undefined)
}

export function clearAccount(source: string) {
  try {
    application.get('AnalyticsService').experiments.clearAccount(source)
  } catch {
    // Session disposal also runs during shutdown, after analytics has stopped.
  }
}
