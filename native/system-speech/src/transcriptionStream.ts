import { spawn } from 'node:child_process'

import {
  type NativeTranscriptionStream,
  type NativeTranscriptionStreamRequest,
  type NativeTranscriptRevision,
  SystemSpeechError,
  type SystemSpeechErrorCode,
  transcriptionStreamFrameSchema
} from './contracts'
import type { SystemSpeechNativeClientOptions } from './SystemSpeechNativeClient'

const MAX_LINE_BYTES = 262_144
const MAX_CHUNK_FRAMES = 1600

/** A request owns its helper; stdin carries the request line, then PCM until `finish()`. */
export function openTranscriptionStream(
  options: SystemSpeechNativeClientOptions,
  request: NativeTranscriptionStreamRequest,
  signal?: AbortSignal
): NativeTranscriptionStream {
  const child = spawn(options.helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let failure: SystemSpeechError | undefined
  // Held in an object because several callbacks advance it.
  const state: { phase: 'opening' | 'streaming' | 'finishing' | 'done' } = { phase: 'opening' }
  let exited = false
  let sent = 0
  let latest: NativeTranscriptRevision | undefined
  let wake: (() => void) | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let resolveReady!: () => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  const stop = (code: SystemSpeechErrorCode) => {
    failure ??= new SystemSpeechError(code)
    clearTimeout(deadline)
    wake?.()
    if (exited || killTimer) return
    child.stdout.destroy()
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), options.killGraceMs ?? 2000)
    killTimer.unref()
  }
  // The deadline covers start-up and the final result, never the time a person spends talking.
  const arm = () => {
    clearTimeout(deadline)
    deadline = setTimeout(() => stop('timeout'), options.timeoutMs ?? 120_000)
    deadline.unref()
  }
  const abort = () => stop('cancelled')
  child.stderr.resume()
  child.on('error', () => stop('native_helper_failed'))
  // A helper that already reported its error closes stdin; let stdout deliver that error first.
  child.stdin.on('error', () => {
    setTimeout(() => stop('native_helper_failed'), options.killGraceMs ?? 2000).unref()
  })
  child.once('close', (code) => {
    exited = true
    clearTimeout(killTimer)
    if (code !== 0) failure ??= new SystemSpeechError('native_helper_failed')
    resolveClosed()
  })
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  else {
    child.stdin.write(`${JSON.stringify(request)}\n`)
    arm()
  }

  const completed = (async () => {
    try {
      let result: { locale: string; text: string } | undefined
      let pending = Buffer.alloc(0)
      let revision = 0
      let finalRevision: NativeTranscriptRevision | undefined
      for await (const chunk of child.stdout) {
        if (!Buffer.isBuffer(chunk)) throw new SystemSpeechError('native_helper_failed')
        pending = Buffer.concat([pending, chunk])
        let newline: number
        while ((newline = pending.indexOf(10)) !== -1) {
          if (newline > MAX_LINE_BYTES) throw new SystemSpeechError('native_helper_failed')
          const frame = transcriptionStreamFrameSchema.parse(JSON.parse(pending.subarray(0, newline).toString('utf8')))
          pending = pending.subarray(newline + 1)
          if ('ok' in frame) {
            if (!frame.ok) throw new SystemSpeechError(frame.error.code)
            if (
              state.phase !== 'finishing' ||
              result ||
              (frame.value.result.text.length > 0
                ? finalRevision?.text !== frame.value.result.text
                : finalRevision !== undefined)
            )
              throw new SystemSpeechError('native_helper_failed')
            result = frame.value.result
          } else if (result) {
            throw new SystemSpeechError('native_helper_failed')
          } else if (frame.type === 'ready') {
            if (state.phase !== 'opening') throw new SystemSpeechError('native_helper_failed')
            state.phase = 'streaming'
            clearTimeout(deadline)
            resolveReady()
          } else {
            if (
              state.phase === 'opening' ||
              finalRevision !== undefined ||
              frame.revision <= revision ||
              frame.provisionalStart > frame.text.length ||
              (frame.final &&
                (state.phase !== 'finishing' || !frame.text || frame.provisionalStart !== frame.text.length))
            )
              throw new SystemSpeechError('native_helper_failed')
            revision = frame.revision
            latest = {
              revision: frame.revision,
              text: frame.text,
              provisionalStart: frame.provisionalStart,
              final: frame.final
            }
            if (frame.final) finalRevision = latest
            wake?.()
          }
        }
        if (pending.length > MAX_LINE_BYTES) throw new SystemSpeechError('native_helper_failed')
      }
      if (pending.length || !result) throw new SystemSpeechError('native_helper_failed')
      await closed
      if (failure) throw failure
      clearTimeout(deadline)
      state.phase = 'done'
      wake?.()
      return result
    } catch (error) {
      stop(error instanceof SystemSpeechError ? error.code : 'native_helper_failed')
      await closed
      rejectReady(failure)
      throw failure
    }
  })()
  void completed.catch(() => undefined)
  void ready.catch(() => undefined)
  const detachAbort = () => signal?.removeEventListener('abort', abort)
  void completed.then(detachAbort, detachAbort)

  return {
    ready,
    revisions: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (latest) {
            const revision = latest
            latest = undefined
            yield revision
          } else if (failure) throw failure
          else if (state.phase === 'done') return
          else
            await new Promise<void>((resolve) => {
              wake = resolve
            })
        }
      }
    },
    completed,
    closed,
    write: async (chunk) => {
      if (failure) throw failure
      const frames = chunk.samples.length
      if (
        state.phase !== 'streaming' ||
        chunk.startFrame !== sent ||
        !frames ||
        frames > MAX_CHUNK_FRAMES ||
        !chunk.samples.every(Number.isFinite)
      )
        throw new SystemSpeechError('invalid_request')
      const bytes = Buffer.alloc(frames * 4)
      chunk.samples.forEach((sample, index) => bytes.writeFloatLE(sample, index * 4))
      sent += frames
      const line = `${JSON.stringify({ type: 'pcm', startFrame: chunk.startFrame, data: bytes.toString('base64') })}\n`
      try {
        // The callback fires once the pipe accepted the line, which paces the producer.
        await new Promise<void>((resolve, reject) =>
          child.stdin.write(line, (error) => (error ? reject(error) : resolve()))
        )
      } catch {
        await completed.catch(() => undefined)
        throw failure ?? new SystemSpeechError('native_helper_failed')
      }
      if (failure) throw failure
    },
    finish: async () => {
      if (failure) throw failure
      if (state.phase !== 'streaming') throw new SystemSpeechError('invalid_request')
      state.phase = 'finishing'
      arm()
      child.stdin.end(`${JSON.stringify({ type: 'end', frames: sent })}\n`)
    },
    cancel: async () => {
      if (state.phase !== 'done') stop('cancelled')
      await closed
    }
  }
}
