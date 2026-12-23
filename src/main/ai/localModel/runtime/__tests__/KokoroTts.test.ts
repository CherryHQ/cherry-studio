import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { KokoroTts } from '../utilityEntries/KokoroTts'

let directory: string
const requiredFiles = [
  'model.onnx',
  'voices.bin',
  'tokens.txt',
  'lexicon-us-en.txt',
  'lexicon-zh.txt',
  'date-zh.fst',
  'number-zh.fst',
  'phone-zh.fst'
]

afterEach(async () => {
  vi.unstubAllEnvs()
  if (directory) await rm(directory, { recursive: true, force: true })
})

beforeEach(async () => {
  vi.stubEnv('ESPEAK_DATA_PATH', 'unchanged')
  directory = await mkdtemp(join(tmpdir(), 'kokoro-runtime-'))
  await Promise.all(requiredFiles.map((file) => writeFile(join(directory, file), '')))
  const packageDir = join(directory, 'node_modules', 'sherpa-onnx-node')
  await mkdir(packageDir, { recursive: true })
  await writeFile(
    join(packageDir, 'index.js'),
    `
    const fs = require('node:fs');
    module.exports = {
      OfflineTts: { createAsync: async config => {
        fs.writeFileSync(require('node:path').join(__dirname, '../../config.json'), JSON.stringify(config));
        return { generate: request => {
          if (request.enableExternalBuffer !== false) throw Error('External buffers are not allowed');
          if (request.text !== '你好 Hello') throw Error('Mixed text was changed');
          return { samples: new Float32Array([0, 0.5]), sampleRate: 24000 };
        }};
      }},
      writeWave: (filename, audio) => {
        const wav = Buffer.alloc(44 + audio.samples.length * 2);
        wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8);
        wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22); wav.writeUInt32LE(audio.sampleRate, 24);
        wav.writeUInt32LE(audio.sampleRate * 2, 28); wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
        fs.writeFileSync(filename, wav);
      }
    };
  `
  )
})

function synthesize() {
  return new KokoroTts(directory).synthesize(
    {
      architecture: 'kokoro',
      modelDir: directory,
      text: '你好 Hello',
      voice: '3',
      language: 'zh-CN',
      speed: 1,
      outputPath: join(directory, 'speech.wav')
    },
    new AbortController().signal
  )
}

it('loads both lexicons without eSpeak configuration or environment changes', async () => {
  await synthesize()
  const config = JSON.parse(await readFile(join(directory, 'config.json'), 'utf8'))
  expect(config.model.kokoro.lexicon).toBe(
    ['lexicon-us-en.txt', 'lexicon-zh.txt'].map((file) => join(directory, file)).join(',')
  )
  expect(config.model.kokoro).not.toHaveProperty('lang')
  expect.soft(config.model.kokoro).not.toHaveProperty('dataDir')
  expect(process.env.ESPEAK_DATA_PATH).toBe('unchanged')
})

it('generates a sandbox-compatible WAV without espeak-ng-data/phontab', async () => {
  await synthesize()
  const audio = await readFile(join(directory, 'speech.wav'))
  expect(audio.toString('ascii', 0, 4)).toBe('RIFF')
  expect(audio.readUInt32LE(24)).toBe(24000)
  expect(audio.readUInt32LE(4) + 8).toBe(audio.length)
  expect(audio.readUInt32LE(40)).toBeGreaterThan(0)
})

it.each([...requiredFiles, 'directory'])(
  'rejects invalid model input before native initialization: %s',
  async (file) => {
    const filePath = join(directory, file === 'directory' ? 'model.onnx' : file)
    await rm(filePath)
    if (file === 'directory') await mkdir(filePath)

    const error = await synthesize().catch((cause: Error) => cause)
    expect(error).toMatchObject({
      code: 'TTS_MODEL_LOAD_FAILED',
      message: expect.stringContaining(filePath),
      cause: { message: expect.stringContaining(filePath) }
    })
    expect(error).toMatchObject({ cause: { message: expect.not.stringContaining('/usr/share/espeak-ng-data') } })
    await expect(readFile(join(directory, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  }
)
