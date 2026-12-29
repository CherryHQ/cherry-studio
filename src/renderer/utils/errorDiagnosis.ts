import { dataApiService } from '@data/DataApiService'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { SerializedError } from '@renderer/types/error'
import { readDefaultModel } from '@renderer/utils/model'
import { isCompactionContentFilterError } from '@shared/ai/providerError'
import type { DiagnosisResult } from '@shared/data/types/uiParts'
import {
  classifyErrorCategory,
  isGroqServiceTierPermissionErrorMessage,
  isInvalidInlineImageMessage,
  isMcpErrorMessage,
  isProxyErrorMessage,
  isQuotaErrorMessage,
  parseInsufficientCreditMaxTokens
} from '@shared/utils/errorCategory'

const logger = loggerService.withContext('errorDiagnosis')

// Diagnosis types live in the shared layer (persisted on data-error parts).
// Re-exported so existing renderer importers keep compiling unchanged.
export type { DiagnosisResult, DiagnosisStep } from '@shared/data/types/uiParts'

export interface DiagnosisContext {
  errorSource?: string
  providerId?: string
  modelId?: string
}

// Name, code, and a truncated message only: provider failures can echo the request body.
function failureReason(error: unknown): string {
  const detail = error instanceof Error ? `${error.name}: ${error.message.slice(0, 120)}` : String(error).slice(0, 120)
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  return typeof code === 'string' && code ? `${detail} (code ${code})` : detail
}

async function requireDiagnosisPermission() {
  const key = 'app.privacy.data_collection.enabled'
  if ((await preferenceService.getAuthoritative(key)) !== true || preferenceService.getCachedValue(key) === false) {
    throw new Error(i18n.t('error.diagnosis.free_model_unavailable'))
  }
}

async function generateDiagnosis(system: string, prompt: string): Promise<string> {
  await requireDiagnosisPermission()
  const unavailable = () => new Error(i18n.t('error.diagnosis.default_model_unavailable'))
  const model = await readDefaultModel().catch((error: unknown) => {
    logger.warn('Unable to resolve the default model for AI diagnosis', { reason: failureReason(error) })
    return undefined
  })
  if (!model?.isEnabled) throw unavailable()
  const provider = await dataApiService.get(`/providers/${model.providerId}`).catch((error: unknown) => {
    logger.warn('Unable to load the diagnosis provider', { providerId: model.providerId, reason: failureReason(error) })
    return undefined
  })
  if (!provider?.isEnabled) throw unavailable()

  await requireDiagnosisPermission()
  const result = await ipcApi
    .request('ai.text.generate', {
      uniqueModelId: model.id,
      utilityTask: true,
      reasoningEffort: 'none',
      // Diagnosis only needs a short text answer, never tool calls.
      disableTools: true,
      system,
      prompt,
      // Surface the real failure: a retry may switch key or model and hide it.
      requestOptions: { maxRetries: 0 }
    })
    .catch((error: unknown) => {
      logger.warn('AI diagnosis request failed', { uniqueModelId: model.id, reason: failureReason(error) })
      return undefined
    })
  const text = result?.text.trim()
  if (!text) throw unavailable()
  return text
}

function buildContextHint(errorInfo: Record<string, unknown>, context?: DiagnosisContext): string {
  const messageText = String(errorInfo.message || '').toLowerCase()
  const responseBodyText = typeof errorInfo.responseBody === 'string' ? errorInfo.responseBody.toLowerCase() : ''
  const dataText = typeof errorInfo.data === 'string' ? errorInfo.data.toLowerCase() : ''
  const msg = [messageText, responseBodyText, dataText].filter(Boolean).join('\n')
  const status = Number(errorInfo.status) || 0
  const finishReason = String(errorInfo.finishReason ?? '').toLowerCase()
  const source = context?.errorSource || String(errorInfo.source || '')

  if (isCompactionContentFilterError(errorInfo)) {
    return `## Context\nThe provider's content filter blocked the automatic context compaction summarization request, NOT necessarily the user's message itself. Suggest retrying, editing and trimming the triggering message, switching to another model, or using /clear to start a fresh context. DO NOT suggest checking the API key or billing.\n`
  }

  if (['content-filter', 'content_filter', 'safety', 'recitation'].includes(finishReason)) {
    return `## Context\nThe provider's safety system blocked this response (finishReason=${finishReason}). Suggest rephrasing the prompt or removing sensitive content. DO NOT suggest checking the API key or billing.\n`
  }

  // Geo-block responses often use HTTP 403, so region signals must win over auth.
  if (
    msg.includes('unsupported_country') ||
    msg.includes('country, region') ||
    msg.includes('country/region') ||
    msg.includes('region not supported') ||
    msg.includes('not available in your region') ||
    msg.includes('not available in your country') ||
    msg.includes('not available in your location') ||
    msg.includes('not available in your area') ||
    msg.includes('not available in your territory') ||
    (msg.includes('territory') && (status === 403 || msg.includes('unsupported')))
  ) {
    const provider = errorInfo.provider || context?.providerId || 'the provider'
    return `## Context\n${provider} is blocking the request because the user's IP region is not supported. This is NOT an API-key issue. Suggest configuring an HTTP/SOCKS proxy in system settings, or switching to a provider available in the user's region. DO NOT suggest changing the API key.\n`
  }

  // Auth / API key issues (401). 403 is handled below — mirrors `classifyError`, which keeps
  // a refused request out of the invalid-key bucket.
  if (status === 401 || msg.includes('api_key') || msg.includes('unauthorized')) {
    const provider = errorInfo.provider || context?.providerId || 'the provider'
    return `## Context\nThe user is calling ${provider} API and got an authentication error. Cherry Studio lets users configure API keys per provider in provider settings.\n`
  }

  const serviceTierPermission =
    isGroqServiceTierPermissionErrorMessage(msg) &&
    classifyErrorCategory({ text: msg, status, finishReason }) === 'permission'

  // Explicit billing signals win over the HTTP 429 rate-limit default.
  // OpenRouter pre-authorises input + max_tokens: name the reservation vs the
  // affordable budget instead of reporting a generic exhausted quota (#25536).
  const creditReservation = parseInsufficientCreditMaxTokens(msg)
  if (creditReservation) {
    const provider = errorInfo.provider || context?.providerId || 'the provider'
    return `## Context\n${provider} pre-authorised input + max_tokens at the output price but the remaining credit only covers ${creditReservation.affordable} output tokens while the request asked for ${creditReservation.requested}. The balance is not necessarily zero. Suggest lowering Max Tokens (or retrying with fewer max_tokens), then topping up or switching providers if it persists. Name the requested ${creditReservation.requested} and affordable ${creditReservation.affordable} numbers. DO NOT report only "quota exhausted" and DO NOT suggest waiting or that retrying the same max_tokens will help.\n`
  }
  if (status === 402 || (!serviceTierPermission && isQuotaErrorMessage(msg))) {
    const provider = errorInfo.provider || context?.providerId || 'the provider'
    return `## Context\nThe user's quota or account balance is exhausted on ${provider}. Suggest checking billing on the provider's website, topping up, or switching to a different provider. DO NOT suggest waiting or retrying - this is not a transient issue.\n`
  }

  if (serviceTierPermission) {
    return `## Context\nGroq rejected the selected service tier because it is not available for this organization. Suggest opening Response settings > Service tier in the chat composer and selecting Standard (on_demand), or checking the organization's plan and service-tier access in Groq Billing > Plans. This message does not establish quota or balance exhaustion or an invalid API key. Do not recommend topping up or regenerating the key based on this message. Do not promise that changing tiers will make the request succeed.\n`
  }

  // 403 sits below region/quota, matching `classifyError`'s `permission` ordering.
  if (status === 403 || msg.includes('forbidden')) {
    const provider = errorInfo.provider || context?.providerId || 'the provider'
    return `## Context\n${provider} refused this request with HTTP 403. The API key was NOT rejected as invalid, so this is usually an account plan, key permission, or resource-access restriction rather than a wrong key. Read the provider's own error text in the error data before concluding. DO NOT tell the user their API key is invalid or suggest regenerating it unless the provider's error text says so.\n`
  }

  // A malformed inline image is a request error; "too many requests" in the same text is not a 429 (#25923).
  if (isInvalidInlineImageMessage(msg, status)) {
    const provider = errorInfo.provider || context?.providerId || 'the provider'
    return `## Context\n${provider} could not decode the inline image in this request: its data is not valid base64, often because it holds non-ASCII characters. This is a request error, so suggest checking the attachment and re-attaching or re-encoding the image. Do not suggest waiting out throttling, slowing requests, or switching models for higher limits.\n`
  }

  if (status === 429 || msg.includes('rate_limit') || msg.includes('rate limit') || msg.includes('too many requests')) {
    const provider = errorInfo.provider || context?.providerId || 'the provider'
    return `## Context\nThe user is hitting a rate limit on ${provider} due to too many requests in a short window. This is NOT a billing or quota issue - the user has not run out of credit. Suggest waiting briefly before retrying, slowing down request frequency, or switching to a model with a higher rate limit. DO NOT mention billing, recharging, top-up, or running out of quota.\n`
  }

  // Model not found
  if (status === 404 || msg.includes('model_not_found') || msg.includes('model not found')) {
    const model = errorInfo.modelId || context?.modelId || 'unknown'
    return `## Context\nModel "${model}" was not found. The model may be deprecated, the ID may be wrong, or the user's API plan may not include this model.\n`
  }

  // Truncated or malformed tool-call arguments (#26543): the model emitted tool JSON that failed
  // client-side validation (e.g. an `edit` call whose `edits` array stops mid-string), so the
  // turn failed before any tool executed. This is not a network interruption even when wrapped
  // in a stream banner or retry wrapper. Keep before the network/proxy branch, mirroring
  // `classifyErrorCategory`, which also classifies this as `parse`.
  if (msg.includes('invalid input for tool') && msg.includes('json parsing failed')) {
    return `## Context\nThe model emitted malformed tool-call JSON that failed client-side validation, so the tool was not executed. This is not a network interruption. Suggest retrying the request, simplifying a long multi-line tool payload, or switching models if it repeats. DO NOT suggest checking network stability, proxy settings, the API key, or billing.\n`
  }

  if (
    msg.includes('content_filter') ||
    msg.includes('content_policy') ||
    msg.includes('prohibited_content') ||
    msg.includes('responsible_ai') ||
    msg.includes('output_blocked') ||
    msg.includes('"safety"') ||
    msg.includes('recitation') ||
    msg.includes('blocked by safety')
  ) {
    return `## Context\nThe provider's safety system blocked this request or response due to content policy. Suggest rephrasing the prompt, removing sensitive content, or switching to a model with looser safety filters. DO NOT suggest checking the API key or billing.\n`
  }

  if (isMcpErrorMessage(msg)) {
    return `## Context\nMCP (Model Context Protocol) server error. Users manage MCP servers in MCP settings. Common issues: server not started, wrong configuration, connection timeout.\n`
  }

  if (
    msg.includes('context_length') ||
    msg.includes('context window') ||
    msg.includes('prompt is too long') ||
    msg.includes('input is too long') ||
    msg.includes('too many tokens')
  ) {
    return `## Context\nThe prompt exceeds the model's context window. Suggest clearing chat history, removing large attachments, or switching to a model with a larger context window. DO NOT suggest checking the API key.\n`
  }

  if (
    status === 413 ||
    /(?<!\bresponse\s+(?:body\s+)?)\bpayload (?:is )?too large/.test(msg) ||
    msg.includes('request entity too large') ||
    msg.includes('failed to buffer the request body: length limit exceeded')
  ) {
    return `## Context\nThe request payload is too large for an intermediate proxy or provider. Suggest starting a new topic, removing large attachments, or summarize conversation history before retrying. DO NOT suggest changing the API key or billing.\n`
  }

  // Network / proxy. Mirrors the Chromium `net::ERR_*` transport tokens the shared
  // classifier recognizes, so classified failures keep the transport context hint
  // instead of falling back to the generic AI diagnosis context.
  if (
    msg.includes('econnrefused') ||
    msg.includes('timeout') ||
    msg.includes('fetch failed') ||
    msg.includes('err_name_not_resolved') ||
    msg.includes('err_name_resolution_failed') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('err_network_changed') ||
    msg.includes('err_address_unreachable') ||
    msg.includes('err_connection_refused') ||
    msg.includes('err_connection_timed_out') ||
    msg.includes('err_connection_aborted') ||
    msg.includes('err_connection_reset') ||
    msg.includes('err_connection_closed') ||
    msg.includes('err_timed_out') ||
    isProxyErrorMessage(msg) ||
    msg.includes('certificate')
  ) {
    return `## Context\nNetwork or proxy error. Cherry Studio supports HTTP/SOCKS proxy configuration in system settings. The user may be behind a firewall or using a custom API endpoint.\n`
  }

  // Knowledge base
  if (msg.includes('embedding') || msg.includes('knowledge base')) {
    return `## Context\nKnowledge base / embedding error. Users create knowledge bases with documents and use embedding models for retrieval.\n`
  }

  // Generic
  return `## Context\nCherry Studio is an AI chat app connecting to LLM providers (OpenAI, Anthropic, Google, Ollama, etc.) with API keys. Error occurred during ${source || 'chat'}.\n`
}

function parseResponse(raw: string): DiagnosisResult {
  // Strip markdown code blocks if AI wraps response in ```json ... ```
  let cleaned = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/, '')

  // Try to extract JSON object if model returned extra text around it
  if (!cleaned.trimStart().startsWith('{')) {
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/)
    if (jsonMatch) {
      cleaned = jsonMatch[0]
    }
  }

  const parsed = JSON.parse(cleaned) as DiagnosisResult

  if (!parsed.summary || !Array.isArray(parsed.steps)) {
    throw new Error('Invalid diagnosis response format')
  }

  return {
    summary: parsed.summary,
    category: parsed.category || 'unknown',
    explanation: parsed.explanation || parsed.summary,
    steps: parsed.steps.map((s) => ({ text: typeof s === 'string' ? s : s.text }))
  }
}

export async function diagnoseError(
  error: SerializedError,
  language: string,
  context?: DiagnosisContext
): Promise<DiagnosisResult> {
  if (
    /pi-ai provider .* has no configured model|no_adapter: no adapter registered for provider/i.test(
      error.message ?? ''
    )
  ) {
    return {
      category: 'model',
      summary: i18n.t('error.diagnosis.native_model.summary'),
      explanation: i18n.t('error.diagnosis.native_model.explanation'),
      steps: [{ text: i18n.t('error.diagnosis.native_model.step') }]
    }
  }
  const errorBag = error as Record<string, unknown>
  const errorInfo: Record<string, unknown> = {
    name: error.name,
    message: error.message
  }

  const status = errorBag.statusCode ?? errorBag.status
  if (status) errorInfo.status = status

  if (context?.errorSource) errorInfo.source = context.errorSource

  const provider = context?.providerId ?? errorBag.provider ?? errorBag.providerId
  if (typeof provider === 'string' && provider) errorInfo.provider = provider

  const modelId = context?.modelId ?? errorBag.modelId
  if (typeof modelId === 'string' && modelId) errorInfo.modelId = modelId

  const cause = errorBag.cause
  if (cause && typeof cause === 'string') {
    errorInfo.cause = cause.slice(0, 400)
  }

  const responseBody = errorBag.responseBody
  if (responseBody && typeof responseBody === 'string') {
    errorInfo.responseBody = responseBody.slice(0, 800)
  }

  const data = errorBag.data
  if (data !== undefined && data !== null) {
    try {
      const dataString = typeof data === 'string' ? data : JSON.stringify(data)
      if (dataString) errorInfo.data = dataString.slice(0, 400)
    } catch {
      // Ignore non-serializable provider data.
    }
  }

  const finishReason = errorBag.finishReason
  if (finishReason && typeof finishReason === 'string') {
    errorInfo.finishReason = finishReason
  }

  const url = errorBag.url
  if (url && typeof url === 'string') {
    // Include API endpoint (strip query params for privacy)
    try {
      const parsed = new URL(url)
      errorInfo.endpoint = `${parsed.origin}${parsed.pathname}`
    } catch {
      // ignore invalid URLs
    }
  }

  // Build context hint based on error source
  const contextHint = buildContextHint(errorInfo, context)

  const prompt = `You are an error diagnosis assistant for Cherry Studio, an AI chat desktop app.
Analyze the error and return a JSON diagnosis in ${language}.

${contextHint}
## Output
Return ONLY valid JSON (no markdown, no code blocks):
{"summary":"one-line","category":"short error category","explanation":"2-3 sentences why this happened","steps":[{"text":"step 1"},{"text":"step 2"}]}

## Rules
- Write all values for summary, category, explanation, and steps[].text in ${language}, the user's language selected in settings
- 2-4 concrete steps, reference actual provider/model name from error
- No URLs, no links, no restart suggestion, plain text only
- Distinguish rate_limit (too many requests, transient, retry soon) from quota (billing/balance exhausted, not transient, must top up)
- Distinguish region (geo-block, fix by proxy/switching provider) from auth (API key issue)
- Distinguish permission (HTTP 403 or an explicit service-tier entitlement refusal, including HTTP 400) from auth (key itself rejected)
- For content (safety filter), suggest rephrasing, never billing/auth fixes

## Examples
Input: {"name":"APICallError","message":"invalid_api_key","status":401,"provider":"openai","modelId":"gpt-4"}
Output: {"summary":"OpenAI API key is invalid or expired","category":"auth","explanation":"The OpenAI server rejected the request because the API key is invalid, expired, or has been revoked.","steps":[{"text":"Open provider settings and check your OpenAI API key is correct"},{"text":"Verify the API key is still active in your OpenAI dashboard"}]}

Input: {"name":"APICallError","message":"Rate limit exceeded","status":429,"provider":"openai","modelId":"gpt-4"}
Output: {"summary":"OpenAI rate limit hit due to too many requests","category":"rate_limit","explanation":"The OpenAI server is throttling because the request rate exceeded the allowed limit for this model. This is not a billing issue.","steps":[{"text":"Wait a few seconds before sending the next request"},{"text":"Slow down concurrent or repeated requests to gpt-4"},{"text":"Switch to a model with a higher rate limit if this happens often"}]}

Input: {"name":"APICallError","message":"insufficient_quota: You exceeded your current quota","status":429,"provider":"openai"}
Output: {"summary":"OpenAI account balance is exhausted","category":"quota","explanation":"The OpenAI account has run out of available credit or quota, so further requests are rejected until the balance is topped up.","steps":[{"text":"Check the billing page of your OpenAI account and top up credit"},{"text":"Switch to another provider with available quota in provider settings"}]}

The examples above demonstrate structure only. Write all four diagnosis fields in ${language}.`

  const content = JSON.stringify(errorInfo)

  const response = await generateDiagnosis(prompt, content)
  try {
    return parseResponse(response)
  } catch {
    throw new Error(i18n.t('error.diagnosis.free_model_unavailable'))
  }
}

export async function classifyErrorByAI(error: SerializedError, language: string): Promise<string> {
  const prompt = `You are an error diagnosis assistant for Cherry Studio. Summarize this error in one sentence (max 30 words) in ${language}. Return ONLY the summary text, no JSON, no markdown, no quotes.`
  const content = `Error: ${error.name}: ${error.message}`

  // The inline AI-summary button is the production caller for this path, so route it through the
  // same context hints as `diagnoseError` instead of sending the bare message. The hint is a
  // static string selected locally from the error fields; the sent content stays name + message.
  const errorBag = error as Record<string, unknown>
  const errorInfo: Record<string, unknown> = { name: error.name, message: error.message }
  const status = errorBag.statusCode ?? errorBag.status
  if (status) errorInfo.status = status
  if (typeof errorBag.finishReason === 'string') errorInfo.finishReason = errorBag.finishReason
  if (typeof errorBag.responseBody === 'string') errorInfo.responseBody = errorBag.responseBody.slice(0, 800)
  if (errorBag.data !== undefined && errorBag.data !== null) {
    try {
      const dataString = typeof errorBag.data === 'string' ? errorBag.data : JSON.stringify(errorBag.data)
      if (dataString) errorInfo.data = dataString.slice(0, 400)
    } catch {
      // Ignore non-serializable provider data.
    }
  }
  const contextHint = buildContextHint(errorInfo)

  return generateDiagnosis(`${prompt}\n\n${contextHint}`, content)
}
