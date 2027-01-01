import type { SerializedError } from '@renderer/types/error'
import {
  isSerializedAiSdkInvalidToolInputError,
  isSerializedAiSdkRetryError,
  isSerializedAiSdkToolCallRepairError
} from '@renderer/types/error'
import { getExitStatusName } from '@shared/ai/claudeCodeExitStatus'
import {
  classifyProviderErrorCodes,
  getSafeProviderErrorMessage,
  isAutoToolChoiceUnsupported,
  isCompactionContentFilterError,
  PROXY_403_ERROR_MESSAGE,
  PROXY_403_LARGE_REQUEST_ERROR_MESSAGE
} from '@shared/ai/providerError'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import {
  classifyErrorCategory,
  type ErrorCategory,
  extractHttpStatus,
  extractProviderRequestStatus,
  getToolArgumentParseDiagnostic,
  isErrorCategory,
  isToolSchemaRejectionMessage
} from '@shared/utils/errorCategory'

export type { ErrorCategory } from '@shared/utils/errorCategory'

export interface ErrorClassification {
  category: ErrorCategory
  i18nKey: string
  navTarget: string | null
}

/** Claude Code process exit surfaced by the main process; see `processExitDiagnostics`. */
export interface ClaudeCodeExitInfo {
  category: ErrorCategory
  reference: string
  exitCode?: number
  exitStatusName?: string
  exitSignal?: string
}

const PROVIDER_SETTINGS_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>([
  'auth',
  'bad_request',
  'permission',
  'model',
  'quota',
  'rate_limit',
  'deprecated'
])

const EXECUTION_FAILURE_CATEGORIES: Readonly<Record<string, ErrorCategory>> = {
  auth: 'auth',
  permission: 'permission',
  region: 'region',
  model_not_found: 'model',
  quota: 'quota',
  rate_limit: 'rate_limit',
  context_length: 'context_length',
  payload_too_large: 'payload',
  network: 'network',
  proxy_tls: 'proxy',
  stream_interrupted: 'stream',
  content_filter: 'content',
  provider_unavailable: 'server'
}

function navTargetFor(category: ErrorCategory, providerId?: string): string | null {
  if (PROVIDER_SETTINGS_CATEGORIES.has(category)) {
    if (providerId && isManagedCherryProviderId(providerId)) return null
    return `/settings/provider${providerId ? `?id=${encodeURIComponent(providerId)}` : ''}`
  }
  switch (category) {
    case 'region':
    case 'network':
    case 'proxy':
      return '/settings/general'
    case 'mcp':
      return '/app/marketplace/mcp'
    case 'knowledge':
      return '/app/knowledge'
    default:
      return null
  }
}

/**
 * The category the main process already derived from the subprocess's stderr. The renderer
 * cannot re-derive it: the message crossing IPC is sanitized down to the exit status.
 */
export function getClaudeCodeExitCategory(error?: SerializedError): ErrorCategory | undefined {
  const category = (error as Record<string, unknown> | undefined)?.claudeCodeExitCategory
  return isErrorCategory(category) ? category : undefined
}

/** Display payload for a Claude Code exit; absent unless the reference that logs it survived. */
export function getClaudeCodeExitInfo(error?: SerializedError): ClaudeCodeExitInfo | undefined {
  const category = getClaudeCodeExitCategory(error)
  const errorBag = error as Record<string, unknown> | undefined
  const reference = errorBag?.diagnosticReference
  if (!category || typeof reference !== 'string' || !reference) return undefined

  return {
    category,
    reference,
    ...(typeof errorBag?.processExitCode === 'number'
      ? { exitCode: errorBag.processExitCode, exitStatusName: getExitStatusName(errorBag.processExitCode) }
      : {}),
    ...(typeof errorBag?.processExitSignal === 'string' ? { exitSignal: errorBag.processExitSignal } : {})
  }
}

export function isUnattributedClaudeCodeExit(error?: SerializedError): boolean {
  const exit = getClaudeCodeExitInfo(error)
  if (!exit || exit.category !== 'unknown' || !exit.reference.trim()) return false

  if (exit.exitCode !== undefined) return Number.isSafeInteger(exit.exitCode) && exit.exitCode !== 0
  return error?.processExitCode == null && !!exit.exitSignal?.trim()
}

/**
 * Errors nested inside a serialized AI SDK wrapper may be partial. Readers tolerate absent
 * `message`/`stack` while preserving normalized provider facts when present.
 */
function unwrapNestedErrors(error: SerializedError): SerializedError[] {
  const nested = isSerializedAiSdkRetryError(error)
    ? [error.lastError, ...error.errors]
    : isSerializedAiSdkToolCallRepairError(error)
      ? [error.originalError]
      : []

  return nested.filter(
    (candidate): candidate is SerializedError =>
      typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
  )
}

/** `statusCode` or `status`, numeric or a numeric string. Unparseable values count as absent. */
function readStructuredStatus(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const status = record.statusCode ?? record.status
  const parsed = typeof status === 'number' ? status : typeof status === 'string' ? parseInt(status, 10) : undefined
  return typeof parsed === 'number' && !Number.isNaN(parsed) ? parsed : undefined
}

/**
 * A status the error itself leads with (`402: …`, `Error code: 503 …`, `HTTP 503 …`),
 * as opposed to one merely quoted inside its diagnostic text.
 */
function readLeadingHttpStatus(message: string): number | undefined {
  const match =
    /^\s*(?:HTTP(?:\/\d+(?:\.\d+)?)?\s+|API Error:\s*)([45]\d{2})\b|^\s*(?:Request rejected|API error) \(([45]\d{2})\)|^\s*(?:([45]\d{2})(?::|\s+status code\b)|Error code:\s*([45]\d{2})(?=\s|:|$))/i.exec(
      message
    )
  return match ? Number(match[1] ?? match[2] ?? match[3] ?? match[4]) : undefined
}

/**
 * The main process projects provider failures into the normalized `executionFailure` contract.
 * Reuse its provider-layer reason when the serialized error itself carries no structured status.
 * A snapshot status recovered from a status merely quoted in the message (for example
 * "Upstream replied HTTP 503.") does not reclassify the error: the renderer deliberately
 * keeps quoted statuses unknown, so only a leading status matching the snapshot, or a
 * reason derived from wording with no status mention at all, is consumed.
 */
export function getProviderFailureSnapshot(
  error: SerializedError
): { category: ErrorCategory; statusCode: number | undefined } | undefined {
  if (readStructuredStatus(error) !== undefined) return undefined
  const executionFailure = (error as Record<string, unknown>).executionFailure
  if (!executionFailure || typeof executionFailure !== 'object' || Array.isArray(executionFailure)) return undefined
  const failure = (executionFailure as Record<string, unknown>).failure
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return undefined
  const { reasonCode, source, context } = failure as Record<string, unknown>
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined
  if ((source as Record<string, unknown>).layer !== 'provider' || typeof reasonCode !== 'string') return undefined
  const snapshotStatus =
    context && typeof context === 'object' && !Array.isArray(context)
      ? (context as Record<string, unknown>).statusCode
      : undefined
  if (typeof snapshotStatus === 'number' && typeof error.message === 'string') {
    const leadingStatus = readLeadingHttpStatus(error.message)
    if (leadingStatus !== undefined) {
      if (leadingStatus !== snapshotStatus) return undefined
    } else if (extractHttpStatus(error.message) !== undefined) {
      return undefined
    }
  }
  const category = EXECUTION_FAILURE_CATEGORIES[reasonCode]
  return category
    ? { category, statusCode: typeof snapshotStatus === 'number' ? snapshotStatus : undefined }
    : undefined
}

// A completed provider HTTP 400 rejection can quote a downstream connection reset (#27372).
function isProviderBadRequest(error: SerializedError): boolean {
  const status = readStructuredStatus(error)
  if (status !== undefined) return status === 400
  return typeof error.message === 'string' && extractProviderRequestStatus(error.message) === 400
}

function isProviderBadRequestOrRetry(error: SerializedError): boolean {
  if (isProviderBadRequest(error)) return true
  if (readStructuredStatus(error) !== undefined || !isSerializedAiSdkRetryError(error)) return false
  const terminal = error.lastError
  return (
    typeof terminal === 'object' &&
    terminal !== null &&
    !Array.isArray(terminal) &&
    isProviderBadRequest(terminal as SerializedError)
  )
}

/**
 * The model / provider ids from a locally raised resolution failure ("Cannot resolve modelId…",
 * "Model with id '…' not found", or "Provider with id '…' not found"). Main rejects those before
 * any provider call, so the ids are the only layer detail the user can act on — a provider 404
 * body already names the model in its own text. Null for anything else.
 */
export function getLocalModelResolutionFailure(
  error?: SerializedError
): { providerId?: string; modelId?: string } | null {
  const message = typeof error?.message === 'string' ? error.message : ''
  const status = error ? getErrorHttpStatus(error) : undefined
  if (
    error?.name === 'AI_APICallError' ||
    (error && isSerializedAiSdkRetryError(error)) ||
    (status !== undefined && !(error?.name === 'DataApiError' && status === 404))
  ) {
    return null
  }

  // AiService cannot supply an identifier when neither the request nor assistant has a model.
  // Keep the local failure recognizable without treating the word "not" as a model ID.
  if (/^Cannot resolve (?:providerId|modelId): not in request and assistant has no model$/.test(message)) {
    return {}
  }

  // Format 1: "Cannot resolve modelId: <id>" or "Cannot resolve providerId: <id>"
  if (/^Cannot resolve (?:providerId|modelId)/.test(message)) {
    const prefixMatch = /^Cannot resolve (?:providerId|modelId):\s*([^,\s]+)/.exec(message)
    if (prefixMatch) {
      return { modelId: prefixMatch[1] }
    }

    // Format 2: "Cannot resolve modelId="..."" or "Cannot resolve providerId="..."" (quoted)
    const providerId = /providerId="([^"]+)"/.exec(message)?.[1]
    const modelId = /modelId="([^"]+)"/.exec(message)?.[1]
    if (modelId) return { providerId, modelId }

    // Format 3: "[model1,model2,model3]" list format
    const list = /\[([^\]]*)\]/.exec(message)
    if (list) {
      const m = list[1]
        .split(',')
        .map((id) => id.trim())
        .find(Boolean)
      return m ? { modelId: m } : null
    }

    return null
  }

  // Format 4: "Provider with id 'provider' not found" (DataApiErrorFactory.notFound)
  const providerIdMatch = /^Provider with id '(.+)' not found$/s.exec(message)
  if (providerIdMatch) return { providerId: providerIdMatch[1] }

  // Format 5: "Model with id 'provider/model' not found" (DataApiErrorFactory.notFound)
  const modelIdMatch = /^Model with id '([^']+)' not found$/.exec(message)
  if (modelIdMatch) {
    return { modelId: modelIdMatch[1] }
  }

  return null
}

/**
 * A status-less RetryError copies the terminal phrase. Return that attempt's HTTP 5xx;
 * earlier attempts do not supply a status.
 */
export function getErrorHttpStatus(error: SerializedError): number | undefined {
  const outer = readStructuredStatus(error)
  if (outer !== undefined) return outer
  if (!isSerializedAiSdkRetryError(error)) return undefined
  const terminalStatus = readStructuredStatus(error.lastError)
  return terminalStatus !== undefined && terminalStatus >= 500 && terminalStatus < 600 ? terminalStatus : undefined
}

const PROVIDER_AUTH_REQUIRED_PATTERN = /Authentication required for provider "([^"\r\n]+)"\./

export function getProviderAuthenticationFailure(error?: SerializedError): { providerId: string } | null {
  if (!error) return null
  if (error.i18nKey === 'chat.provider_sign_in_required' && typeof error.providerId === 'string') {
    return { providerId: error.providerId }
  }
  // ACP agents may preserve only the gateway's error text when wrapping an HTTP response.
  const text = getSafeProviderErrorMessage(error)
  const match = PROVIDER_AUTH_REQUIRED_PATTERN.exec(text)
  if (match) {
    const refusal = PI_GATEWAY_ROUTING_REFUSAL_PATTERN.exec(text)
    // A status-less retry can copy a Pi rejection that quotes another provider's sign-in prompt.
    if (refusal && refusal.index < match.index && isProviderBadRequestOrRetry(error)) return null
    return { providerId: match[1] }
  }
  const terminal = unwrapNestedErrors(error)[0]
  return terminal ? getProviderAuthenticationFailure(terminal) : null
}

function isLocalAgentHostRequiredError(error: SerializedError): boolean {
  if ((error as Record<string, unknown>).code === 'LOCAL_AGENT_HOST_REQUIRED') return true
  const cause = (error as Record<string, unknown>).cause
  if (
    cause &&
    typeof cause === 'object' &&
    !Array.isArray(cause) &&
    isLocalAgentHostRequiredError(cause as SerializedError)
  ) {
    return true
  }
  if (unwrapNestedErrors(error).some((nested) => isLocalAgentHostRequiredError(nested))) {
    return true
  }
  const message = (error.message ?? '').trim()
  return (
    /^(?:(?:IpcError|Error):\s*)*[\w .-]+\s+requires\s+(?:ZCode Desktop \/ zcode CLI|amp CLI)\s+to be installed\b/i.test(
      message
    ) || /^(?:(?:IpcError|Error):\s*)*[\w .-]+\s+需要先安装\s+(?:ZCode Desktop \/ zcode CLI|amp CLI)/i.test(message)
  )
}

function isLocalAgentAuthenticationMessage(error: SerializedError): boolean {
  const message = (error.message ?? '').trim()
  if (!message) return false
  if (/api.?key/i.test(message)) return false
  return /^(?:(?:IpcError|Error):\s*)*(?:Authentication required|No authentication method selected)\b/i.test(message)
}

const PI_GATEWAY_ROUTING_REFUSAL_PATTERN = /cannot be routed through the internal gateway for pi agents/i

function isPiGatewayRoutingRefusal(error: SerializedError): boolean {
  return (
    getErrorHttpStatus(error) === undefined &&
    !isProviderBadRequestOrRetry(error) &&
    typeof error.message === 'string' &&
    extractProviderRequestStatus(error.message) === undefined &&
    PI_GATEWAY_ROUTING_REFUSAL_PATTERN.test(error.message)
  )
}

function getStructuredProviderErrorCategory(error: SerializedError): ErrorCategory | undefined {
  if (isErrorCategory(error.providerErrorCodeCategory)) return error.providerErrorCodeCategory
  const category = classifyProviderErrorCodes(error)
  return category === 'unknown' ? undefined : category
}

function isPiGatewayRelay(error: SerializedError, category: 'auth' | 'rate_limit'): boolean {
  const detail = getSafeProviderErrorMessage(error)
  const refusal = PI_GATEWAY_ROUTING_REFUSAL_PATTERN.exec(detail)
  if (!refusal) return false

  // A provider can report its own failure before quoting a previous Pi refusal.
  if (classifyErrorCategory({ text: detail.slice(0, refusal.index) }) === category) return false
  const suffix = detail.slice(refusal.index + refusal[0].length)
  if (category === 'auth' && PROVIDER_AUTH_REQUIRED_PATTERN.test(suffix)) return true
  const downstream = suffix.search(/\bdownstream\b/i)
  return downstream !== -1 && classifyErrorCategory({ text: suffix.slice(downstream) }) === category
}

/**
 * The fixed text of a gateway 403, matched as text because agent runtimes relay nothing else.
 * A retry wrapper keeps the raw provider text, so its final attempt is read instead.
 */
function getUpstreamGatewayRejection(error?: SerializedError): string | undefined {
  if (!error) return undefined
  const terminal = isSerializedAiSdkRetryError(error) ? unwrapNestedErrors(error)[0] : undefined
  return [error.message, terminal?.message].find((message) => message?.includes(PROXY_403_ERROR_MESSAGE)) ?? undefined
}

/** A gateway in front of the provider refused the request; the API key was never judged. */
export function isUpstreamGatewayRejection(error?: SerializedError): boolean {
  return getUpstreamGatewayRejection(error) !== undefined
}

export function classifyError(error?: SerializedError, providerId?: string): ErrorClassification {
  const authentication = getProviderAuthenticationFailure(error)
  if (authentication) {
    // Managed Cherry providers have no provider-settings page; their sign-in lives in Account settings.
    if (isManagedCherryProviderId(authentication.providerId)) {
      return { category: 'auth', i18nKey: 'chat.input.quota_notice.sign_in_required', navTarget: '/settings/profile' }
    }
    return {
      category: 'auth',
      i18nKey: 'error.chat.provider_sign_in_required',
      navTarget: `/settings/provider?id=${encodeURIComponent(authentication.providerId)}`
    }
  }
  const classify = (category: ErrorCategory): ErrorClassification => ({
    category,
    i18nKey:
      category === 'parse' &&
      error &&
      getErrorHttpStatus(error) === undefined &&
      getToolArgumentParseDiagnostic(error.message ?? '')
        ? 'error.diagnosis.tool_arguments'
        : `error.diagnosis.${category}`,
    navTarget: navTargetFor(category, providerId)
  })

  if (!error || error.errorSource === 'local' || isPiGatewayRoutingRefusal(error)) return classify('unknown')

  const providerError = isSerializedAiSdkRetryError(error) ? unwrapNestedErrors(error)[0] : error
  if (isCompactionContentFilterError(error) || (providerError && isCompactionContentFilterError(providerError))) {
    return {
      category: 'content',
      i18nKey: 'error.diagnosis.compaction_content_filtered',
      navTarget: null
    }
  }
  const gatewayRejection = getUpstreamGatewayRejection(error)
  if (gatewayRejection) {
    return gatewayRejection.includes(PROXY_403_LARGE_REQUEST_ERROR_MESSAGE)
      ? { category: 'payload', i18nKey: 'error.diagnosis.gateway_rejected_too_large', navTarget: null }
      : { category: 'permission', i18nKey: 'error.diagnosis.gateway_rejected', navTarget: null }
  }
  if (
    providerError?.providerErrorCode === 'reasoning_off_unsupported' &&
    readStructuredStatus(providerError) === 422 &&
    (readStructuredStatus(error) === undefined || readStructuredStatus(error) === 422)
  ) {
    return {
      category: 'bad_request',
      i18nKey: 'error.diagnosis.reasoning_off_unsupported',
      navTarget: navTargetFor('bad_request', providerId)
    }
  }
  if (
    providerError &&
    (readStructuredStatus(error) === undefined || readStructuredStatus(error) === 400) &&
    isProviderBadRequest(providerError)
  ) {
    const detail = getSafeProviderErrorMessage(providerError)
    if (
      /\bat most \d+ image(?:s|\(s\))? may be provided in one prompt\b/i.test(detail) &&
      [error.providerErrorCategory, providerError.providerErrorCategory].every(
        (category) => !isErrorCategory(category) || ['unknown', 'bad_request', 'payload'].includes(category)
      ) &&
      ['unknown', 'bad_request', 'payload'].includes(classifyErrorCategory({ text: detail, status: 400 }))
    ) {
      return { category: 'payload', i18nKey: 'error.diagnosis.image_count_limit', navTarget: null }
    }
    if (isAutoToolChoiceUnsupported(detail)) {
      return {
        category: 'bad_request',
        i18nKey: 'error.diagnosis.auto_tool_choice_unsupported',
        navTarget: navTargetFor('bad_request', providerId)
      }
    }
    if (isToolSchemaRejectionMessage(detail)) {
      return {
        category: 'bad_request',
        i18nKey: 'error.diagnosis.invalid_tool_schema',
        navTarget: navTargetFor('bad_request', providerId)
      }
    }
    if (/\bfile_data only accepts images;\s*upload documents and text files through the Files API\b/i.test(detail)) {
      return {
        category: 'bad_request',
        i18nKey: 'error.diagnosis.document_input_rejected',
        navTarget: navTargetFor('bad_request', providerId)
      }
    }
    if (/\bthe model is not a VLM \(Vision Language Model\)\. Please use text-only prompts\./i.test(detail)) {
      return {
        category: 'model',
        i18nKey: 'error.diagnosis.image_input_rejected',
        navTarget: navTargetFor('model', providerId)
      }
    }
  }

  if (
    getErrorHttpStatus(error) === undefined &&
    error.message?.includes('GitHub Copilot CLI: no platform package found.')
  ) {
    return {
      category: 'unknown',
      i18nKey: 'error.diagnosis.local_agent_host_required',
      navTarget: '/settings/local-agents?id=copilot'
    }
  }

  if (
    /model is not supported when using Codex with a ChatGPT account/i.test(
      [error.message, getSafeProviderErrorMessage(error)].join('\n')
    )
  ) {
    if (providerId === OPENAI_CODEX_PROVIDER_ID) return classify('model')

    return {
      category: 'model',
      i18nKey: 'error.diagnosis.codex_model_unsupported',
      navTarget: '/settings/local-agents?id=codex'
    }
  }

  if (
    getErrorHttpStatus(error) === undefined &&
    /^(?:(?:IpcError|Error):\s*)*DeepSeek Harness route [^\r\n]+ is not owned by CodeMate(?:\r?\n|$)/.test(
      error.message?.trim() ?? ''
    )
  ) {
    return {
      category: 'dsh',
      i18nKey: 'error.diagnosis.dsh_route_conflict',
      navTarget: '/settings/local-agents?id=deepseek-harness'
    }
  }

  if (!providerId && getErrorHttpStatus(error) === undefined && isLocalAgentHostRequiredError(error)) {
    return {
      category: 'unknown',
      i18nKey: 'error.diagnosis.local_agent_host_required',
      navTarget: '/settings/provider'
    }
  }

  if (!providerId && getErrorHttpStatus(error) === undefined && isLocalAgentAuthenticationMessage(error)) {
    return {
      category: 'auth',
      i18nKey: 'error.diagnosis.local_agent_auth',
      navTarget: '/settings/provider'
    }
  }

  const claudeCodeExitCategory = getClaudeCodeExitCategory(error)
  if (claudeCodeExitCategory) return classify(claudeCodeExitCategory)

  const nativeProviderPayload = /^400:\s*(\{[\s\S]*\})$/.exec(error.message ?? '')
  if (isProviderBadRequest(error) && nativeProviderPayload) {
    try {
      const payload = JSON.parse(nativeProviderPayload[1]) as { error?: { code?: unknown } } | null
      if (payload?.error?.code === 'chat_completions_disabled') {
        return {
          category: 'bad_request',
          i18nKey: 'error.diagnosis.chat_completions_disabled',
          navTarget: navTargetFor('bad_request', providerId)
        }
      }
    } catch {
      // Only a provider's parsed error code establishes the endpoint mismatch.
    }
  }

  const resolveProviderCategory = (category: ErrorCategory, source: SerializedError = error): ErrorCategory => {
    if (!isProviderBadRequest(source)) return category
    if (category === 'stream') return 'bad_request'
    if ((category === 'rate_limit' || category === 'auth') && isPiGatewayRelay(source, category)) {
      const structuredCodeCategory = getStructuredProviderErrorCategory(source)
      return structuredCodeCategory === 'auth' || structuredCodeCategory === 'rate_limit'
        ? structuredCodeCategory
        : 'bad_request'
    }
    return category
  }

  const errorBag = error as Record<string, unknown>
  // Text-only stream errors can carry the provider status in the leading error-code marker.
  const streamStatus =
    error.streamStage === 'response-stream'
      ? /^\s*Error code:\s*(429|503)(?=\s|:|$)/i.exec(error.message ?? '')?.[1]
      : undefined
  const numStatus = getErrorHttpStatus(error) ?? (streamStatus ? Number(streamStatus) : undefined)
  const providerCategory = errorBag.providerErrorCategory
  if (
    (numStatus === undefined || numStatus === 400) &&
    (!isErrorCategory(providerCategory) || ['unknown', 'bad_request', 'payload'].includes(providerCategory)) &&
    /\bimage(?:['’]s)? aspect ratio exceeds \d+\s*:\s*\d+\b/i.test(getSafeProviderErrorMessage(error))
  ) {
    return { category: 'payload', i18nKey: 'error.diagnosis.image_aspect_ratio', navTarget: null }
  }
  if (isErrorCategory(providerCategory) && providerCategory !== 'unknown') {
    return classify(resolveProviderCategory(providerCategory))
  }
  const snapshot = getProviderFailureSnapshot(error)
  if (snapshot) return classify(resolveProviderCategory(snapshot.category))
  // Checked before text classification: the unknown-text fallback would reclassify this local
  // resolution failure as `bad_request` ("请求错误… If you changed model settings, reset them").
  const localFailure = getLocalModelResolutionFailure(error)
  if (localFailure) {
    const model = classify('model')
    if (localFailure.providerId && !localFailure.modelId) {
      return { ...model, navTarget: isManagedCherryProviderId(localFailure.providerId) ? null : '/settings/provider' }
    }
    return model
  }
  if (isSerializedAiSdkInvalidToolInputError(error)) return classify('parse')

  const responseBodyText = typeof errorBag.responseBody === 'string' ? errorBag.responseBody : ''
  let dataText = ''
  if (errorBag.data !== undefined && errorBag.data !== null) {
    try {
      dataText = typeof errorBag.data === 'string' ? errorBag.data : JSON.stringify(errorBag.data)
    } catch {
      // Ignore non-serializable provider data.
    }
  }

  const category = resolveProviderCategory(
    classifyErrorCategory({
      text: [error.message ?? '', responseBodyText, dataText].filter(Boolean).join('\n'),
      status: numStatus,
      finishReason: String(errorBag.finishReason ?? '')
    })
  )
  if (
    isSerializedAiSdkRetryError(error) &&
    readStructuredStatus(error) === undefined &&
    classifyErrorCategory({ finishReason: String(errorBag.finishReason ?? '') }) === 'unknown'
  ) {
    const terminal = error.lastError
    const terminalCategory =
      terminal && typeof terminal === 'object' && !Array.isArray(terminal) && 'providerErrorCategory' in terminal
        ? terminal.providerErrorCategory
        : undefined
    // A retry wrapper's copied prose cannot override its terminal attempt's normalized identity.
    if (isErrorCategory(terminalCategory) && terminalCategory !== 'unknown')
      return classify(resolveProviderCategory(terminalCategory, terminal as SerializedError))
  }
  if (category !== 'unknown' && category !== 'bad_request') return classify(category)

  // Prefer a specific diagnosis over a generic request failure in another attempt.
  let nestedRecovery: ErrorClassification | null = null
  for (const nested of unwrapNestedErrors(error)) {
    const nestedClassification = classifyError(nested, providerId)
    if (nestedClassification.category !== 'unknown' && nestedClassification.category !== 'bad_request') {
      return nestedClassification
    }
    if (!nestedRecovery && nestedClassification.navTarget) nestedRecovery = nestedClassification
  }
  if (nestedRecovery) return nestedRecovery

  return classify(category)
}
