import { AISDKError, APICallError, type NoSuchToolError } from 'ai'
import { InvalidToolInputError } from 'ai'
import { type AxiosError, isAxiosError } from 'axios'
import { t } from 'i18next'
import type * as z from 'zod'
import { ZodError } from 'zod'

import { type AgentServerError, AgentServerErrorSchema } from '@renderer/types/agent'
import type {
  AiSdkErrorUnion,
  SerializedAiSdkError,
  SerializedAiSdkInvalidToolInputError,
  SerializedAiSdkNoSuchToolError,
  SerializedError
} from '@renderer/types/error'
import { isSerializedAiSdkApiCallError, isSerializedAiSdkRetryError } from '@renderer/types/error'
import { getSafeProviderErrorMessage, serializeNestedProviderError } from '@shared/ai/providerError'
import { aiErrorDetail, aiStreamAdmissionReason, isAgentSessionArchiveBusyError } from '@shared/ipc/errors/ai'
import { CliConfigError } from '@shared/utils/cliConfig'
import { getSafeLocalErrorMessage } from '@shared/utils/localError'
import { safeSerialize } from '@shared/utils/serialize'

import { formatErrorDetails } from './errorDetails'
import { parseJSON } from './json'

export { getErrorDetails } from './errorDetails'

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- UI catch handlers pass arbitrary rejections; Zod, Axios and AgentServer guards select known formats before the generic diagnostic formatter.
export function formatErrorMessage(error: unknown): string {
  try {
    if (error instanceof CliConfigError) return t(error.key, error.params)
    if (error instanceof ZodError) {
      return formatZodError(error)
    }
    if (isAxiosError(error)) {
      return formatAxiosError(error)
    }
    const parseResult = AgentServerErrorSchema.safeParse(error)
    if (parseResult.success) {
      return formatAgentServerError(parseResult.data)
    }
    return formatErrorDetails(error)
  } catch {
    return t('error.unknown')
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Catch handlers and PromiseSettledResult.reason can contain any value; IPC guards and Error checks select a user-facing message.
export function getErrorMessage(error: unknown): string {
  const actionableMessage = getActionableAiErrorMessage(error)
  if (actionableMessage) return actionableMessage
  if (error instanceof CliConfigError) return t(error.key, error.params)
  if (error instanceof Error) {
    try {
      const message = error.message
      if (typeof message === 'string' && message) return message
    } catch {
      return t('error.unknown')
    }
  }
  return t('error.unknown')
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Mutation catch handlers pass raw rejections; actionable IPC errors and getErrorMessage validate what can become notification text.
export function formatErrorMessageWithPrefix(error: unknown, prefix: string): string {
  const actionableMessage = getActionableAiErrorMessage(error)
  if (actionableMessage) return actionableMessage
  const msg = getErrorMessage(error)
  return `${prefix}: ${msg}`
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Raw mutation failures reach this helper; IPC error-code and reason guards select only recognized localized guidance.
function getActionableAiErrorMessage(error: unknown): string | undefined {
  if (isAgentSessionArchiveBusyError(error)) return t('recycle_bin.move.blocked_generation')
  switch (aiStreamAdmissionReason(error)) {
    case 'SINGLE_MODEL_REQUIRED':
      return t('message.error.stream_admission.single_model_required')
    case 'TARGET_NOT_IN_LIVE_GROUP':
      return t('message.error.stream_admission.target_not_in_live_group')
    case 'MODEL_ALREADY_IN_LIVE_GROUP':
      return t('message.error.stream_admission.model_already_in_live_group')
    case 'EXECUTION_NOT_READY':
      return t('message.error.stream_admission.execution_not_ready')
    case 'EXECUTION_CHANGED':
      return t('message.error.stream_admission.execution_changed')
    case 'TOPIC_BUSY':
      return t('message.error.stream_admission.topic_busy')
    default:
      return undefined
  }
}

export const isTimeoutError = (error: any): boolean => {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return true
  }

  const cause = error?.cause
  if (cause instanceof DOMException && cause.name === 'TimeoutError') {
    return true
  }

  return false
}

export const isAbortError = (error: any): boolean => {
  // Timeout errors should not be treated as user-initiated aborts
  if (isTimeoutError(error)) {
    return false
  }

  // Convert message to string for consistent checking
  const errorMessage = String(error?.message || '')

  // 检查错误消息
  if (errorMessage === 'Request was aborted.') {
    return true
  }

  // 检查是否为 DOMException 类型的中止错误
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true
  }

  // 检查 OpenAI 特定的错误结构
  if (
    error &&
    typeof error === 'object' &&
    errorMessage &&
    (errorMessage === 'Request was aborted.' || errorMessage.includes('signal is aborted without reason'))
  ) {
    return true
  }

  return false
}

// TODO: format
export const formatMcpError = (error: { message: string }) => {
  return error.message
}

const getBaseError = (error: Error) => {
  return {
    name: error.name ?? null,
    message: error.message ?? null,
    stack: error.stack ?? null,
    cause: error.cause ? String(error.cause) : null
  } as const
}

const serializeInvalidToolInputError = (error: InvalidToolInputError): SerializedAiSdkInvalidToolInputError => {
  const baseError = getBaseError(error)
  return {
    ...baseError,
    toolName: error.toolName,
    toolInput: error.toolInput
  } satisfies SerializedAiSdkInvalidToolInputError
}

const serializeNoSuchToolError = (error: NoSuchToolError): SerializedAiSdkNoSuchToolError => {
  const baseError = getBaseError(error)
  return {
    ...baseError,
    toolName: error.toolName ?? null,
    availableTools: error.availableTools ?? null
  } satisfies SerializedAiSdkNoSuchToolError
}

export const serializeError = (error: AiSdkErrorUnion): SerializedError => {
  const unknownError: unknown = error
  if (APICallError.isInstance(unknownError)) return serializeNestedProviderError(unknownError) as SerializedError

  // 统一所有可能的错误字段
  const serializedError: SerializedError = {
    name: error.name ?? null,
    message: error.message ?? null,
    stack: error.stack ?? null,
    cause: safeSerialize(error.cause)
  }

  if ('url' in error) serializedError.url = error.url
  if ('requestBodyValues' in error) serializedError.requestBodyValues = safeSerialize(error.requestBodyValues)
  if ('statusCode' in error) serializedError.statusCode = error.statusCode ?? null
  if ('responseBody' in error && error.responseBody) {
    const body = parseJSON(error.responseBody)
    if (body) {
      // try to parse internal msg
      const message = body.message || body.msg
      if (message) {
        if (serializedError.message === null) {
          serializedError.message = message
        } else {
          serializedError.message += ' ' + message
        }
      }
      serializedError.responseBody = JSON.stringify(body, null, 2)
    } else {
      serializedError.responseBody = error.responseBody
    }
  }
  if ('isRetryable' in error) serializedError.isRetryable = error.isRetryable
  if ('data' in error) serializedError.data = safeSerialize(error.data)
  if ('responseHeaders' in error) serializedError.responseHeaders = error.responseHeaders ?? null
  if ('statusText' in error) serializedError.statusText = error.statusText ?? null
  if ('parameter' in error) serializedError.parameter = error.parameter
  if ('value' in error) serializedError.value = safeSerialize(error.value)
  if ('content' in error) serializedError.content = safeSerialize(error.content)
  if ('role' in error) serializedError.role = error.role
  if ('prompt' in error) serializedError.prompt = safeSerialize(error.prompt)
  if ('toolName' in error) serializedError.toolName = error.toolName
  if ('toolInput' in error) serializedError.toolInput = error.toolInput
  if ('text' in error) serializedError.text = error.text ?? null
  if ('originalMessage' in error) serializedError.originalMessage = safeSerialize(error.originalMessage)
  if ('response' in error) serializedError.response = safeSerialize(error.response)
  if ('usage' in error) serializedError.usage = safeSerialize(error.usage)
  if ('finishReason' in error) serializedError.finishReason = error.finishReason ?? null
  if ('modelId' in error) serializedError.modelId = error.modelId
  if ('modelType' in error) serializedError.modelType = error.modelType
  if ('providerId' in error) serializedError.providerId = error.providerId
  if ('availableProviders' in error) serializedError.availableProviders = error.availableProviders
  if ('availableTools' in error) serializedError.availableTools = error.availableTools ?? null
  if ('reason' in error) serializedError.reason = error.reason
  if ('lastError' in error) serializedError.lastError = serializeNestedProviderError(error.lastError)
  if ('errors' in error) serializedError.errors = error.errors.map(serializeNestedProviderError)
  if ('originalError' in error)
    serializedError.originalError = InvalidToolInputError.isInstance(error.originalError)
      ? serializeInvalidToolInputError(error.originalError)
      : serializeNoSuchToolError(error.originalError)
  if ('functionality' in error) serializedError.functionality = error.functionality
  if ('provider' in error) serializedError.provider = error.provider

  return serializedError
}
/**
 * 格式化 Zod 验证错误信息为可读的字符串
 * @param error - Zod 验证错误对象
 * @param title - 可选的错误标题，会作为前缀添加到错误信息中
 * @returns 格式化后的错误信息字符串。
 */
export const formatZodError = (error: z.ZodError, title?: string) => {
  const readableErrors = error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
  const errorMessage = readableErrors.join('\n')
  return title ? `${title}: \n${errorMessage}` : errorMessage
}

/**
 * 将任意值安全地转换为字符串
 * @param value - 需要转换的值，unknown 类型
 * @returns 转换后的字符串
 *
 * @description
 * 该函数可以安全地处理以下情况:
 * - null 和 undefined 会被转换为 'null'
 * - 字符串直接返回
 * - 原始类型(数字、布尔值、bigint等)使用 String() 转换
 * - 对象和数组会尝试使用 JSON.stringify 序列化，并处理循环引用
 * - 如果序列化失败，返回固定的不可序列化标记
 *
 * @example
 * ```ts
 * safeToString(null)  // 'null'
 * safeToString('test')  // 'test'
 * safeToString(123)  // '123'
 * safeToString({a: 1})  // '{"a":1}'
 * ```
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Error diagnostics may contain arbitrary values and throwing serialization hooks; formatting must always return text.
export function safeToString(value: unknown): string {
  if (value == null) {
    return 'null'
  }

  if (typeof value === 'string') {
    return value
  }

  try {
    return typeof value === 'object' ? (JSON.stringify(value, getCircularReplacer()) ?? 'null') : String(value)
  } catch {
    return '[Unserializable]'
  }
}

// 防止循环引用导致的 JSON.stringify 崩溃
function getCircularReplacer() {
  const seen = new WeakSet()
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.stringify passes arbitrary nested values to this cycle-detection replacer.
  return (_key: string, value: unknown) => {
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) {
        return '[Circular]'
      }
      seen.add(value)
    }
    return value
  }
}

export function formatError(error: SerializedError): string {
  return `${t('error.name')}: ${error.name}\n${t('error.message')}: ${error.message}\n${t('error.stack')}: ${error.stack}`
}

export function formatAiSdkError(error: SerializedAiSdkError): string {
  let text = formatError(error) + '\n'
  if (error.cause) {
    text += `${t('error.cause')}: ${error.cause}\n`
  }
  if (isSerializedAiSdkApiCallError(error)) {
    if (error.statusCode) {
      text += `${t('error.statusCode')}: ${error.statusCode}\n`
    }
    if (error.url) {
      text += `${t('error.requestUrl')}: ${error.url}\n`
    }
    if (error.requestBodyValues !== null) {
      const requestBodyValues = safeToString(error.requestBodyValues)
      text += `${t('error.requestBodyValues')}: ${requestBodyValues}\n`
    }
    if (error.responseHeaders) {
      text += `${t('error.responseHeaders')}: ${JSON.stringify(error.responseHeaders, null, 2)}\n`
    }
    if (error.responseBody) {
      text += `${t('error.responseBody')}: ${error.responseBody}\n`
    }
    if (error.data) {
      const data = safeToString(error.data)
      text += `${t('error.data')}: ${data}\n`
    }
  }

  return text.trim()
}

function retryProviderText(error: SerializedError): string {
  if (!isSerializedAiSdkRetryError(error)) return ''
  const attempts = Array.isArray(error.errors) ? [...error.errors].reverse() : []
  for (const nested of [error.lastError, ...attempts]) {
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue
    const text = providerErrorText(nested as SerializedError)
    if (text) return text
  }
  return ''
}

/** The provider's own error text. `message` degrades to the HTTP statusText ("Forbidden")
 *  whenever the body misses the SDK's error schema, so `responseBody` wins. */
export function providerErrorText(error: SerializedError | undefined): string {
  if (!error) return ''
  if (error.errorSource === 'local') return getSafeLocalErrorMessage(error.message)
  const payload = getSafeProviderErrorMessage({ responseBody: error.responseBody, data: error.data })
  return payload || retryProviderText(error) || getSafeProviderErrorMessage({ message: error.message })
}

export const formatAgentServerError = (error: AgentServerError) =>
  `${t('common.error')}: ${error.error.code} ${error.error.message}`
export const formatAxiosError = (error: AxiosError) => {
  if (!error.response) {
    return `${t('common.error')}: ${t('error.no_response')}`
  }

  const { status, statusText } = error.response

  return `${t('common.error')}: ${status} ${statusText}`
}

/**
 * Safely serialize an unknown error to SerializedError format.
 * Used specifically for health check error handling.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Model checks reject IPC errors, SDK errors or arbitrary values; guarded detail recovery and safeToString normalize them for diagnostics.
export function serializeHealthCheckError(error: unknown): SerializedError {
  // The `ai.*` IpcApi routes wrap a provider failure as an IpcError carrying the
  // full SerializedError (statusCode, responseBody, AI SDK subtype) in `data` — main
  // already ran serializeError, and the AISDKError instance is gone across IPC. Prefer
  // it so the connection-check popup shows real provider detail, not just `message`.
  const aiDetail = aiErrorDetail(error)
  if (aiDetail) {
    return aiDetail
  }

  if (AISDKError.isInstance(error)) {
    return serializeError(error)
  }

  if (error instanceof Error) {
    try {
      const { name, message, stack } = error
      return {
        name: typeof name === 'string' ? name || null : null,
        message: typeof message === 'string' ? message || null : null,
        stack: typeof stack === 'string' ? stack || null : null
      }
    } catch {
      return { name: null, message: '[Unserializable]', stack: null }
    }
  }

  return {
    name: null,
    message: safeToString(error),
    stack: null
  }
}
