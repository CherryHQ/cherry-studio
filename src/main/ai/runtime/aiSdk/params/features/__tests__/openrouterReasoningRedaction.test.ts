import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { type LanguageModelMiddleware, wrapLanguageModel } from 'ai'
import { describe, expect, it } from 'vitest'

import { openrouterReasoningFeature } from '@cherrystudio/model-runtime/runtime'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

const PROMPT: LanguageModelV3CallOptions['prompt'] = [{ role: 'user', content: [{ type: 'text', text: 'Question' }] }]

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined }
}

async function openrouterReasoningMiddleware(): Promise<LanguageModelMiddleware[]> {
  const middlewares: LanguageModelMiddleware[] = []
  const scope = { sdkConfig: { providerId: SystemProviderIds.openrouter } } as never
  expect(openrouterReasoningFeature.applies?.(scope)).toBe(true)
  for (const plugin of openrouterReasoningFeature.contributeModelAdapters?.(scope) ?? []) {
    await plugin.configureContext?.({ middlewares } as never)
  }
  return middlewares
}

function reasoningModel(reasoning: string): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'fixture',
    modelId: 'openrouter-fixture',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [
        { type: 'reasoning', text: reasoning },
        { type: 'text', text: 'Visible reply' }
      ],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: USAGE,
      warnings: []
    }),
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'reasoning-start', id: 'r-0' })
          controller.enqueue({ type: 'reasoning-delta', id: 'r-0', delta: reasoning })
          controller.enqueue({ type: 'reasoning-end', id: 'r-0' })
          controller.enqueue({ type: 'text-start', id: 't-0' })
          controller.enqueue({ type: 'text-delta', id: 't-0', delta: 'Visible reply' })
          controller.enqueue({ type: 'text-end', id: 't-0' })
          controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: USAGE })
          controller.close()
        }
      })
    })
  }
}

describe('openrouter reasoning redaction markers', () => {
  const reasoning = 'First [REDACTED] second [REDACTED] third'

  it('removes every redaction marker from generated reasoning text', async () => {
    const wrapped = wrapLanguageModel({
      model: reasoningModel(reasoning),
      middleware: await openrouterReasoningMiddleware()
    })
    const result = await wrapped.doGenerate({ prompt: PROMPT })
    const part = result.content.find((item) => item.type === 'reasoning')
    expect(part).toMatchObject({ type: 'reasoning', text: 'First  second  third' })
  })

  it('removes every redaction marker from streamed reasoning deltas', async () => {
    const wrapped = wrapLanguageModel({
      model: reasoningModel(reasoning),
      middleware: await openrouterReasoningMiddleware()
    })
    const { stream } = await wrapped.doStream({ prompt: PROMPT })
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of stream) parts.push(part)
    const delta = parts
      .filter(
        (part): part is Extract<LanguageModelV3StreamPart, { type: 'reasoning-delta' }> =>
          part.type === 'reasoning-delta'
      )
      .map((part) => part.delta)
      .join('')
    expect(delta).toBe('First  second  third')
  })
})
