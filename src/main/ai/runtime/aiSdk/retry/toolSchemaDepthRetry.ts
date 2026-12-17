import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError, wrapLanguageModel } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { application } from '@application'
import { loggerService } from '@logger'
import { getTerminalModelError } from '@main/ai/utils/retryError'
import { boundToolSchemaDepth, measureJsonContainerDepth } from '@main/ai/utils/toolSchema'
import { t } from '@main/i18n'
import { ProviderToolSchemaError } from '@shared/ai/providerError'

import { rejectedToolName, toolRejectionText } from '../params/features/providerErrorBoundary'

const logger = loggerService.withContext('ToolSchemaDepthRetry')

function parseToolSchemaDepthRejection(error: APICallError) {
  if (error.statusCode !== 400 && error.statusCode !== 422) return
  const text = toolRejectionText(error)
  if (!/\btools?\b|functionDeclarations|input_schema|parameters/i.test(text)) return
  const match =
    /nests? deeper than (?:the )?(?:limit|max(?:imum)?) of (\d+)|exceeds? (?:the )?(?:max(?:imum)? )?(?:schema )?(?:nesting )?depth(?: limit)?(?: of)? (\d+)|(?:nesting|schema) depth[^\d\n]{0,40}(\d+)/i.exec(
      text
    )
  if (!match && !/nested too deeply|nests? deeper than|exceeds? (?:the )?(?:maximum )?(?:nesting )?depth/i.test(text))
    return
  const limit = Number(match?.[1] ?? match?.[2] ?? match?.[3])
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 12
}

async function warnSkippedTool(error: APICallError, name: string) {
  const tool =
    error instanceof ProviderToolSchemaError ? [error.mcpServerName, error.toolName].filter(Boolean).join(' / ') : name
  try {
    await application.get('NotificationService').publish(
      {
        eventKey: 'tool-schema-depth:' + crypto.randomUUID(),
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

function canSkip({ tools, prompt, toolChoice }: LanguageModelV3CallOptions, name: string) {
  if (!tools?.some((tool) => tool.type === 'function' && tool.name === name)) return false
  if (tools.length === 1 && (toolChoice?.type === 'required' || toolChoice?.type === 'tool')) return false
  return !prompt.some(
    (message) =>
      (message.role === 'assistant' || message.role === 'tool') &&
      message.content.some(
        (part) => (part.type === 'tool-call' || part.type === 'tool-result') && part.toolName === name
      )
  )
}

export function toolSchemaDepthRetry(maxRetries: number): Retryable<LanguageModel> {
  const repairs = new WeakMap<LanguageModel, { base: LanguageModel; round: number; target: number }>()
  return ({ current, attempts }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted || attempts.length > maxRetries) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error)) return
    const limit = parseToolSchemaDepthRejection(error)
    const { tools } = current.options
    if (!limit || !tools?.length) return
    const previous = repairs.get(current.model)
    const round = (previous?.round ?? 0) + 1
    if (round > 3) return
    const skip = round === 3 ? rejectedToolName(error) : undefined
    if (round === 3 && (!skip || !canSkip(current.options, skip))) return
    let target: number
    if (previous) {
      target = skip ? previous.target : Math.min(previous.target, Math.max(4, previous.target - 2))
    } else {
      const deepest = Math.max(
        ...tools.map((tool) => (tool.type === 'function' ? measureJsonContainerDepth(tool.inputSchema) : 0))
      )
      if (!deepest) return
      target = deepest > limit ? limit : Math.max(4, deepest - 2)
    }
    const base = previous?.base ?? current.model
    // ai-retry does not merge tools or toolChoice. Apply each repair to the original call at the model boundary.
    const model = wrapLanguageModel({
      model: base,
      middleware: {
        specificationVersion: 'v3',
        transformParams: async ({ params }) => {
          const updated = params.tools
            ?.filter((tool) => !skip || tool.name !== skip)
            .map((tool) => {
              if (tool.type !== 'function') return tool
              const { schema, collapsed } = boundToolSchemaDepth(tool.inputSchema, target)
              if (!collapsed) return tool
              const repaired = { ...tool, inputSchema: schema }
              if (repaired.strict) delete repaired.strict
              return repaired
            })
          if (skip) await warnSkippedTool(error, skip)
          const reset = params.toolChoice?.type === 'tool' && params.toolChoice.toolName === skip
          return { ...params, tools: updated, toolChoice: reset ? { type: 'auto' } : params.toolChoice }
        }
      }
    })
    repairs.set(model, { base, round, target })
    return { model, options: current.options, maxAttempts: maxRetries + 1 }
  }
}
