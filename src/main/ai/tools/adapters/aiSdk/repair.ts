import { asSchema, safeParseJSON, safeValidateTypes } from '@ai-sdk/provider-utils'
import {
  InvalidToolInputError,
  jsonSchema,
  type JSONSchema7,
  Output,
  type ToolCallRepairFunction,
  type ToolSet
} from 'ai'
import { and, createRetryableModel, finishReason, result } from 'ai-retry/language-model'

import { type AiPlugin, createExecutor } from '@cherrystudio/ai-core'
import type { StringKeys } from '@cherrystudio/ai-core/provider'
import { isGenUiToolName, repairGenUiInput } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'

import type { AppProviderSettingsMap } from '../../../types'
import { createMcpJsonSchemaValidator } from './mcpSchema'

const logger = loggerService.withContext('repairToolCall')

const SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies'
])
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
const SCHEMA_VALUES = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contentSchema'
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function defineOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function stripPropertyNamesFromMap(map: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  let changed = false
  for (const [key, entry] of Object.entries(map)) {
    const next = stripPropertyNames(entry)
    defineOwnProperty(result, key, next)
    if (next !== entry) changed = true
  }
  return changed ? result : map
}

function stripPropertyNamesFromList(list: unknown[]): unknown[] {
  let changed = false
  const result = list.map((entry) => {
    const next = stripPropertyNames(entry)
    if (next !== entry) changed = true
    return next
  })
  return changed ? result : list
}

function stripPropertyNames<T>(schema: T): T {
  if (!isPlainObject(schema)) return schema

  const result: Record<string, unknown> = {}
  let changed = false
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'propertyNames') {
      changed = true
      continue
    }
    let next = value
    if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
      next = stripPropertyNamesFromMap(value)
    } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
      next = stripPropertyNamesFromList(value)
    } else if (SCHEMA_VALUES.has(key)) {
      next = Array.isArray(value) ? stripPropertyNamesFromList(value) : stripPropertyNames(value)
    }
    defineOwnProperty(result, key, next)
    if (next !== value) changed = true
  }

  return (changed ? result : schema) as T
}

type AppProviderId = StringKeys<AppProviderSettingsMap>

export interface AiRepairContext<T extends AppProviderId = AppProviderId> {
  /** Same provider id as the main request — repair stays on the same model. */
  providerId: T
  /** Provider settings for the same provider; passed straight to ai-core. */
  providerSettings: AppProviderSettingsMap[T]
  /** Same model id as the main request. */
  modelId: string
  /** Per-call headers from the owning chat request. */
  headers?: Record<string, string | undefined>
  signal?: AbortSignal
  retryInvalidOutput?: boolean
  /** Reuse the request's usage middleware so repair is its own invocation. */
  getUsagePlugins?: () => AiPlugin[]
}

export function createAiRepair<T extends AppProviderId>(ctx: AiRepairContext<T>): ToolCallRepairFunction<ToolSet> {
  return async ({ toolCall, tools, error, inputSchema }) => {
    if (!InvalidToolInputError.isInstance(error)) return null

    let schemaJson: JSONSchema7
    try {
      schemaJson = await inputSchema({ toolName: toolCall.toolName })
    } catch {
      return null
    }

    const schema = asSchema(tools[toolCall.toolName].inputSchema)
    let validate: (value: unknown) => Promise<unknown | undefined>
    if (schema.validate) {
      validate = async (value) => {
        const result = await safeValidateTypes({ value, schema })
        return result.success ? result.value : undefined
      }
    } else {
      try {
        const validator = createMcpJsonSchemaValidator(schemaJson)
        validate = async (value) => {
          const result = validator(value)
          return result.success ? result.value : undefined
        }
      } catch (err) {
        logger.warn('AI repair cannot validate the tool JSON Schema', err as Error, {
          toolName: toolCall.toolName,
          toolCallId: toolCall.toolCallId
        })
        return null
      }
    }

    const isGenUi = isGenUiToolName(toolCall.toolName)
    const validateCandidate = (candidate: unknown) =>
      validate(isGenUi ? (repairGenUiInput(candidate) ?? candidate) : candidate)

    /** Canonical input, or undefined when the value does not fit the tool schema. */
    const canonicalize = async (value: unknown): Promise<unknown> => {
      const candidates = [value]
      if (typeof value === 'string') {
        const reparsed = await safeParseJSON({ text: value })
        if (reparsed.success) candidates.push(reparsed.value)
      }

      for (const candidate of candidates) {
        const direct = await validateCandidate(candidate)
        if (direct !== undefined) return direct
        if (
          typeof candidate === 'object' &&
          candidate !== null &&
          !Array.isArray(candidate) &&
          Object.keys(candidate).length === 1 &&
          'arguments' in candidate
        ) {
          const unwrapped = await validateCandidate(candidate.arguments)
          if (unwrapped !== undefined) return unwrapped
        }
      }
      return undefined
    }

    const inputStr = typeof toolCall.input === 'string' ? toolCall.input : JSON.stringify(toolCall.input)

    const parsedInput = await safeParseJSON({ text: inputStr })
    const canonicalInput = parsedInput.success ? await canonicalize(parsedInput.value) : undefined
    if (canonicalInput !== undefined) {
      logger.info('Repaired tool call without AI', {
        toolName: toolCall.toolName,
        toolCallId: toolCall.toolCallId
      })
      return { ...toolCall, input: JSON.stringify(canonicalInput) }
    }

    const prompt = [
      `The previous tool call had invalid arguments. Produce a corrected JSON object that matches the schema, preserving the original intent.`,
      ``,
      `Tool: ${toolCall.toolName}`,
      `Original arguments: ${inputStr}`,
      `Validation error: ${error.message}`
    ].join('\n')

    const retryInvalidArguments = and(
      finishReason('stop'),
      result(async ({ content }, { current }) => {
        if (current.options.abortSignal?.aborted) return false
        const text = content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
        const parsed = await safeParseJSON({ text })
        return !parsed.success || (await canonicalize(parsed.value)) === undefined
      })
    ).retry({ maxAttempts: 2 })
    let repaired: unknown
    try {
      const executor = await createExecutor<AppProviderSettingsMap, T>(
        ctx.providerId,
        ctx.providerSettings,
        ctx.getUsagePlugins?.()
      )
      const repairOutputSchema = stripPropertyNames(schemaJson)
      const generated = await executor.generateText(
        {
          model: ctx.modelId,
          headers: ctx.headers,
          abortSignal: ctx.signal,
          prompt,
          // Strip `propertyNames` from outbound repair schemas (rejected by strict grammar compilers like NVIDIA);
          // local `canonicalize` still enforces the original `schemaJson`.
          output: Output.object({ schema: jsonSchema(repairOutputSchema) })
        },
        ctx.retryInvalidOutput
          ? (model) => createRetryableModel({ model, retries: [retryInvalidArguments] })
          : undefined
      )
      repaired = generated.output
    } catch (err) {
      logger.warn('AI repair generateText failed', err as Error, {
        toolName: toolCall.toolName,
        toolCallId: toolCall.toolCallId
      })
      return null
    }

    if (repaired === undefined || repaired === null) {
      logger.warn('AI repair returned no structured output', {
        toolName: toolCall.toolName,
        toolCallId: toolCall.toolCallId
      })
      return null
    }

    const validated = await canonicalize(repaired)
    if (validated === undefined) {
      logger.warn('AI repair returned invalid structured output', {
        toolName: toolCall.toolName,
        toolCallId: toolCall.toolCallId
      })
      return null
    }

    logger.info('Repaired tool call via AI', {
      toolName: toolCall.toolName,
      toolCallId: toolCall.toolCallId
    })
    return { ...toolCall, input: JSON.stringify(validated) }
  }
}
