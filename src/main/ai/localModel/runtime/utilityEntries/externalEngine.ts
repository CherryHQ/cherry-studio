import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'

import * as z from 'zod'

import { terminateProcessTree } from '@cherrystudio/agent-runtime/stdio'

import {
  LLM_CONTEXT_OVERFLOW,
  type ExternalGenerationRequest,
  type LlmGenerateResult,
  type LlmWorkerGenerateEvent
} from '../../capabilities/llm/protocol'
import { qwenPrompt, qwenOutput } from './qwenTools'

const eventSchema = z.union([
  z.strictObject({ ready: z.literal(true) }),
  z.strictObject({ delta: z.string() }),
  z.strictObject({ error: z.literal(LLM_CONTEXT_OVERFLOW) }),
  z.strictObject({
    input: z.int().nonnegative(),
    generated: z.int().nonnegative(),
    length: z.boolean(),
    decode_tps: z.number().nonnegative().optional()
  })
])

async function unpack(input: ExternalGenerationRequest, root: string, signal: AbortSignal) {
  const archive = join(root, 'runtime.tgz')
  const hash = createHash('sha256')
  const source = createReadStream(input.runtimePath ?? join(dirname(input.modelPath), 'runtime.tgz'))
  source.on('data', (chunk) => hash.update(chunk))
  await pipeline(source, createWriteStream(archive, { flags: 'wx' }), { signal })
  if (hash.digest('hex') !== input.runtimeHash) throw new Error('Engine archive digest mismatch')
  const { extract } = await import('tar')
  // Only the verified private copy is extracted. The package contains regular files and directories.
  await extract({
    cwd: root,
    file: archive,
    strict: true,
    filter: (name, entry) =>
      'type' in entry &&
      (entry.type === 'File' || entry.type === 'Directory') &&
      name.startsWith('package/') &&
      !name.split('/').includes('..')
  })
  await rm(archive)
}

async function start(input: ExternalGenerationRequest, signal: AbortSignal) {
  await mkdir(input.tempDir, { recursive: true })
  const root = await mkdtemp(join(input.tempDir, 'ryzen-'))
  try {
    await unpack(input, root, signal)
    signal.throwIfAborted()
    const dir = join(root, 'package')
    const windows = process.platform === 'win32'
    const python = existsSync(join(dir, 'bridge.py'))
    const child = spawn(
      python ? (windows ? 'python.exe' : 'python3') : join(dir, windows ? 'bridge.exe' : 'bridge'),
      [
        ...(python ? ['-u', join(dir, 'bridge.py')] : []),
        '--stdio',
        '--prefix-cache',
        '--mode',
        input.xclbin ? 'split' : 'gpu',
        '--gguf',
        input.modelPath,
        ...(input.xclbin
          ? [
              '--npu-model',
              join(dirname(input.modelPath), 'npu'),
              '--xclbin-folder',
              input.xclbin,
              '--flm',
              join(dir, windows ? 'flm.exe' : 'flm'),
              ...(windows ? [] : ['--flm-worker', join(dir, 'flm-worker.so')])
            ]
          : []),
        '--vulkan-worker',
        join(dir, windows ? 'vulkan-worker.exe' : 'vulkan-worker'),
        '--cpu-backend',
        join(dir, windows ? 'cpu.dll' : 'cpu.so'),
        '--vulkan-backend',
        join(dir, windows ? 'vulkan.dll' : 'vulkan.so'),
        '--work-root',
        root,
        '--log-dir',
        join(root, 'logs')
      ],
      {
        cwd: dir,
        detached: !windows,
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1' },
        stdio: ['pipe', 'pipe', 'ignore']
      }
    )
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let killed = false
    function terminate() {
      if (!killed && child.pid && child.exitCode === null && child.signalCode === null) {
        killed = true
        void terminateProcessTree(child, true, 5000).catch(() => child.kill('SIGKILL'))
      }
    }
    child.stdin.on('error', terminate)
    async function stop() {
      child.stdin.end()
      const timer = setTimeout(terminate, 6000)
      await closed
      clearTimeout(timer)
      await rm(root, { recursive: true, force: true })
    }
    async function next() {
      const line = await lines.next()
      if (line.done) throw new Error('Ryzen bridge exited unexpectedly')
      return eventSchema.parse(JSON.parse(line.value))
    }
    signal.addEventListener('abort', terminate, { once: true })
    const timeout = setTimeout(terminate, 180000)
    try {
      await once(child, 'spawn')
      signal.throwIfAborted()
      if (!('ready' in (await next()))) throw new Error('Ryzen bridge failed to load')
    } catch (error) {
      terminate()
      await closed
      signal.throwIfAborted()
      throw error
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', terminate)
    }
    return { modelPath: input.modelPath, hash: input.runtimeHash, xclbin: input.xclbin, child, next, stop, terminate }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

let resident: Awaited<ReturnType<typeof start>> | undefined
export async function disposeExternal() {
  const previous = resident
  resident = undefined
  await previous?.stop()
}

export async function loadExternal(input: ExternalGenerationRequest, signal: AbortSignal) {
  signal.throwIfAborted()
  if (
    resident?.modelPath !== input.modelPath ||
    resident.child.exitCode !== null ||
    resident.child.signalCode !== null ||
    resident.hash !== input.runtimeHash ||
    resident.xclbin !== input.xclbin
  ) {
    await disposeExternal()
    resident = await start(input, signal)
  }
  return resident
}

export async function generateExternal(
  input: ExternalGenerationRequest,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void
): Promise<LlmGenerateResult> {
  const prompt = qwenPrompt(input)
  const output = qwenOutput(input.tools, (delta) => emit({ type: 'text', delta }))
  const current = await loadExternal(input, signal)
  const context = input.runtime.maxContextSize
  signal.addEventListener('abort', current.terminate, { once: true })
  try {
    signal.throwIfAborted()
    current.child.stdin.write(
      JSON.stringify({
        prompt,
        includeDecodeTps: true,
        detectLoops: true,
        stopSequences: input.stopSequences,
        stopAfterToolCalls: Boolean(input.tools?.length),
        thinkingBudget: input.thinking ? (input.tools?.length ? 1024 : 4096) : 0,
        sampling: { repeatPenalty: 1.05, ...input.runtime.sampling, ...input.sampling },
        context,
        inputLimit: Math.min(input.maxInputTokens ?? context, context),
        maxTokens: Math.min(input.maxOutputTokens ?? context, context)
      }) + '\n'
    )
    let reasoning = input.thinking
    let pending = ''
    const close = '</think>'
    for (;;) {
      const event = await current.next()
      signal.throwIfAborted()
      if ('error' in event) throw Object.assign(new Error(event.error), { code: event.error })
      if ('delta' in event) {
        if (!reasoning) {
          output.push(event.delta)
          continue
        }
        pending += event.delta
        const end = pending.indexOf(close)
        if (end >= 0) {
          if (end) emit({ type: 'reasoning', delta: pending.slice(0, end) })
          reasoning = false
          const text = pending.slice(end + close.length)
          pending = ''
          output.push(text)
          continue
        }
        // Hold only a possible split delimiter so the first reasoning token is delivered immediately.
        let keep = Math.min(pending.length, close.length - 1)
        while (keep && !pending.endsWith(close.slice(0, keep))) keep--
        if (pending.length > keep) emit({ type: 'reasoning', delta: pending.slice(0, pending.length - keep) })
        pending = pending.slice(pending.length - keep)
      } else if ('generated' in event) {
        if (pending) emit({ type: 'reasoning', delta: pending })
        const toolCalls = output.finish(event.length)
        if (input.requireTool && !event.length && !toolCalls)
          throw new Error('Qwen did not return a valid required tool call')
        return {
          ...(toolCalls && { toolCalls }),
          finishReason: event.length ? 'length' : toolCalls ? 'tool-calls' : 'stop',
          usage: {
            inputTokens: event.input,
            outputTokens: event.generated,
            ...(event.decode_tps ? { decodeTps: event.decode_tps } : {})
          }
        }
      } else throw new Error('Unexpected Ryzen event')
    }
  } catch (error) {
    current.terminate()
    await disposeExternal()
    signal.throwIfAborted()
    throw error
  } finally {
    signal.removeEventListener('abort', current.terminate)
  }
}
