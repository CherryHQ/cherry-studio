import type { LanguageModelV3 } from '@ai-sdk/provider'
import { asSchema, safeParseJSON, safeValidateTypes } from '@ai-sdk/provider-utils'
import {
  InvalidToolInputError,
  jsonSchema,
  type JSONSchema7,
  Output,
  type ToolCallRepairFunction,
  type ToolSet,
  wrapLanguageModel
} from 'ai'
import { and, createRetryableModel, finishReason, result } from 'ai-retry/language-model'

import { type AiPlugin, createExecutor } from '@cherrystudio/ai-core'
import type { StringKeys } from '@cherrystudio/ai-core/provider'
import { isGenUiToolName, repairGenUiInput } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'

import type { AppProviderSettingsMap } from '../../../types'
import { createMcpJsonSchemaValidator } from './mcpSchema'

const logger = loggerService.withContext('repairToolCall')

/** Total tokens from one usage field, in either flat (`number`) or V3 nested (`{ total }`) shape. */
function readTokenTotal(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value)
  if (value && typeof value === 'object' && 'total' in value) {
    const total = (value as { total?: unknown }).total
    return typeof total === 'number' && Number.isFinite(total) ? Math.max(0, total) : 0
  }
  return 0
}

/** Total tokens for one generation attempt, from flat generateText usage or V3 attempt usage. */
function readUsageTotalTokens(usage: unknown): number {
  if (!usage || typeof usage !== 'object') return 0
  const record = usage as Record<string, unknown>
  const totalTokens = readTokenTotal(record.totalTokens)
  return totalTokens > 0 ? totalTokens : readTokenTotal(record.inputTokens) + readTokenTotal(record.outputTokens)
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
  /**
   * Reports each repair generation attempt's total tokens to the owning
   * stream's auxiliary budget counter — including attempts discarded by the
   * invalid-output retry, which are billed and persisted like the final one.
   * Without this the in-loop token budget never charges repair usage.
   */
  onAuxiliaryTokenUsage?: (totalTokens: number) => void
  /**
   * Whether the owning task's token budget is already exhausted by the
   * charges reported so far (including the attempt that just billed).
   * Consulted before every billed repair generation and by the
   * invalid-output retry predicate, so an exhausted cap never starts
   * another generation.
   */
  isTokenBudgetExhausted?: () => boolean
  /**
   * Throws the owning task's budget error when its token budget is
   * exhausted. Called before every billed repair generation so the
   * refusal happens before the provider call, not after it.
   */
  assertCanGenerate?: () => void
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

    // When the charges reported so far already exhaust the task budget, the
    // budget error must surface as this repair's terminal outcome: returning
    // `null` instead would let the loop bill another main model call (which
    // carries the invalid tool input) before `stopWhen` can trip. The assert
    // throws the canonical budget error; without one wired, fall through to
    // the historical null return.
    const throwIfTokenBudgetExhausted = () => {
      if (ctx.isTokenBudgetExhausted?.()) ctx.assertCanGenerate?.()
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
        // The attempt that just returned has already been charged to the
        // task budget (the tracking middleware sits under this retry
        // layer). When that charge exhausts the cap, accept the invalid
        // result instead of starting another billed generation.
        if (ctx.isTokenBudgetExhausted?.()) return false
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
      // Charge every billed attempt, not just the generation that finally
      // succeeds: with invalid-output retry the first attempt can be billed
      // and persisted, then discarded, while `generated.usage` only reports
      // the last attempt. The tracking middleware sits under the retryable
      // model, so each attempt's usage is reported as it completes — an
      // attempt already charged stays charged even if a later attempt fails.
      let chargedAttemptTokens = 0
      const chargeAttempt = (usage: unknown): void => {
        if (!ctx.onAuxiliaryTokenUsage) return
        const totalTokens = readUsageTotalTokens(usage)
        if (totalTokens <= 0) return
        chargedAttemptTokens += totalTokens
        ctx.onAuxiliaryTokenUsage(totalTokens)
      }
      const trackAttempts = (model: LanguageModelV3): LanguageModelV3 =>
        ctx.onAuxiliaryTokenUsage || ctx.isTokenBudgetExhausted || ctx.assertCanGenerate
          ? wrapLanguageModel({
              model,
              middleware: {
                specificationVersion: 'v3',
                wrapGenerate: async ({ doGenerate }) => {
                  // Defense in depth alongside the retry predicate: refuse
                  // BEFORE the provider call so no attempt (first or retry)
                  // is billed once the task budget is exhausted.
                  ctx.assertCanGenerate?.()
                  const attempt = await doGenerate()
                  chargeAttempt(attempt.usage)
                  return attempt
                }
              }
            })
          : model
      const generated = await executor.generateText(
        {
          model: ctx.modelId,
          headers: ctx.headers,
          abortSignal: ctx.signal,
          prompt,
          output: Output.object({ schema: jsonSchema(schemaJson) })
        },
        ctx.retryInvalidOutput
          ? (model) => createRetryableModel({ model: trackAttempts(model), retries: [retryInvalidArguments] })
          : ctx.onAuxiliaryTokenUsage || ctx.isTokenBudgetExhausted || ctx.assertCanGenerate
            ? trackAttempts
            : undefined
      )
      repaired = generated.output
      // Fallback for executors that never ran the model through the tracking
      // middleware above: charge the reported usage once, as before.
      if (chargedAttemptTokens === 0) chargeAttempt(generated.usage)
    } catch (err) {
      // A budget refusal thrown by the tracking middleware lands here too;
      // re-assert so it propagates as the terminal budget error instead of
      // being downgraded to a plain repair failure (`return null`).
      throwIfTokenBudgetExhausted()
      logger.warn('AI repair generateText failed', err as Error, {
        toolName: toolCall.toolName,
        toolCallId: toolCall.toolCallId
      })
      return null
    }

    if (repaired === undefined || repaired === null) {
      throwIfTokenBudgetExhausted()
      logger.warn('AI repair returned no structured output', {
        toolName: toolCall.toolName,
        toolCallId: toolCall.toolCallId
      })
      return null
    }

    const validated = await canonicalize(repaired)
    if (validated === undefined) {
      throwIfTokenBudgetExhausted()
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
