import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { create } from 'tar'
import { expect, it, vi } from 'vitest'

import type { RyzenGenerationRequest } from '../../../engines/ryzenHybridBridge/adapter'
import { disposeLlm, llmHandlers } from '../inferenceLlmHandlers'

// A broken, unrelated binding must not prevent a Ryzen session from starting.
vi.mock('../../../engines/llamaServer/executor', () => {
  throw new Error('Unexpected llama.cpp executor import')
})

it.skipIf(process.platform === 'win32')(
  'verifies a native package, reuses the bridge and releases its process on cancellation',
  { tags: ['native/macos'] },
  async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'engine-'))
    onTestFinished(async () => {
      await disposeLlm()
      await rm(dir, { recursive: true, force: true })
    })
    const source = `#!/usr/bin/env node
const mode=process.argv[process.argv.indexOf('--mode')+1]
if(!process.argv.includes('--prefix-cache')||!['split','gpu'].includes(mode))process.exit(1)
for(const flag of ['--flm','--npu-model','--flm-worker','--xclbin-folder']){
 if(process.argv.includes(flag)!==(mode==='split'))process.exit(1)
}
const lines=require('node:readline').createInterface({input:process.stdin})
let calls=0
console.log(JSON.stringify({ready:true}))
lines.on('line',line=>{
 const {prompt,inputLimit,maxTokens,sampling,stopSequences,detectLoops,stopAfterToolCalls,thinkingBudget}=JSON.parse(line)
 if(!detectLoops||stopSequences[0]!=='END'||sampling.seed!==42||sampling.minP!==0.05)process.exit(1)
 if(stopAfterToolCalls!==prompt.includes('<tools>')||thinkingBudget!==(prompt.endsWith('<think>\\n')?(stopAfterToolCalls?1024:4096):0))process.exit(1)
 if(sampling.repeatPenalty!==1.05||sampling.topK!==20||sampling.topP!==0.9||sampling.temperature!==0||sampling.frequencyPenalty!==0.2||sampling.presencePenalty!==0.5)process.exit(1)
 if(prompt.includes('budget-test')){
   const thinking=prompt.endsWith('<think>\\n')
   const prefix=prompt.includes('partial')?'隐私</think>16':''
   if(!thinking && (maxTokens!==(prefix?904:3976)||prompt.includes('隐私')||prompt.includes('仍在思考')))process.exit(1)
   const delta=thinking?(prefix||'仍在思考'):prompt.endsWith('16')?'件':'16件'
   console.log(JSON.stringify({delta}))
   console.log(JSON.stringify({input:8,generated:thinking?maxTokens:2,length:thinking}))
   return
 }
 if(prompt.includes('<tools>')){
   if(!prompt.includes('"name":"get_weather"')||!prompt.includes('<function=get_weather>')||!prompt.includes('<tool_response>')||!prompt.includes('rain'))process.exit(1)
   const pieces=['计划</think>\\n<to','ol_call>\\n<function=get_weather>\\n<parameter=city>\\nParis\\n</parameter>\\n<parameter=days>2</parameter>\\n</function>\\n</tool_call>']
   for(const delta of pieces)console.log(JSON.stringify({delta}))
   console.log(JSON.stringify({input:8,generated:3,length:false}))
   return
 }
 if(!prompt.startsWith('<|im_start|>user')||maxTokens!==16)process.exit(1)
 if(prompt.includes('history') && (!prompt.includes('get_weather') || !prompt.includes('rain')))process.exit(1)
 if(prompt.includes('crash'))process.exit(1)
 if(inputLimit<8){console.log(JSON.stringify({error:'context_overflow'}));return}
 if(prompt.endsWith('<think>\\n')){
   for(const delta of (prompt.includes('cut')?['途中</th']:['思考</th','ink>正文','</think>'])){
     console.log(JSON.stringify({delta}))
   }
   console.log(JSON.stringify({input:8,generated:3,length:prompt.includes('cut')}))
   return
 }
 console.log(JSON.stringify({delta:mode+'中'+ ++calls}))
 if(!prompt.includes('pause'))console.log(JSON.stringify({input:8,generated:1,length:false}))
})
`
    await mkdir(join(dir, 'package'))
    await writeFile(join(dir, 'package', 'bridge'), source, { mode: 0o755 })
    const file = join(dir, 'runtime.tgz')
    await create({ file, cwd: dir, gzip: true }, ['package'])
    const input: RyzenGenerationRequest = {
      engine: 'ryzen-hybrid-bridge',
      template: 'qwen3.5',
      releaseId: 'test-release',
      modelPath: join(dir, 'model.gguf'),
      runtimePath: file,
      tempDir: join(dir, 'temp'),
      placement: { mode: 'split', xclbin: 'Qwen3.5-4B-NPU2', npuPath: join(dir, 'npu') },
      runtimeHash: '0'.repeat(64),
      runtime: { maxContextSize: 16, sampling: { temperature: 0.7, topK: 20, topP: 0.9, presencePenalty: 0.5 } },
      temperature: 0,
      frequencyPenalty: 0.2,
      seed: 42,
      providerOptions: { 'local-llm': { minP: 0.05 } },
      stopSequences: ['END'],
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      stream: true,
      maxInputTokens: 10
    }
    const emit = vi.fn()
    const context = {
      signal: new AbortController().signal,
      emit,
      callHost: vi.fn(),
      logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
    }
    const run = () => llmHandlers.generate(input, context)
    await expect(run()).rejects.toThrow('digest mismatch')
    input.runtimeHash = createHash('sha256')
      .update(await readFile(file))
      .digest('hex')
    await expect(run()).resolves.toMatchObject({
      finishReason: { unified: 'stop' },
      usage: { inputTokens: { total: 8 }, outputTokens: { total: 1 } }
    })
    input.runtime.sampling.temperature = 0.3
    await run()
    expect(
      emit.mock.calls
        .flat()
        .filter((e) => e.type === 'text-delta')
        .at(-1)
    ).toMatchObject({ delta: 'split中2' })
    input.releaseId = 'replacement-at-same-path'
    await run()
    expect(
      emit.mock.calls
        .flat()
        .filter((e) => e.type === 'text-delta')
        .at(-1)
    ).toMatchObject({ delta: 'split中1' })
    input.prompt.push(
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'weather', toolName: 'get_weather', input: { city: 'Paris' } }]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'weather',
            toolName: 'get_weather',
            output: { type: 'text', value: 'rain' }
          }
        ]
      },
      { role: 'user', content: [{ type: 'text', text: 'history' }] }
    )
    input.providerOptions!['local-llm'].reasoningEffort = 'medium'
    emit.mockClear()
    await run()
    expect(emit.mock.calls.flat().filter((e) => 'delta' in e)).toMatchObject([
      { type: 'reasoning-delta', delta: '思考' },
      { type: 'text-delta', delta: '正文' },
      { type: 'text-delta', delta: '</think>' }
    ])
    input.tools = [
      {
        name: 'get_weather',
        type: 'function',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' }, days: { type: 'integer' } },
          required: ['city']
        }
      }
    ]
    emit.mockClear()
    await expect(run()).resolves.toMatchObject({
      finishReason: { unified: 'tool-calls' },
      usage: { inputTokens: { total: 8 }, outputTokens: { total: 3 } }
    })
    expect(emit.mock.calls.flat()).toContainEqual(
      expect.objectContaining({ type: 'tool-call', toolName: 'get_weather', input: '{"city":"Paris","days":2}' })
    )
    expect(
      emit.mock.calls
        .flat()
        .filter((e) => e.type === 'text-delta')
        .map((e) => e.delta)
        .join('')
        .trim()
    ).toBe('')
    emit.mockClear()
    const collected = await llmHandlers.generate({ ...input, stream: false }, context)
    expect(collected.content).toMatchObject([
      { type: 'reasoning', text: '计划' },
      { type: 'text', text: '\n' },
      { type: 'tool-call', toolName: 'get_weather', input: '{"city":"Paris","days":2}', toolCallId: expect.any(String) }
    ])
    const emitted = emit.mock.calls.flat()
    expect(emitted).toEqual([
      {
        type: 'session_info',
        session: {
          engine: input.engine,
          backend: 'vulkan',
          placement: 'split',
          loadMs: expect.any(Number),
          pids: [expect.any(Number)]
        }
      }
    ])
    expect(emitted[0].type === 'session_info' && emitted[0].session.pids?.[0]).not.toBe(process.pid)
    const budgetRequest = {
      ...input,
      runtime: { ...input.runtime, maxContextSize: 8192 },
      stream: false,
      maxOutputTokens: 5000,
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'budget-test' }] }]
    } satisfies RyzenGenerationRequest
    await expect(llmHandlers.generate(budgetRequest, context)).resolves.toMatchObject({
      content: [
        { type: 'reasoning', text: '仍在思考' },
        { type: 'text', text: '16件' }
      ],
      finishReason: { unified: 'stop' },
      usage: { outputTokens: { total: 1026 } }
    })
    await expect(llmHandlers.generate({ ...budgetRequest, maxOutputTokens: 512 }, context)).resolves.toMatchObject({
      content: [{ type: 'reasoning', text: '仍在思考' }],
      finishReason: { unified: 'length' },
      usage: { outputTokens: { total: 512 } }
    })
    await expect(
      llmHandlers.generate({ ...budgetRequest, nativeThinkingBudget: true }, context)
    ).resolves.toMatchObject({
      finishReason: { unified: 'length' },
      usage: { outputTokens: { total: 5000 } }
    })
    budgetRequest.prompt[0].content[0].text = 'budget-test partial'
    await expect(llmHandlers.generate({ ...budgetRequest, tools: undefined }, context)).resolves.toMatchObject({
      content: [
        { type: 'reasoning', text: '隐私' },
        { type: 'text', text: '16件' }
      ],
      finishReason: { unified: 'stop' },
      usage: { outputTokens: { total: 4098 } }
    })
    delete input.tools
    input.placement = { mode: 'gpu' }
    input.prompt[0] = { role: 'user', content: [{ type: 'text', text: 'cut' }] }
    emit.mockClear()
    await expect(run()).resolves.toMatchObject({
      finishReason: { unified: 'length' },
      usage: { inputTokens: { total: 8 }, outputTokens: { total: 3 } }
    })
    expect(emit.mock.calls.flat().map((event) => event.type)).not.toContain('text-delta')
    expect(
      emit.mock.calls
        .flat()
        .map((event) => event.delta)
        .join('')
    ).toBe('途中</th')
    input.providerOptions!['local-llm'].reasoningEffort = 'none'
    input.prompt[0] = { role: 'user', content: [{ type: 'text', text: 'hello' }] }
    await run()
    expect(
      emit.mock.calls
        .flat()
        .filter((e) => e.type === 'text-delta')
        .at(-1)
    ).toMatchObject({ delta: 'gpu中1' })
    await expect(llmHandlers.generate({ ...input, maxInputTokens: 5 }, context)).rejects.toMatchObject({
      code: 'context_overflow'
    })
    await expect(llmHandlers.load(input, context)).resolves.toMatchObject({
      engine: input.engine,
      backend: 'vulkan',
      placement: 'gpu'
    })
    expect(await readdir(input.tempDir)).toHaveLength(1)
    // Switching on explicit load must release the old bridge even if the new binding fails.
    await expect(
      llmHandlers.load({ ...input, engine: 'mlx', bindingPath: join(dir, 'missing.cjs') }, context)
    ).rejects.toThrow('missing.cjs')
    expect(await readdir(input.tempDir)).toEqual([])
    input.prompt[0] = { role: 'user', content: [{ type: 'text', text: 'crash' }] }
    await expect(run()).rejects.toThrow('exited unexpectedly')
    expect(emit).toHaveBeenLastCalledWith({ type: 'session_lost' })
    expect(await readdir(input.tempDir)).toEqual([])
    const abort = new AbortController()
    input.prompt[0] = { role: 'user', content: [{ type: 'text', text: 'pause' }] }
    await expect(
      llmHandlers.generate(input, {
        ...context,
        signal: abort.signal,
        emit: (event) => {
          if (event.type !== 'session_info') abort.abort()
        }
      })
    ).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(await readdir(input.tempDir)).toEqual([])
  }
)
