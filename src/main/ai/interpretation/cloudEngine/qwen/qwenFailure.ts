import type { LinkFailure } from '../cloudLink'

export interface QwenProblem {
  /** HTTP status of a refused connection. */
  readonly status?: number
  readonly code?: string
  readonly message?: string
}

/**
 * The same words arrive in a refused connection, an error event or a closing message. Order matters: the service
 * also calls an unpaid account "access denied", and a used-up free quota "throttling".
 * https://help.aliyun.com/zh/model-studio/error-code
 */
const SIGNS: readonly [LinkFailure, RegExp][] = [
  ['no_credit', /arrearage|good standing|out_of_service|freetieronly|free (?:tier|allocated quota)|plan and billing/i],
  ['key_invalid', /invalid_?api_?key|(?:invalid|incorrect) api[- ]key/i],
  [
    'rate_limited',
    /throttling|rate[_ ]?limit|limit_?requests|burst_rate|insufficient_quota|quota exceeded|too many requests/i
  ],
  ['access_denied', /access[_ ]?denied|not authorized|unpurchased|model[_ ]?not[_ ]?found|model .*not exist/i],
  ['connection_lost', /internal[_ ]?error|internal server|service[_ ]?unavailable|time[d ]*out|exceeded 60s/i]
]

const STATUS: Record<number, LinkFailure> = {
  401: 'key_invalid',
  402: 'no_credit',
  403: 'access_denied',
  404: 'access_denied',
  429: 'rate_limited'
}

/** Undefined when nothing is known about the problem. */
export function qwenFailure({ status, code = '', message = '' }: QwenProblem): LinkFailure | undefined {
  const sign = SIGNS.find(([, pattern]) => pattern.test(code) || pattern.test(message))
  if (sign) return sign[0]
  if (status === undefined) return undefined
  return status >= 500 ? 'connection_lost' : STATUS[status]
}
