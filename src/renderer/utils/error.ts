import { AISDKError, APICallError, type NoSuchToolError } from 'ai'
import { InvalidToolInputError } from 'ai'
import { type AxiosError, isAxiosError } from 'axios'
import { t } from 'i18next'
import type * as z from 'zod'
import { ZodError } from 'zod'

import { formatErrorDetails } from '@cherrystudio/ui/utils'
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
import { CliConfigError } from '@shared/cliConfig'
import {
  aiErrorCodes,
  aiErrorDetail,
  aiStreamAdmissionReason,
  isAgentSessionArchiveBusyError
} from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { extractHttpStatus, getToolArgumentParseDiagnostic } from '@shared/utils/errorCategory'
import { getSafeLocalErrorMessage } from '@shared/utils/localError'
import { safeSerialize } from '@shared/utils/serialize'

import { parseJSON } from './json'

export function formatErrorMessage(error: unknown): string {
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
}

export function getErrorMessage(error: unknown): string {
  const actionableMessage = getActionableAiErrorMessage(error)
  if (actionableMessage) return actionableMessage
  if (error instanceof CliConfigError) return t(error.key, error.params)
  if (error instanceof Error && error.message) {
    return error.message
  } else {
    return t('error.unknown')
  }
}

export function formatErrorMessageWithPrefix(
  error: unknown,
  prefix: string,
  { preservePrefix = false }: { preservePrefix?: boolean } = {}
): string {
  const actionableMessage = getActionableAiErrorMessage(error)
  if (actionableMessage) return actionableMessage
  const msg = getErrorMessage(error)
  const displayPrefix = preservePrefix
    ? prefix
    : prefix
        .trimEnd()
        .replace(/(?<!\.)\.$/, '')
        .replace(/。$/, '')
  return `${displayPrefix}: ${msg}`
}

function getActionableAiErrorMessage(error: unknown): string | undefined {
  const workspaceMessage = workspaceInstallDirectoryErrorMessage(error)
  if (workspaceMessage) return workspaceMessage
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
    case 'PROVIDER_DISABLED':
      return t('error.provider_disabled')
    default:
      return undefined
  }
}

export function isWorkspaceInstallDirectoryError(error: unknown): boolean {
  return error instanceof IpcError && error.code === aiErrorCodes.AI_AGENT_WORKSPACE_INSTALL_DIRECTORY
}

export function workspaceInstallDirectoryErrorMessage(error: unknown): string | undefined {
  if (!isWorkspaceInstallDirectoryError(error)) return undefined
  const data = (error as IpcError).data
  const directory = data && typeof data === 'object' && 'installDirectory' in data ? data.installDirectory : undefined
  return t('agent.session.workspace_selector.install_directory_refused', {
    directory: typeof directory === 'string' && directory ? ` (${directory})` : ''
  })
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
  if ('errors' in error) serializedError.errors = error.errors.map((nested) => serializeNestedProviderError(nested))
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
  // A root-level issue has an empty path; prefixing the separator would make it the first
  // character the user sees (": Invalid input: expected object, received null").
  const readableErrors = error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message
  )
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
 * - 如果序列化失败，返回错误信息
 *
 * @example
 * ```ts
 * safeToString(null)  // 'null'
 * safeToString('test')  // 'test'
 * safeToString(123)  // '123'
 * safeToString({a: 1})  // '{"a":1}'
 * ```
 */
export function safeToString(value: unknown): string {
  // 处理 null 和 undefined
  if (value == null) {
    return 'null'
  }

  // 字符串直接返回
  if (typeof value === 'string') {
    return value
  }

  // 数字、布尔值、bigint 等原始类型，安全用 String()
  if (typeof value !== 'object' && typeof value !== 'function') {
    return String(value)
  }

  // 处理对象（包括数组）
  if (typeof value === 'object') {
    // 处理函数
    if (typeof value === 'function') {
      return value.toString()
    }
    // 其他对象
    try {
      return JSON.stringify(value, getCircularReplacer())
    } catch (err) {
      return '[Unserializable: ' + err + ']'
    }
  }

  return String(value)
}

// 防止循环引用导致的 JSON.stringify 崩溃
function getCircularReplacer() {
  const seen = new WeakSet()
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

export function getErrorDetailStatusCode({ statusCode }: SerializedError): number | undefined {
  return typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
    ? statusCode
    : undefined
}

export function formatError(error: SerializedError): string {
  const statusCode = getErrorDetailStatusCode(error)
  const text = `${t('error.name')}: ${error.name}\n${t('error.message')}: ${error.message}\n${t('error.stack')}: ${error.stack}`
  return statusCode === undefined ? text : `${text}\n${t('error.statusCode')}: ${statusCode}`
}

export function formatAiSdkError(error: SerializedAiSdkError): string {
  let text = formatError(error) + '\n'
  if (error.cause) {
    text += `${t('error.cause')}: ${error.cause}\n`
  }
  if (isSerializedAiSdkApiCallError(error)) {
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

function retryProviderText(error: SerializedError): string | undefined {
  if (!isSerializedAiSdkRetryError(error)) return undefined
  const attempts = Array.isArray(error.errors) ? [...error.errors].reverse() : []
  // The terminal attempt decides the diagnosis: when its own detail is unusable (`429 null`), an earlier
  // attempt's text must not stand in for it.
  const terminal = error.lastError ?? attempts[0]
  if (!terminal || typeof terminal !== 'object' || Array.isArray(terminal)) return undefined
  return providerErrorText(terminal as SerializedError)
}

/** The provider's own error text. `message` degrades to the HTTP statusText ("Forbidden")
 *  whenever the body misses the SDK's error schema, so `responseBody` wins. */
export function providerErrorText(error: SerializedError | undefined): string {
  if (!error) return ''
  if (error.errorSource === 'local') return getSafeLocalErrorMessage(error.message)
  const payload = getSafeProviderErrorMessage({ responseBody: error.responseBody, data: error.data })
  if (payload) return payload
  // A retry error's own message wraps the terminal attempt's text (`Failed after 2 attempts. Last error: 429 null`),
  // so once there is a terminal attempt it alone decides, even when its detail is empty.
  const retryText = retryProviderText(error)
  if (retryText !== undefined) return retryText

  const message = error.message ?? ''
  const diagnostic = getToolArgumentParseDiagnostic(message)
  const prefix = diagnostic ? message.slice(0, message.indexOf(diagnostic)) : message
  const httpPayload = extractHttpStatus(prefix) !== undefined ? getSafeProviderErrorMessage({ message }) : ''
  const toolDiagnostic = diagnostic
    ? `${getSafeLocalErrorMessage(diagnostic.replace(/: JSON parsing failed$/i, ''))}: JSON parsing failed`
    : ''
  return httpPayload || toolDiagnostic || getSafeProviderErrorMessage({ message })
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
    return {
      name: error.name || null,
      message: error.message || null,
      stack: error.stack || null
    }
  }

  return {
    name: null,
    message: safeToString(error),
    stack: null
  }
}
