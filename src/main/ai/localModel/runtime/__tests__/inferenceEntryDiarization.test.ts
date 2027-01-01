import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { DiarizationInferenceContract } from '../../capabilities/diarization/protocol'
import { CPU_LOCAL_INFERENCE_PROFILE, resolveWebGpuProfile } from '../inferenceAcceleration'
import type { LocalInferenceRuntimeProfile } from '../protocol'
import { loadInferenceEntries } from './inferenceEntryHarness'

/**
 * Hears the first voice while the sound is loud. It checks the shapes the real model insists on, and `/no-gpu`
 * fails on the graphics card in the way a driver does: when the model first runs.
 */
const ONNX_FAKE = String.raw`
const fs = require('node:fs'), path = require('node:path')
const note = (line) => fs.appendFileSync(path.join(__dirname, 'log'), line + '\n')
class Tensor { constructor(type, data, dims) {
  if (data.length !== dims.reduce((a, b) => a * b, 1)) throw new Error('bad shape')
  Object.assign(this, { type, data, dims })
} }
class InferenceSession {
  static async create(model, options) {
    note('create ' + options.executionProviders[0])
    return Object.assign(new InferenceSession(), { model, provider: options.executionProviders[0] })
  }
  async run({ input_features, cached_embeds, attention_mask }) {
    if (this.model === '/no-gpu' && this.provider !== 'cpu') throw new Error('no adapter')
    if (this.model === '/broken') throw new Error('bad model')
    const [, rows, bins] = input_features.dims, remembered = cached_embeds.dims[1]
    if (attention_mask.dims[1] !== remembered + rows / 8) throw new Error('bad mask')
    const logits = new Float32Array((remembered * 8 + rows) * 8).fill(-5)
    for (let row = 0; row < rows; row++)
      if (Math.max(...input_features.data.subarray(row * bins, (row + 1) * bins)) > -8) logits[(remembered * 8 + row) * 8] = 5
    return {
      logits: { data: logits },
      chunk_embeds: { data: new Float32Array((rows / 8) * 512) },
      silence_embeds: { data: new Float32Array(512) }
    }
  }
  async release() { note('release ' + this.provider) }
}
module.exports = { InferenceSession, Tensor }
`

let appPath: string
const log = async () =>
  (await readFile(path.join(appPath, 'node_modules/onnxruntime-node/log'), 'utf8')).trim().split('\n')
const GPU = resolveWebGpuProfile(true, { platform: 'darwin', arch: 'arm64' })

type Output = DiarizationInferenceContract['streams']['diarize']['output']
type Input = DiarizationInferenceContract['streams']['diarize']['input']
const audio = (samples: Float32Array): Input => ({
  metadata: { type: 'audio' },
  payload: new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
})

async function diarize(model: string, runtimeProfile: LocalInferenceRuntimeProfile, inputs: Input[]) {
  await loadInferenceEntries({ appPath, artifactPaths: {}, runtimeProfile })
  const { diarizeStream } = await import('../utilityEntries/inferenceDiarizationHandlers')
  const outputs: Output[] = []
  await diarizeStream(
    { modelPaths: { model } },
    {
      signal: new AbortController().signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      write: async (output: Output) => void outputs.push(output),
      input: {
        async *[Symbol.asyncIterator]() {
          yield* inputs
        }
      }
    }
  )
  return {
    types: outputs.map(({ metadata }) => metadata.type),
    activity: outputs.flatMap(({ payload }) => [...(payload ?? [])])
  }
}

beforeEach(async () => {
  appPath = await mkdtemp(path.join(tmpdir(), 'cherry-diarization-'))
  const directory = path.join(appPath, 'node_modules/onnxruntime-node')
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: 'onnxruntime-node', main: 'index.js' }))
  await writeFile(path.join(directory, 'index.js'), ONNX_FAKE)
})
afterEach(() => rm(appPath, { recursive: true, force: true }))

describe('telling voices apart in the worker', () => {
  it('says when it is ready and answers every 10 ms by the time a flush is done', async () => {
    const quiet = Array.from({ length: 10 }, () => audio(new Float32Array(1600)))
    const loud = Array.from({ length: 10 }, () =>
      audio(Float32Array.from({ length: 1600 }, (_, i) => 0.5 * Math.sin(i / 3)))
    )

    const { types, activity } = await diarize('/model', CPU_LOCAL_INFERENCE_PROFILE, [
      ...quiet,
      ...loud,
      { metadata: { type: 'flush' } }
    ])

    expect(types[0]).toBe('ready')
    expect(types.at(-1)).toBe('flushed')
    expect(activity).toHaveLength(200)
    expect(activity.slice(0, 98).every((voices) => voices === 0)).toBe(true)
    expect(activity.slice(102).every((voices) => voices === 1)).toBe(true)
  })

  it('moves to the processor when the graphics card fails at the first try', async () => {
    const { types } = await diarize('/no-gpu', GPU, [])

    expect(types).toEqual(['ready'])
    expect(await log()).toEqual(['create webgpu', 'create cpu'])
  })

  it('uses the graphics card when it works', async () => {
    await diarize('/model', GPU, [])

    expect(await log()).toEqual(['create webgpu'])
  })

  it('fails before it is ready when the model cannot run at all', async () => {
    await expect(diarize('/broken', GPU, [])).rejects.toThrow('bad model')
  })

  it.each([
    ['nothing', new Uint8Array(0)],
    ['half a sample', new Uint8Array(6)],
    ['more than one piece', new Uint8Array(6404)],
    ['a sample that is no number', new Uint8Array(new Float32Array([0, Number.NaN]).buffer)]
  ])('refuses %s as sound', async (_, payload) => {
    await expect(
      diarize('/model', CPU_LOCAL_INFERENCE_PROFILE, [{ metadata: { type: 'audio' }, payload }])
    ).rejects.toThrow('Invalid PCM')
  })
})
