import type { LocalModelRelease, ModelTask } from '@cherrystudio/provider-registry'

import type { SharedArtifactId } from '../acquisition/runtimeArtifacts'
import { engineDefinitions } from '../engines/registry'
import type { ChatArtifact } from '../engines/types'

/** How a local chat model runs: the context it may grow to and its publisher's recommended
 * sampling. Request parameters override the sampling; without them small models loop. */
export interface ChatModelRuntime {
  /** Context budget for inference. Catalog entries provide the default, which users can override. */
  maxContextSize: number
  sampling: LocalModelRelease['sampling']
  /** Memory the weights plus context need with {@link maxContextSize} and with an 8k context, as
   * GgufInsights estimates for the pinned weights on Metal. Re-measure when they change. */
  memoryBytes?: LocalModelRelease['memoryBytes']
  agentTrial?: LocalModelRelease['agentTrial']
}

type Binding<Task extends ModelTask, Runtime> = { task: Task; runtime: Runtime }

export type NativeBinding =
  | Binding<'embedding', { engine: 'transformers'; dtype: string }>
  | Binding<'ocr', { engine: 'paddle-ocr' }>
  | Binding<'redaction', { engine: 'onnx-ner' }>
  | Binding<'diarization', { engine: 'onnx-diarization' }>
  | Binding<'translation', { engine: 'llama-server' }>
  | Binding<
      'asr',
      | { engine: 'sherpa-onnx'; architecture: 'funasr-nano' | 'streaming-zipformer' }
      | { engine: 'mlx'; architecture: 'qwen3-asr' }
    >
  | Binding<'tts', { engine: 'sherpa-onnx'; architecture: 'kokoro' } | { engine: 'mlx'; architecture: 'qwen3-tts' }>

type ChatRuntime = {
  engine: LocalModelRelease['engine']
  config: ChatModelRuntime
  projector?: string
}

export type ChatBinding = Binding<'llm', ChatRuntime>
type ModelRuntime = NativeBinding['runtime'] | ChatRuntime

export function chatRuntime(release: LocalModelRelease): ChatRuntime {
  return {
    engine: release.engine,
    config: {
      maxContextSize: release.contextSize,
      sampling: release.sampling,
      memoryBytes: release.memoryBytes,
      agentTrial: release.agentTrial
    },
    projector: release.files.find((file) => file.key === 'projector')?.relPath
  }
}

export function requiredArtifacts(runtime: ChatRuntime, needsVideo?: boolean): readonly ChatArtifact[]
export function requiredArtifacts(runtime: ModelRuntime, needsVideo?: boolean): readonly SharedArtifactId[]
export function requiredArtifacts(runtime: ModelRuntime, needsVideo = true): readonly SharedArtifactId[] {
  if ('config' in runtime) return engineDefinitions[runtime.engine].artifacts(runtime.projector, needsVideo)
  switch (runtime.engine) {
    case 'transformers':
    case 'paddle-ocr':
    case 'onnx-ner':
    case 'onnx-diarization':
      return ['onnxruntime-node']
    case 'mlx':
      return ['mlx-node']
    case 'sherpa-onnx':
      return ['sherpa-onnx']
    case 'llama-server':
      return ['llama-server']
  }
}
