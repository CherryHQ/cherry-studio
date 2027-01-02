import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { localModelStorageService } from '../../../installation/LocalModelStorageService'
import { runtimeArtifactManager } from '../../../installation/RuntimeArtifactManager'
import { resolveAsrModelPaths } from '../modelPaths'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})
afterEach(() => vi.restoreAllMocks())

describe('selected ASR model resolution', () => {
  it('loads Qwen3 from its own directory when Sherpa is unavailable', () => {
    vi.spyOn(localModelStorageService, 'resolveInstalledDir').mockImplementation((bundle) =>
      bundle.id === 'qwen3-asr-1.7b-8bit' ? '/models/qwen3' : null
    )
    vi.spyOn(runtimeArtifactManager, 'isReady').mockImplementation((id) => id === 'mlx-node')
    expect(resolveAsrModelPaths('qwen3-asr-1.7b-8bit')).toEqual({ engine: 'mlx', modelDir: '/models/qwen3' })
    expect(() => resolveAsrModelPaths('funasr-nano-int8')).toThrow('not fully downloaded')
  })

  it('never substitutes installed FunASR for missing Qwen3 weights', () => {
    vi.spyOn(localModelStorageService, 'resolveInstalledDir').mockImplementation((bundle) =>
      bundle.id === 'funasr-nano-int8' ? '/models/funasr' : null
    )
    vi.spyOn(runtimeArtifactManager, 'isReady').mockReturnValue(true)
    expect(resolveAsrModelPaths('funasr-nano-int8')).toMatchObject({ engine: 'sherpa' })
    expect(() => resolveAsrModelPaths('qwen3-asr-1.7b-8bit')).toThrow('not fully downloaded')
  })

  it('gives the streaming recogniser every file of X-ASR', () => {
    vi.spyOn(localModelStorageService, 'resolveInstalledDir').mockReturnValue('/models/x-asr')
    vi.spyOn(runtimeArtifactManager, 'isReady').mockImplementation((id) => id === 'sherpa-onnx')
    expect(resolveAsrModelPaths('x-asr-zh-en-960ms-int8')).toEqual({
      engine: 'sherpa-streaming',
      modelPaths: {
        encoder: path.join('/models/x-asr', 'encoder.int8.onnx'),
        decoder: path.join('/models/x-asr', 'decoder.onnx'),
        joiner: path.join('/models/x-asr', 'joiner.int8.onnx'),
        tokens: path.join('/models/x-asr', 'tokens.txt'),
        voiceActivityDetector: path.join('/models/x-asr', 'silero_vad_v5.onnx')
      }
    })
  })

  it('rejects a bundle from another task', () => {
    expect(() => resolveAsrModelPaths('qwen3-tts-0.6b-customvoice-8bit')).toThrow('Unsupported ASR')
  })
})
