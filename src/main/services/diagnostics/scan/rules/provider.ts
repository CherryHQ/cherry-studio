import { SCAN_LEVELS, type ScanRule } from '../types'

/** A gateway's own 403 page, or the message Cherry replaces it with (`PROXY_403_ERROR_MESSAGE`). */
const GATEWAY_403_REJECTION = /<(?:title|h1)>\s*403 Forbidden\s*<|Upstream gateway rejected the request \(HTTP 403/i

/** Model-provider API failures: credentials, quota, throttling, endpoints, request shape. */
export const providerCredentialExposedRule: ScanRule = {
  id: 'provider-credential-exposed',
  domain: 'provider',
  attribution: 'app-bug',
  devMessage:
    'A credential-shaped value appears in an application log; rotate it and review the log contents before sharing the bundle.',
  levels: SCAN_LEVELS,
  anchors: [
    // `[\s"']*` is one merged run on purpose: two adjacent `\s*` runs around an
    // optional quote backtrack quadratically on `key` + spaces without a separator.
    /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bghp_[A-Za-z0-9]{36,}\b|\bBearer\s+[A-Za-z0-9_.~+/=-]{20,}|-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----|(?:api[_-]?keys?|authorization|access[_-]?token|client[_-]?secret|secret[_-]?key)[\s"']*[:=]\s*["']?(?:Bearer\s+)?[A-Za-z0-9_~+/.=-]{20,}/i
  ]
}

export const providerRules: readonly ScanRule[] = [
  providerCredentialExposedRule,
  {
    id: 'provider-auth-rejected',
    domain: 'provider',
    attribution: 'user-fixable',
    devMessage:
      'A provider rejected the request as unauthenticated or forbidden (401/403); the API key is missing, invalid, or lacks access to the requested model.',
    // The status number needs status-ish context: a bare `401` also matches token counts
    // (`"outputTokens":401`) and timestamp milliseconds, whose neighbours satisfy the tail.
    anchors: [
      /(?:(?:status(?:Code)?["\s:]{0,4}|\bHTTP[ /]?)40[13]\b|unauthorized|forbidden)[\s\S]*(?:api|key|token|auth|provider|model|request)|invalid.{0,3}api.{0,3}key|incorrect api key|authentication fail|invalid token/i
    ],
    exclude: [GATEWAY_403_REJECTION]
  },
  {
    id: 'provider-gateway-rejected',
    domain: 'provider',
    attribution: 'user-fixable',
    devMessage:
      'A gateway or firewall in front of the provider blocked the request with its own 403 page instead of a provider API error; this does not indicate an invalid API key. An oversized request body is a common cause: reduce images or attachments, or start a new session.',
    anchors: [GATEWAY_403_REJECTION]
  },
  {
    id: 'provider-payment-required',
    domain: 'provider',
    attribution: 'user-fixable',
    devMessage: 'A provider rejected the request over billing (402): the account is out of balance, quota, or credits.',
    anchors: [
      /(?:status(?:Code)?["\s:]{0,4}|\bHTTP[ /]?)402\b|payment required|insufficient (?:balance|quota|credits?)|requires more credits|fewer max_tokens|fewer max tokens|can only afford|余额不足/i
    ],
    // A numbered reservation carries its own rule below; keep it out so Doctor counts one occurrence.
    exclude: [/you requested up to\s+\d+[\s\S]{0,120}?can only afford\s+\d+/i]
  },
  {
    id: 'provider-insufficient-credit-for-max-tokens',
    domain: 'provider',
    attribution: 'user-fixable',
    devMessage:
      'A metered gateway (e.g. OpenRouter) pre-authorised input + max_tokens and the remaining credit covers fewer output tokens than requested (402 "requires more credits, or fewer max_tokens ... can only afford N"). The balance is not necessarily zero: retry with the affordable max_tokens or lower Max Tokens, then top up if needed.',
    anchors: [
      /requires more credits[\s\S]{0,120}?fewer max.?tokens|you requested up to\s+\d+[\s\S]{0,120}?can only afford\s+\d+/i
    ]
  },
  {
    id: 'provider-rate-limited',
    domain: 'provider',
    attribution: 'transient',
    devMessage: 'A provider throttled the request (429); retrying after a delay or rotating keys usually resolves it.',
    // No bare `too many requests`: real throttles always carry 429 or "rate limit" too, while the
    // bare phrase only ever arrived quoted inside an upstream site's abuse-block prose.
    anchors: [/(?:status(?:Code)?["\s:]{0,4}|\bHTTP[ /]?)429\b|rate.?limit(?:ed|s)?\b/i],
    exclude: [/rate.?limits? (?:raised|increased)/i]
  },
  {
    id: 'provider-model-not-found',
    domain: 'provider',
    attribution: 'user-fixable',
    devMessage:
      'The configured model id does not exist on the provider (404 / NOT_FOUND); the model list is stale or the id belongs to a different endpoint.',
    // Anchored on a *specific* model id: a bare 404 near the word "model" also fires on
    // `/models` route errors, "listing models Not Found", and modelscope.cn download URLs.
    anchors: [
      /model[_\s-]?not[_\s-]?found|\bmodel with id\b[\s\S]{0,80}not (?:found|exist)|\bmodel\b[\s\S]{0,60}does not exist|no such model/i
    ]
  },
  {
    id: 'provider-unsupported-params',
    domain: 'provider',
    attribution: 'app-bug',
    devMessage:
      'The app sent a parameter this provider does not accept (e.g. reasoning_effort, max_tokens, store, strict); the provider compatibility layer needs a fix.',
    anchors: [
      /UnsupportedParamsError|(?:unsupported|unrecognized|unknown|invalid) (?:parameter|argument|request argument|value)[\s\S]{0,80}(?:reasoning_effort|max_tokens|store|strict|response_format)/i
    ]
  },
  {
    id: 'provider-bad-request',
    domain: 'provider',
    attribution: 'user-fixable',
    devMessage:
      'A provider rejected the request as malformed (400 / invalid_request_error) without a more specific known cause; check endpoint type, model choice, and request contents.',
    anchors: [
      /(?:status(?:Code)?["\s:]{0,4}|\bHTTP[ /]?)400\b[\s\S]{0,120}(?:request|provider|model|api|invalid)|invalid_request_error|BadRequestError/i
    ],
    // `DataApiError` is our own layer refusing an operation, not a provider rejecting a request —
    // and its name satisfies the `api` neighbour the bare 400 is paired with.
    exclude: [
      /UnsupportedParamsError|reasoning_effort|max_tokens|response_format|\btool_use\b|No tool output found/i,
      /DataApiError/
    ]
  }
]
