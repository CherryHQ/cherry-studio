import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError, wrapLanguageModel } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { application } from '@application'
import { loggerService } from '@logger'
import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { getTerminalModelError } from '@main/ai/utils/retryError'
import { boundToolSchemaDepth, measureJsonContainerDepth } from '@main/ai/utils/toolSchema'
import { t } from '@main/i18n'
import { ProviderToolSchemaError } from '@shared/ai/providerError'

import { rejectedToolName, toolRejectionText } from '../params/features/providerErrorBoundary'
import { withoutInlineUi, type CustomToolChoiceConstraint } from './chatAutoToolChoiceRetry'

const logger = loggerService.withContext('ToolSchemaDepthRetry')

function parseToolSchemaDepthRejection(error: APICallError) {
  if (error.statusCode !== 400 && error.statusCode !== 422) return
  const text = toolRejectionText(error)
  if (!/\btools?\b|function_?declarations|input_schema|parameters/i.test(text)) return
  const match =
    /nests? deeper than (?:the )?(?:limit|max(?:imum)?) of (\d+)|exceeds? (?:the )?(?:max(?:imum)? )?(?:schema )?(?:nesting )?depth(?: limit)?(?: of)? (\d+)|(?:nesting|schema) depth[^\d\n]{0,40}(\d+)/i.exec(
      text
    )
  if (!match && !/nested too deeply|nests? deeper than|exceeds? (?:the )?(?:maximum )?(?:nesting )?depth/i.test(text))
    return
  const limit = Number(match?.[1] ?? match?.[2] ?? match?.[3])
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 12
}

async function warnSkippedTool(error: APICallError, name: string, eventKey: string) {
  const tool =
    error instanceof ProviderToolSchemaError ? [error.mcpServerName, error.toolName].filter(Boolean).join(' / ') : name
  try {
    await application.get('NotificationService').publish(
      {
        eventKey,
        category: 'system',
        kind: 'tool-schema-warning',
        title: t('ai.tool_schema.skipped_title'),
        message: t('ai.tool_schema.depth_skipped_message', { tool }),
        createdAt: Date.now()
      },
      { source: 'assistant' }
    )
  } catch (cause) {
    logger.warn('Failed to publish tool schema warning', { cause })
  }
}

function canSkip(
  { tools, prompt, toolChoice }: LanguageModelV3CallOptions,
  name: string,
  custom: CustomToolChoiceConstraint | undefined
) {
  if (!tools?.some((tool) => tool.type === 'function' && tool.name === name)) return false
  if (toolChoice?.type === 'tool' && toolChoice.toolName === name) return false
  if (custom === 'unknown-mandatory' || (typeof custom === 'object' && custom.name === name)) return false
  if (tools.length === 1 && (custom || toolChoice?.type === 'required' || toolChoice?.type === 'tool')) return false
  return !prompt.some(
    (message) =>
      (message.role === 'assistant' || message.role === 'tool') &&
      message.content.some(
        (part) => (part.type === 'tool-call' || part.type === 'tool-result') && part.toolName === name
      )
  )
}

export function toolSchemaDepthRetry(
  maxRetries: number,
  constraints: WeakMap<LanguageModel, CustomToolChoiceConstraint | undefined>
): Retryable<LanguageModel> {
  const repairs = new WeakMap<
    LanguageModel,
    { base: LanguageModel; round: number; target: number; tools: NonNullable<LanguageModelV3CallOptions['tools']> }
  >()
  return ({ current, attempts }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted || attempts.length > maxRetries) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error)) return
    const limit = parseToolSchemaDepthRejection(error)
    const previous = repairs.get(current.model)
    const tools = previous?.tools ?? current.options.tools
    if (!limit || !tools?.length) return
    const round = (previous?.round ?? 0) + 1
    if (round > 3) return
    const base = previous?.base ?? current.model
    let target: number
    if (previous) {
      target = Math.min(previous.target, Math.max(4, previous.target - 2))
    } else {
      const deepest = Math.max(
        ...tools.map((tool) => (tool.type === 'function' ? measureJsonContainerDepth(tool.inputSchema) : 0))
      )
      if (!deepest) return
      target = deepest > limit ? limit : Math.max(4, deepest - 2)
    }
    let changed = false
    const repaired = tools.map((tool) => {
      if (round === 3 || tool.type !== 'function') return tool
      const { schema, collapsed } = boundToolSchemaDepth(tool.inputSchema, target)
      if (!collapsed) return tool
      changed = true
      const updated = { ...tool, inputSchema: schema }
      if (updated.strict) delete updated.strict
      return updated
    })
    const skip = changed ? undefined : rejectedToolName(error)
    if (!changed && (!skip || !constraints.has(base) || !canSkip(current.options, skip, constraints.get(base)))) return
    const warningEventKey = skip ? `tool-schema-depth:${crypto.randomUUID()}` : undefined
    let warned = false
    // ai-retry does not merge tools. Apply each repair to the original call at the model boundary.
    const model = wrapLanguageModel({
      model: base,
      middleware: {
        specificationVersion: 'v3',
        transformParams: async ({ params }) => {
          const updated = skip ? repaired.filter((tool) => tool.name !== skip) : repaired
          if (skip && warningEventKey && !warned) {
            warned = true
            await warnSkippedTool(error, skip, warningEventKey)
          }
          return {
            ...params,
            prompt: skip === GEN_UI_TOOL_NAME ? withoutInlineUi(params.prompt) : params.prompt,
            tools: updated
          }
        }
      }
    })
    repairs.set(model, { base, round: skip ? 3 : round, target, tools: repaired })
    return { model, options: current.options, maxAttempts: maxRetries + 1 }
  }
}
