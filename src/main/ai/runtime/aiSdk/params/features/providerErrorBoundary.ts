import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { APICallError, type LanguageModelMiddleware } from 'ai'
import { isPlainObject } from 'es-toolkit'

import { definePlugin, isContextOverflowError } from '@cherrystudio/ai-core'
import { mcpServerService } from '@data/services/McpServerService'
import {
  getSafeProviderErrorMessage,
  ProviderContextOverflowError,
  ProviderToolSchemaError
} from '@shared/ai/providerError'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

export function isCloudGenerationConflict(error: unknown): error is APICallError {
  if (!APICallError.isInstance(error) || error.statusCode !== 409) return false
  const code = error.responseHeaders?.['cherry-error-code']
  return code === 'REQUEST_ALREADY_COMPLETED' || code === 'REQUEST_OUTCOME_UNKNOWN' || code === 'REQUEST_IN_PROGRESS'
}

export function toolRejectionText(error: APICallError): string {
  return error.message.slice(0, 16384) + '\n' + (error.responseBody ?? '').slice(0, 16384)
}

export function rejectedToolName(error: APICallError): string | undefined {
  const body = error.requestBodyValues
  if (!isPlainObject(body) || !Array.isArray(body.tools)) return
  const text = toolRejectionText(error)
  const indices = new Set(Array.from(text.matchAll(/tools\[(\d+)\]/gi), (match) => Number(match[1])))
  const declarations = new Set(
    Array.from(text.matchAll(/function_?declarations\[(\d+)\]/gi), (match) => Number(match[1]))
  )
  const nested = /function_?declarations/i.test(text)
  if (indices.size > 1 || (nested ? declarations.size !== 1 : indices.size !== 1)) return
  const [index = 0] = indices
  const [declaration] = declarations
  const tool = body.tools[index]
  const list = tool?.functionDeclarations ?? tool?.function_declarations
  if (nested !== Array.isArray(list)) return
  const name = nested ? list[declaration]?.name : (tool?.function?.name ?? tool?.name)
  return typeof name === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(name) ? name : undefined
}

interface BoundaryOptions {
  trustedToolIdentities?: ReadonlyMap<string, { toolName: string; mcpServerName?: string }>
  allowLocalMcpLookup?: boolean
}

function enrichToolSchemaError(error: APICallError, options?: BoundaryOptions) {
  if (!options?.trustedToolIdentities && !options?.allowLocalMcpLookup) return error
  if (error instanceof ProviderToolSchemaError || !/(schema|parameters|depth|nest)/i.test(toolRejectionText(error)))
    return error
  const name = rejectedToolName(error)
  if (!name) return error
  const identity = options.trustedToolIdentities?.get(name)
  if (identity) return new ProviderToolSchemaError(error, identity.toolName, identity.mcpServerName)
  if (!options.allowLocalMcpLookup) return error
  const parts = parseFunctionCallToolName(name)
  if (!parts) return new ProviderToolSchemaError(error, name)
  const toolName = parts.toolPart.replace(/_[0-9a-f]{20}$/, '')
  if (/^cherry[-_]tools$/.test(parts.serverPart)) return new ProviderToolSchemaError(error, toolName)
  let server = parts.serverPart
  if (toolName === parts.toolPart) {
    try {
      const id = server.replace(
        /^([a-f0-9]{8})_([a-f0-9]{4})_([a-f0-9]{4})_([a-f0-9]{4})_([a-f0-9]{12})$/i,
        '$1-$2-$3-$4-$5'
      )
      server = getSafeProviderErrorMessage({ message: mcpServerService.getById(id).name }) || server
    } catch {
      // The wire segment is still useful for remote or no longer configured servers.
    }
  }
  return new ProviderToolSchemaError(error, toolName, server)
}

export function normalizeProviderError(error: unknown, options?: BoundaryOptions): unknown {
  // The SDK retries 409 by default, but another generation could duplicate work already accepted.
  if (isCloudGenerationConflict(error)) {
    return new APICallError({ ...error, message: error.message, isRetryable: false })
  }
  if (APICallError.isInstance(error) && (error.statusCode === 400 || error.statusCode === 422)) {
    const enriched = enrichToolSchemaError(error, options)
    if (enriched instanceof ProviderToolSchemaError) return enriched
  }
  if (error instanceof ProviderContextOverflowError || !isContextOverflowError(error)) return error

  const apiError = APICallError.isInstance(error) ? error : undefined
  const payload = typeof error === 'object' && error ? (error as Record<string, unknown>) : undefined
  const statusCode = apiError
    ? apiError.statusCode
    : typeof payload?.status === 'number'
      ? payload.status
      : typeof payload?.statusCode === 'number'
        ? payload.statusCode
        : undefined
  const message = apiError
    ? apiError.message
    : getSafeProviderErrorMessage({ data: error, message: error }) || 'Context length exceeded'
  return new ProviderContextOverflowError({
    ...apiError,
    message,
    statusCode,
    url: apiError?.url ?? '',
    requestBodyValues: apiError?.requestBodyValues,
    cause: apiError?.cause,
    isRetryable: false
  })
}

export function createProviderErrorBoundaryMiddleware(options?: BoundaryOptions): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    async wrapGenerate({ doGenerate }) {
      try {
        return await doGenerate()
      } catch (error) {
        throw normalizeProviderError(error, options)
      }
    },
    async wrapStream({ doStream }) {
      try {
        const result = await doStream()
        const boundary = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            controller.enqueue(
              part.type === 'error' ? { ...part, error: normalizeProviderError(part.error, options) } : part
            )
          }
        })
        void result.stream
          .pipeTo(boundary.writable, { preventAbort: true })
          .catch((error: unknown) => boundary.writable.abort(normalizeProviderError(error, options)).catch(() => {}))
        return { ...result, stream: boundary.readable }
      } catch (error) {
        throw normalizeProviderError(error, options)
      }
    }
  }
}

export function createProviderErrorBoundaryPlugin(options?: BoundaryOptions) {
  return definePlugin({
    name: 'provider-error-boundary',
    configureContext: (context) => {
      context.middlewares ??= []
      context.middlewares.push(createProviderErrorBoundaryMiddleware(options))
    }
  })
}

export const providerErrorBoundaryMiddleware = createProviderErrorBoundaryMiddleware()
export const providerErrorBoundaryPlugin = createProviderErrorBoundaryPlugin()
