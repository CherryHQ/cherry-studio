import path from 'node:path'

import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { bundleFile, getBuiltinBundle } from '../../installation/modelBundles'
import { requiredArtifacts } from '../../runtime/modelRuntime'
import { AsrEngine, type AsrModelConfig } from './protocol'

export function resolveAsrModelPaths(modelId: LocalModelBundleId): AsrModelConfig {
  const bundle = getBuiltinBundle(modelId)
  if (bundle.task !== 'asr') throw new Error('Unsupported ASR model configuration')
  const dir = localModelStorageService.resolveInstalledDir(bundle)
  const artifactsReady = requiredArtifacts(bundle.runtime).every((id) => localModelStorageService.isArtifactReady(id))
  if (!dir || !artifactsReady) throw new Error('the local speech recognition model is not fully downloaded')
  if (bundle.runtime.engine === 'mlx') return { engine: AsrEngine.Mlx, modelDir: dir }
  const filePath = (key: string) => path.join(dir, bundleFile(bundle, key).relPath)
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
