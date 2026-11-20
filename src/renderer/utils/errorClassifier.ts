import type { SerializedError } from '@renderer/types/error'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
import { classifyErrorCategory, type ErrorCategory, isErrorCategory } from '@shared/utils/errorCategory'

export type { ErrorCategory } from '@shared/utils/errorCategory'

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Nested provider failures are partial and may retain native extensions; classification checks only selected fields.
type RawErrorSource = Readonly<Record<string, unknown>>

function isRawErrorSource(value: unknown): value is RawErrorSource {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasRetryWrapperFields(error: RawErrorSource): boolean {
  return 'cause' in error && 'reason' in error && 'lastError' in error && 'errors' in error
}

function hasRepairWrapperFields(error: RawErrorSource): boolean {
  return 'cause' in error && 'originalError' in error
}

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

function navTargetFor(category: ErrorCategory, providerSuffix: string): string | null {
  if (PROVIDER_SETTINGS_CATEGORIES.has(category)) return `/settings/provider${providerSuffix}`

  switch (category) {
    case 'region':
    case 'network':
    case 'proxy':
      return '/settings/general'
    case 'mcp':
      return '/settings/mcp/servers'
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
export function getClaudeCodeExitCategory(error?: RawErrorSource): ErrorCategory | undefined {
  const category = error?.claudeCodeExitCategory

  return isErrorCategory(category) ? category : undefined
}

/** Display payload for a Claude Code exit; absent unless the reference that logs it survived. */
export function getClaudeCodeExitInfo(error?: RawErrorSource): ClaudeCodeExitInfo | undefined {
  const category = getClaudeCodeExitCategory(error)
  const reference = error?.diagnosticReference

  if (!category || typeof reference !== 'string' || !reference) return undefined

  const info: ClaudeCodeExitInfo = { category, reference }

  if (typeof error?.processExitCode === 'number') info.exitCode = error.processExitCode

  if (typeof error?.processExitSignal === 'string') info.exitSignal = error.processExitSignal

  return info
}

export function isUnattributedClaudeCodeExit(error?: RawErrorSource): boolean {
  const exit = getClaudeCodeExitInfo(error)

  if (!exit || exit.category !== 'unknown' || !exit.reference.trim()) return false

  if (exit.exitCode !== undefined) return Number.isSafeInteger(exit.exitCode) && exit.exitCode !== 0

  return error?.processExitCode == null && !!exit.exitSignal?.trim()
}

/**
 * Errors nested inside a serialized AI SDK wrapper may be partial. Readers tolerate absent
 * `message`/`stack` while preserving normalized provider facts when present.
 */
function unwrapNestedErrors(error: RawErrorSource): RawErrorSource[] {
  if (hasRetryWrapperFields(error)) {
    const lastError = error.lastError
    const attempts = error.errors

    return [lastError, ...(Array.isArray(attempts) ? attempts : [])].filter(isRawErrorSource)
  }

  return hasRepairWrapperFields(error) ? [error.originalError].filter(isRawErrorSource) : []
}

/** `statusCode` or `status`, numeric or a numeric string. Unparseable values count as absent. */
function readStructuredStatus(value: unknown): number | undefined {
  if (!isRawErrorSource(value)) return undefined
  const status = value.statusCode ?? value.status
  const parsed = typeof status === 'number' ? status : typeof status === 'string' ? parseInt(status, 10) : undefined

  return typeof parsed === 'number' && !Number.isNaN(parsed) ? parsed : undefined
}

/**
 * The model / provider ids from a locally raised resolution failure ("Cannot resolve modelId…").
 * Main rejects those before any provider call, so the ids are the only layer detail the user can
 * act on — a provider 404 body already names the model in its own text. Null for anything else.
 */
export function getLocalModelResolutionFailure(
  error?: RawErrorSource
): { providerId?: string; modelId?: string } | null {
  const message = typeof error?.message === 'string' ? error.message : ''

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

  const providerIdMatch = /^Provider with id '(.+)' not found$/s.exec(message)
  if (providerIdMatch) return { providerId: providerIdMatch[1] }

  // Format 4: "Model with id 'provider/model' not found" (DataApiErrorFactory.notFound)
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
export function getErrorHttpStatus(error: RawErrorSource): number | undefined {
  const outer = readStructuredStatus(error)

  if (outer !== undefined) return outer

  if (!hasRetryWrapperFields(error)) return undefined
  const terminalStatus = readStructuredStatus(error.lastError)

  return terminalStatus !== undefined && terminalStatus >= 500 && terminalStatus < 600 ? terminalStatus : undefined
}

export function getProviderAuthenticationFailure(error?: RawErrorSource): { providerId: string } | null {
  if (!error) return null

  if (error.i18nKey === 'chat.provider_sign_in_required' && typeof error.providerId === 'string') {
    return { providerId: error.providerId }
  }

  // ACP agents may preserve only the gateway's error text when wrapping an HTTP response.
  const text = getSafeProviderErrorMessage(error)
  const providerId = /Authentication required for provider "([^"\r\n]+)"\./.exec(text)?.[1]

  if (providerId) return { providerId }
  const terminal = unwrapNestedErrors(error)[0]

  return terminal ? getProviderAuthenticationFailure(terminal) : null
}

function isLocalAgentHostRequiredError(error: RawErrorSource): boolean {
  if (error.code === 'LOCAL_AGENT_HOST_REQUIRED') return true
  const cause = error.cause

  if (isRawErrorSource(cause) && isLocalAgentHostRequiredError(cause)) {
    return true
  }

  if (unwrapNestedErrors(error).some((nested) => isLocalAgentHostRequiredError(nested))) {
    return true
  }

  const message = typeof error.message === 'string' ? error.message.trim() : ''

  return (
    /^(?:(?:IpcError|Error):\s*)*[\w .-]+\s+requires\s+(?:ZCode Desktop \/ zcode CLI|amp CLI)\s+to be installed\b/i.test(
      message
    ) || /^(?:(?:IpcError|Error):\s*)*[\w .-]+\s+需要先安装\s+(?:ZCode Desktop \/ zcode CLI|amp CLI)/i.test(message)
  )
}

function isLocalAgentAuthenticationMessage(error: RawErrorSource): boolean {
  const message = typeof error.message === 'string' ? error.message.trim() : ''

  if (!message) return false

  if (/api.?key/i.test(message)) return false

  return /^(?:(?:IpcError|Error):\s*)*(?:Authentication required|No authentication method selected)\b/i.test(message)
}

function classifyRawError(error?: RawErrorSource, providerId?: string): ErrorClassification {
  const authentication = getProviderAuthenticationFailure(error)

  if (authentication) {
    return {
      category: 'auth',
      i18nKey: 'error.chat.provider_sign_in_required',
      navTarget: `/settings/provider?id=${encodeURIComponent(authentication.providerId)}`
    }
  }

  const providerSuffix = providerId ? `?id=${encodeURIComponent(providerId)}` : ''

  const classify = (category: ErrorCategory): ErrorClassification => ({
    category,
    i18nKey: `error.diagnosis.${category}`,
    navTarget: navTargetFor(category, providerSuffix)
  })

  if (!error || error.errorSource === 'local') return classify('unknown')

  const errorMessage = typeof error.message === 'string' ? error.message : ''

  if (
    /model is not supported when using Codex with a ChatGPT account/i.test(
      [errorMessage, getSafeProviderErrorMessage(error)].join('\n')
    )
  ) {
    return {
      category: 'model',
      i18nKey: 'error.diagnosis.codex_model_unsupported',
      navTarget: '/settings/local-agents?id=codex'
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

  if (isErrorCategory(error.providerErrorCategory) && error.providerErrorCategory !== 'unknown') {
    return classify(error.providerErrorCategory)
  }

  // Checked before text classification: the unknown-text fallback would reclassify this local
  // resolution failure as `bad_request` ("请求错误… If you changed model settings, reset them").
  const localFailure = getLocalModelResolutionFailure(error)

  if (localFailure) {
    const model = classify('model')

    return localFailure.providerId && !localFailure.modelId ? { ...model, navTarget: '/settings/provider' } : model
  }

  const numStatus = getErrorHttpStatus(error)

  const responseBodyText = typeof error.responseBody === 'string' ? error.responseBody : ''
  let dataText = ''

  if (error.data !== undefined && error.data !== null) {
    try {
      dataText = typeof error.data === 'string' ? error.data : JSON.stringify(error.data)
    } catch {
      // Ignore non-serializable provider data.
    }
  }

  const category = classifyErrorCategory({
    text: [errorMessage, responseBodyText, dataText].filter(Boolean).join('\n'),
    status: numStatus,
    finishReason: String(error.finishReason ?? '')
  })

  if (
    hasRetryWrapperFields(error) &&
    readStructuredStatus(error) === undefined &&
    classifyErrorCategory({ finishReason: String(error.finishReason ?? '') }) === 'unknown'
  ) {
    const terminal = error.lastError

    const terminalCategory =
      terminal && typeof terminal === 'object' && !Array.isArray(terminal) && 'providerErrorCategory' in terminal
        ? terminal.providerErrorCategory
        : undefined

    // A retry wrapper's copied prose cannot override its terminal attempt's normalized identity.
    if (isErrorCategory(terminalCategory) && terminalCategory !== 'unknown') return classify(terminalCategory)
  }

  if (category !== 'unknown' && category !== 'bad_request') return classify(category)

  // Prefer a specific diagnosis over a generic request failure in another attempt.
  let nestedRecovery: ErrorClassification | null = null

  for (const nested of unwrapNestedErrors(error)) {
    const nestedClassification = classifyRawError(nested, providerId)

    if (nestedClassification.category !== 'unknown' && nestedClassification.category !== 'bad_request') {
      return nestedClassification
    }

    if (!nestedRecovery && nestedClassification.navTarget) nestedRecovery = nestedClassification
  }

  if (nestedRecovery) return nestedRecovery

  if (category === 'unknown' && error.streamStage === 'response-stream' && !error.i18nKey) {
    return classify('stream')
  }

  return classify(category)
}

export function classifyError(error?: SerializedError, providerId?: string): ErrorClassification {
  return classifyRawError(error, providerId)
}
