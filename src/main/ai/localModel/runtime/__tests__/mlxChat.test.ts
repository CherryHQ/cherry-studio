import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { MlxGenerationRequest } from '../../capabilities/llm/protocol'
import { disposeMlx, generateMlx as generate } from '../utilityEntries/mlxChat'

let binding: string
const request: MlxGenerationRequest = {
  engine: 'mlx',
  get bindingPath() {
    return binding
  },
  modelPath: 'model.safetensors',
  messages: [{ role: 'user', text: 'Weather in Paris?' }],
  tools: [{ name: 'weather', parameters: { type: 'object' } }],
  thinking: true,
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
          toolCalls:[{status:'ok',name:'weather',arguments:{city:'Paris'}}]}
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
  const result = await generateMlx(request, new AbortController().signal, emit)
  expect(emit.mock.calls.flat()).toEqual([
    { type: 'context_info', effectiveContextSize: 4096, backend: 'metal', slots: 1 },
    { type: 'reasoning', delta: 'thinking' },
    { type: 'text', delta: 'Checking' }
  ])
  expect(result).toMatchObject({
    finishReason: 'tool-calls',
    usage: { inputTokens: 128, outputTokens: 12 },
    toolCalls: [{ name: 'weather', params: { city: 'Paris' } }]
  })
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
      if (event.type === 'reasoning') controller.abort()
    })
  ).rejects.toMatchObject({ name: 'AbortError' })
})

function generateMlx(input: MlxGenerationRequest, signal: AbortSignal, emit: Parameters<typeof generate>[2]) {
  return generate(input, signal, emit, async () => ({ backend: 'metal', slots: 1 }))
}
