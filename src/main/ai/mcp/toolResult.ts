import { isDeepStrictEqual } from 'node:util'

import type { JsonSchemaValidator, Tool } from '@modelcontextprotocol/client'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import type { CallToolResult } from '@modelcontextprotocol/server'

// Forwarded and recovered results can arrive without the SDK call that captured their output validator.
const outputValidators = new WeakMap<object, JsonSchemaValidator<unknown>>()

export function validateStructuredContent(name: string, result: CallToolResult, schema: Tool['outputSchema']): void {
  if (!schema) return
  if (result.structuredContent === undefined)
    throw new Error(`Tool ${name} did not return its declared structured content`)
  let validate = outputValidators.get(schema)
  if (!validate) {
    validate = new CfWorkerJsonSchemaValidator().getValidator(schema)
    outputValidators.set(schema, validate)
  }
  const checked = validate(result.structuredContent)
  if (!checked.valid)
    throw new Error(checked.errorMessage || `Structured content for ${name} failed outputSchema validation`)
}

/** Serve an AI-SDK text/json tool output as MCP text content; the inverse of `mcpResultToModelOutput`. */
export function modelOutputToMcpResult(
  output: { type: 'text'; value: string } | { type: 'json'; value: unknown }
): CallToolResult {
  return { content: [{ type: 'text', text: output.type === 'text' ? output.value : JSON.stringify(output.value) }] }
}

/** v1 accepts only objects in structuredContent; its text fallback carries other JSON values. */
export function mcpLegacyResult(result: CallToolResult) {
  const { structuredContent, ...rest } = result
  return {
    ...rest,
    content: mcpModelContent(result),
    ...(structuredContent !== null && typeof structuredContent === 'object' && !Array.isArray(structuredContent)
      ? { structuredContent: structuredContent as Record<string, unknown> }
      : {})
  }
}

/** Include structured results in model-visible content without repeating a server's JSON text fallback. */
export function mcpModelContent<T extends { type: string }>(result: {
  content: T[]
  structuredContent?: unknown
}): Array<T | { type: 'text'; text: string }> {
  if (result.structuredContent === undefined) return result.content
  const alreadyIncluded = result.content.some((part) => {
    if (part.type !== 'text' || !('text' in part) || typeof part.text !== 'string') return false
    try {
      return isDeepStrictEqual(JSON.parse(part.text), result.structuredContent)
    } catch {
      return false
    }
  })
  return alreadyIncluded
    ? result.content
    : [...result.content, { type: 'text', text: JSON.stringify(result.structuredContent) }]
}
