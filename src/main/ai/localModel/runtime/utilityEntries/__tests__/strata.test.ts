import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { access, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { expect, it, vi } from 'vitest'

import adapter, { type StrataRequest } from '../../../engines/strata/adapter'
import open from '../../../engines/strata/executor'

vi.mock('node:child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }))
vi.mock('node:fs/promises', () => ({
  access: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn(),
  mkdtemp: vi.fn().mockResolvedValue('/tmp/fake-strata'),
  readFile: vi.fn().mockResolvedValue('{}'),
  rm: vi.fn(),
  rename: vi.fn()
}))
vi.mock('../runtimeArchive', () => ({ unpackRuntime: vi.fn() }))
vi.mock('@huggingface/tokenizers', () => ({
  Tokenizer: class {
    encode() {
      return { ids: [1, 2, 3] }
    }
    decode(ids: number[]) {
      return ids[0] === 4 ? 'hello' : ids.length === 1 ? '\uFFFD' : '界'
    }
  }
}))

async function session() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
    kill() {
      this.killed = true
      this.stdout.end()
      child.emit('close')
    }
  })
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => {
      child.emit('spawn')
      child.stdout.write('READY 2048 stop hold\n')
    })
    return child as unknown as ReturnType<typeof spawn>
  })
  const input = {
    engine: 'strata',
    modelPath: '/models/model-00001-of-00002.gguf',
    tempDir: '/tmp',
    preparerHash: 'testhash',
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    stream: false,
    runtime: { maxContextSize: 4096, sampling: { temperature: 0.7, topP: 0.9, topK: 40, presencePenalty: 0 } }
  } as StrataRequest
  const controller = new AbortController()
  const engine = await open(input, controller.signal)
  return { child, input, controller, engine }
}
it('keeps Metal resident, streams split tokens and respects the native context limit', async () => {
  const { child, input, controller, engine } = await session()
  const emit = vi.fn()
  const result = engine.generate({ ...input, stream: true }, controller.signal, emit)
  expect(child.stdin.read().toString()).toMatch(/^GEN 2045 temperature=0.7 top_p=0.9 top_k=40 .* 1,2,3\n$/)
  child.stdout.write('RESUME 0\nPP 3 3 1 1\nT 4\nT 5\nT 6\nDONE 3 3 0 0 stop 0\n')
  expect((await result).usage.outputTokens.total).toBe(3)
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'text-delta', delta: '界' }))
  expect(engine.valid()).toBe(true)
  const second = engine.generate(input, controller.signal, emit)
  child.stdout.write('T 4\nDONE 1 3 1 1 length\n')
  expect((await second).finishReason.unified).toBe('length')
  await engine.dispose()
  expect(child.killed).toBe(true)
})
it('discards the resident process on cancellation', async () => {
  const { controller, engine, input } = await session()
  const result = engine.generate(input, controller.signal, vi.fn())
  controller.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  expect(engine.valid()).toBe(false)
})
it('rejects non-finite engine output', async () => {
  const { controller, engine, input, child } = await session()
  const result = engine.generate(input, controller.signal, vi.fn())
  child.stdout.write('DONE 0 3 0 0 nonfinite\n')
  await expect(result).rejects.toThrow('nonfinite')
  expect(engine.valid()).toBe(false)
})

it('prepares the dense pack before first use and reuses it on reload', async () => {
  vi.mocked(access).mockRejectedValueOnce(new Error('missing pack'))
  vi.mocked(execFile).mockImplementationOnce(((...args: unknown[]) => {
    const callback = args.at(-1) as (error: null) => void
    callback(null)
  }) as unknown as typeof execFile)
  const first = await session()
  expect(rename).toHaveBeenCalledWith('/tmp/fake-strata', join('/models', 'strata-pack-testhash'))
  await first.engine.dispose()
  const second = await session()
  expect(execFile).toHaveBeenCalledTimes(1)
  await second.engine.dispose()
})

it('accounts for streamed experts without treating both disk shards as resident memory', () => {
  const fit = (gb: number) =>
    adapter.assessMemory(undefined, {
      totalBytes: gb * 1024 ** 3,
      cpu: 'M4',
      backend: 'metal',
      engineVersion: '0.1.94'
    }).fit
  expect(fit(8)).toBe('not_recommended')
  expect(fit(16)).toBe('unverified')
  expect(fit(32)).toBe('runnable')
})
