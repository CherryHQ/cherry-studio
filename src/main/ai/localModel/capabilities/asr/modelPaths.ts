import path from 'node:path'

import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { bundleFile, getBuiltinBundle } from '../../installation/modelBundles'
import { runtimeReady } from '../../installation/modelResources'
import { AsrEngine, type AsrModelConfig } from './protocol'

export function resolveAsrModelPaths(modelId: LocalModelBundleId): AsrModelConfig {
  const bundle = getBuiltinBundle(modelId)
  if (bundle.task !== 'asr') throw new Error('Unsupported ASR model configuration')
  const dir = localModelStorageService.resolveInstalledDir(bundle)
  const artifactsReady = runtimeReady(bundle)
  if (!dir || !artifactsReady) throw new Error('the local speech recognition model is not fully downloaded')
  if (bundle.runtime.engine === 'mlx') return { engine: AsrEngine.Mlx, modelDir: dir }
  const filePath = (key: string) => path.join(dir, bundleFile(bundle, key).relPath)
  if (bundle.runtime.architecture === 'streaming-zipformer')
    return {
      engine: AsrEngine.SherpaStreaming,
      modelPaths: {
        encoder: filePath('encoder'),
        decoder: filePath('decoder'),
        joiner: filePath('joiner'),
        tokens: filePath('tokens'),
        voiceActivityDetector: filePath('voiceActivityDetector')
      }
    }
  return {
    engine: AsrEngine.Sherpa,
    modelPaths: {
      encoder: filePath('encoder'),
      llm: filePath('llm'),
      embedding: filePath('embedding'),
      tokenizerDir: path.dirname(filePath('tokenizerVocab')),
      voiceActivityDetector: filePath('voiceActivityDetector')
    }
  }
}
