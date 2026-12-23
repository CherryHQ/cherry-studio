import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import type { TtsInferenceContract } from '../../capabilities/tts/protocol'

interface KokoroRuntime {
  OfflineTts: {
    createAsync(config: unknown): Promise<{
      generate(request: unknown): { samples: Float32Array; sampleRate: number }
    }>
  }
  writeWave(filename: string, audio: { samples: Float32Array; sampleRate: number }): void
}

export class KokoroTts {
  private readonly runtime: KokoroRuntime
  private model?: Awaited<ReturnType<KokoroRuntime['OfflineTts']['createAsync']>>

  constructor(appPath: string) {
    this.runtime = createRequire(`${appPath}/`)('sherpa-onnx-node')
  }

  async synthesize(input: TtsInferenceContract['methods']['synthesize']['input'], signal: AbortSignal) {
    signal.throwIfAborted()
    if (!this.model) {
      try {
        const model = join(input.modelDir, 'model.onnx')
        const voices = join(input.modelDir, 'voices.bin')
        const tokens = join(input.modelDir, 'tokens.txt')
        const lexicons = ['lexicon-us-en.txt', 'lexicon-zh.txt'].map((file) => join(input.modelDir, file))
        const ruleFsts = ['date-zh.fst', 'number-zh.fst', 'phone-zh.fst'].map((file) => join(input.modelDir, file))

        for (const filePath of [model, voices, tokens, ...lexicons, ...ruleFsts]) {
          if (!(await stat(filePath)).isFile()) throw new Error(`Expected a regular Kokoro model file: ${filePath}`)
        }
        signal.throwIfAborted()
        this.model = await this.runtime.OfflineTts.createAsync({
          model: {
            kokoro: { model, voices, tokens, lexicon: lexicons.join(',') },
            numThreads: 2,
            provider: 'cpu',
            debug: false
          },
          ruleFsts: ruleFsts.join(','),
          maxNumSentences: 1
        })
      } catch (cause) {
        signal.throwIfAborted()
        // Utility process errors cross IPC without their cause.
        const detail = cause instanceof Error ? `: ${cause.message}` : ''
        throw Object.assign(new Error(`Speech model initialization failed${detail}`, { cause }), {
          code: 'TTS_MODEL_LOAD_FAILED'
        })
      }
    }
    signal.throwIfAborted()
    const audio = this.model.generate({
      text: input.text,
      sid: Number(input.voice),
      speed: input.speed,
      // Electron's V8 sandbox requires audio buffers owned by the JavaScript runtime.
      enableExternalBuffer: false
    })
    signal.throwIfAborted()
    if (!audio.samples.length || audio.sampleRate <= 0) throw new Error('Speech output is empty')
    if (audio.samples.length > 300 * audio.sampleRate) throw new Error('Speech output exceeds five minutes')
    this.runtime.writeWave(input.outputPath, audio)
  }
}
