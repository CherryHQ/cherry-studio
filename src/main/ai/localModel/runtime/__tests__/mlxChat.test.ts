import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { MlxGenerationRequest } from '../../engines/mlx/adapter'
import openMlx, { disposeMlx, generateMlx } from '../../engines/mlx/executor'

let binding: string
const request: MlxGenerationRequest = {
  engine: 'mlx',
  get bindingPath() {
    return binding
  },
  releaseId: 'test-release',
  modelPath: 'model.safetensors',
  stream: true,
  prompt: [{ role: 'user', content: [{ type: 'text', text: 'Weather in Paris?' }] }],
  tools: [{ type: 'function', name: 'weather', inputSchema: { type: 'object' } }],
  providerOptions: { 'local-llm': { reasoningEffort: 'medium' } },
  runtime: { maxContextSize: 8192, sampling: { temperature: 0, topP: 1, topK: 20, presencePenalty: 0 } }
}

beforeEach(async () => {
  binding = path.join(await mkdtemp(path.join(tmpdir(), 'mlx-chat-')), 'binding.cjs')
  await writeFile(
    binding,
    `
    exports.Qwen3Tokenizer = { fromPretrained: async () => ({ applyChatTemplate: () => [1,2] }) }
    exports.Qwen35Model = { load: async () => ({
      contextLimits: () => ({effectiveWindowTokens:4096}),
      expandedPromptTokenCount: () => 128,
      chatStreamSessionStart: async (messages, config, send) => {
        send(null, {text:'thinking',isReasoning:true})
        send(null, {text:'Checking<'})
        send(null, {text:'tool_call>weather</tool_call>'})
        const done = {done:true,text:'Checking',promptTokens:128,numTokens:12,
          toolCalls:[{id:'mlx-call',status:'ok',name:'weather',arguments:{city:'Paris'}}]}
        if (!config.tools) return {cancel:()=>send(null, {...done,finishReason:'cancelled'})}
        send(null, done)
        return {cancel(){}}
      },
      dispose() {}
    }) }
  `
  )
})

afterEach(async () => {
  await disposeMlx()
  await rm(path.dirname(binding), { recursive: true, force: true })
})

it('streams reasoning and text once and returns parsed calls without exposing split tool markup', async () => {
  const emit = vi.fn()
  const session = await openMlx(request, new AbortController().signal)
  expect(session.info).toEqual({ engine: 'mlx', backend: 'metal', effectiveContextSize: 4096 })
  const result = await session.generate(request, new AbortController().signal, emit)
  expect(emit.mock.calls.flat()).toMatchObject([
    { type: 'reasoning-start' },
    { type: 'reasoning-delta', delta: 'thinking' },
    { type: 'reasoning-end' },
    { type: 'text-start' },
    { type: 'text-delta', delta: 'Checking' },
    { type: 'text-end' },
    { type: 'tool-call', toolCallId: 'mlx-call', toolName: 'weather', input: '{"city":"Paris"}' },
    { type: 'finish', finishReason: { unified: 'tool-calls' } }
  ])
  expect(result.usage).toMatchObject({ inputTokens: { total: 128 }, outputTokens: { total: 12 } })
})

it('collects ordered SDK content without duplicating deltas in non-streaming mode', async () => {
  const emit = vi.fn()
  const result = await generateMlx({ ...request, stream: false }, new AbortController().signal, emit)
  expect(emit).not.toHaveBeenCalled()
  expect(result.content).toEqual([
    { type: 'reasoning', text: 'thinking' },
    { type: 'text', text: 'Checking' },
    { type: 'tool-call', toolCallId: 'mlx-call', toolName: 'weather', input: '{"city":"Paris"}' }
  ])
  expect(result.finishReason.unified).toBe('tool-calls')
})

it('applies the input limit to the expanded prompt', async () => {
  await expect(
    generateMlx({ ...request, maxInputTokens: 100 }, new AbortController().signal, vi.fn())
  ).rejects.toMatchObject({ code: 'context_overflow' })
})

it('cancels even when the signal arrives before native code returns the stream handle', async () => {
  const controller = new AbortController()
  await expect(
    generateMlx({ ...request, tools: undefined }, controller.signal, (event) => {
      if (event.type === 'reasoning-delta') controller.abort()
    })
  ).rejects.toMatchObject({ name: 'AbortError' })
})
