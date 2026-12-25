import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

import { Tokenizer } from '@huggingface/tokenizers'

import { LLM_CONTEXT_OVERFLOW } from '../../capabilities/llm/protocol'
import { unpackRuntime } from '../../runtime/utilityEntries/runtimeArchive'
import { generationOutput, samplingOverrides } from '../sdk'
import type { EngineRuntime } from '../session'
import { qwenTemplate } from '../templates/qwen'
import type { StrataRequest } from './adapter'

async function preparePack(input: StrataRequest, root: string, signal: AbortSignal) {
  const dir = dirname(input.modelPath)
  const pack = join(dir, 'strata-pack-' + input.preparerHash)
  const ready = await Promise.all(
    ['native_experts.txt', 'index.txt', 'dense.bin'].map((name) => access(join(pack, name)))
  ).then(
    () => true,
    () => false
  )
  if (ready) return pack
  await unpackRuntime(
    { runtimePath: join(dir, 'runtimes', input.preparerHash + '.tgz'), runtimeHash: input.preparerHash },
    root,
    signal,
    (name) => name.startsWith('python/') || name.startsWith('tools/') || name.startsWith('third_party/')
  )
  const staging = await mkdtemp(join(dir, '.strata-pack-'))
  try {
    await promisify(execFile)(
      join(root, 'python/bin/python3.12'),
      ['-E', '-s', join(root, 'tools/iq_pack.py'), '--gguf', input.modelPath, '--out', staging],
      { cwd: root, env: { ...process.env, STRATA_EXIT_WITH_PARENT: '1' }, signal, timeout: 600000, maxBuffer: 4194304 }
    )
    signal.throwIfAborted()
    await rm(pack, { recursive: true, force: true })
    await rename(staging, pack)
    return pack
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

const open: EngineRuntime<StrataRequest> = async (initial, signal) => {
  const dir = dirname(initial.modelPath)
  const load = async (name: string) => JSON.parse(await readFile(join(dir, name), { encoding: 'utf8', signal }))
  const tokenizer = new Tokenizer(await load('tokenizer.json'), await load('tokenizer_config.json'))
  await mkdir(initial.tempDir, { recursive: true })
  const root = await mkdtemp(join(initial.tempDir, 'strata-'))
  const context = initial.runtime.maxContextSize
  try {
    await unpackRuntime(initial, root, signal, (name) => name === 'strata' || name.startsWith('metal/'))
    const pack = await preparePack(initial, root, signal)
    signal.throwIfAborted()
    const child = spawn(
      join(root, 'strata'),
      [
        '--serve',
        '--pack',
        pack,
        '--native',
        initial.modelPath,
        '--ple-gguf',
        join(dir, 'model-00002-of-00002.gguf'),
        '--expert-profile',
        join(root, 'metal/data/expert-profile.bin'),
        '--expert-cache',
        '64',
        '--prefill',
        'auto',
        '--suffix-draft',
        '0',
        '--mmap-experts',
        '--max-context',
        String(context)
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          STRATA_METAL_STREAM: initial.streamExperts ? '1' : '0',
          ...(initial.legacyMetal && { STRATA_METAL_PROMPT: 'window', STRATA_METAL_PROMPT_GEMM: '0', COOP_K4: '0' })
        }
      }
    )
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let diagnostic = ''
    child.stderr.on('data', (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-1024)
    })
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    function kill() {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    }
    child.stdin.on('error', kill)
    async function dispose() {
      kill()
      await closed
      await rm(root, { recursive: true, force: true })
    }
    async function next() {
      const line = await lines.next()
      if (line.done) throw new Error('Strata exited: ' + diagnostic)
      if (line.value.startsWith('ERR')) throw new Error(line.value)
      return line.value
    }
    signal.addEventListener('abort', kill, { once: true })
    const timer = setTimeout(kill, 180000)
    let capacity: number
    try {
      await once(child, 'spawn')
      const ready = /^READY (\d+)\b/.exec(await next())
      signal.throwIfAborted()
      if (!ready || !Number(ready[1])) throw new Error('Invalid Strata READY response')
      capacity = Math.min(context, Number(ready[1]))
    } catch (error) {
      kill()
      await closed
      signal.throwIfAborted()
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
    }
    return {
      info: { engine: initial.engine, backend: 'metal', placement: 'gpu' },
      matches: (input) =>
        input.runtimeHash === initial.runtimeHash &&
        input.modelPath === initial.modelPath &&
        input.runtime.maxContextSize === context,
      valid: () => !child.killed && child.exitCode === null && child.signalCode === null,
      dispose,
      async generate(input, abort, emit) {
        abort.throwIfAborted()
        const output = generationOutput(input.stream, emit)
        const template = qwenTemplate(input, output.delta)
        const ids = tokenizer.encode(template.prompt).ids
        const limit = Math.min(capacity - ids.length, input.maxOutputTokens ?? capacity)
        if (limit <= 0 || ids.length > (input.maxInputTokens ?? capacity))
          throw Object.assign(new Error(LLM_CONTEXT_OVERFLOW), { code: LLM_CONTEXT_OVERFLOW })
        const sampling = { ...input.runtime.sampling, ...samplingOverrides(input) }
        const params = {
          temperature: sampling.temperature,
          top_p: sampling.topP,
          top_k: sampling.topK,
          penalty_present: sampling.presencePenalty,
          penalty_freq: input.frequencyPenalty,
          seed: input.seed
        }
        const keys = Object.entries(params)
          .filter(([, v]) => Number.isFinite(v))
          .map(([k, v]) => k + '=' + v)
        const stops = input.stopSequences?.filter(Boolean) ?? []
        let pending = ''
        const undecoded: number[] = []
        let generated = 0
        let ended = false
        abort.addEventListener('abort', kill, { once: true })
        try {
          child.stdin.write(['GEN', limit, ...keys, ids.join(',')].join(' ') + '\n')
          for (;;) {
            const line = await next()
            abort.throwIfAborted()
            if (line.startsWith('DONE ')) {
              const finish = line.split(' ')[5]
              if (finish !== 'stop' && finish !== 'length') throw new Error('Strata generation failed: ' + finish)
              ended = finish === 'stop'
              break
            }
            if (/^(PP|RESUME|PREFILL) /.test(line)) continue
            const token = /^T (\d+)$/.exec(line)
            if (!token) throw new Error('Invalid Strata token response')
            const id = Number(token[1])
            if (id === 248044 || id === 248046) {
              ended = true
              continue
            }
            if (ended) continue
            generated++
            undecoded.push(id)
            const delta = tokenizer.decode(undecoded)
            if (delta.endsWith('\uFFFD') && undecoded.length < 4) continue
            undecoded.length = 0
            pending += delta
            const stop = Math.min(...stops.map((s) => pending.indexOf(s)).filter((i) => i >= 0))
            if (stop !== Infinity) {
              pending = pending.slice(0, stop)
              ended = true
              await dispose()
              break
            }
            let keep = 0
            for (const s of stops)
              for (let n = 1; n < s.length; n++) if (pending.endsWith(s.slice(0, n))) keep = Math.max(keep, n)
            template.push(pending.slice(0, pending.length - keep))
            pending = pending.slice(pending.length - keep)
          }
          if (undecoded.length) pending += tokenizer.decode(undecoded)
          if (pending) template.push(pending)
          const length = !ended
          const calls = template.finish(length)
          return output.finish(length ? 'length' : calls ? 'tool-calls' : 'stop', ids.length, generated, calls)
        } catch (error) {
          await dispose()
          abort.throwIfAborted()
          throw error
        } finally {
          abort.removeEventListener('abort', kill)
        }
      }
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}
export default open
