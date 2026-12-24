import type { LocalModelRelease, ModelTask } from '@cherrystudio/provider-registry'

import type { SharedArtifactId } from '../acquisition/runtimeArtifacts'

/** How a local chat model runs: the context it may grow to and its publisher's recommended
 * sampling. Request parameters override the sampling; without them small models loop. */
export interface ChatModelRuntime {
  /** Context budget for inference. Catalog entries provide the default, which users can override. */
  maxContextSize: number
  sampling: LocalModelRelease['sampling']
  /** Memory the weights plus context need with {@link maxContextSize} and with an 8k context, as
   * node-llama-cpp's GgufInsights estimates for the pinned weights on Metal. Re-measure when they change. */
  memoryBytes?: { maxContext: number; minContext: number }
  /** Verified tool-loop evidence for this model revision, backend and full context. */
  agentTrial?: {
    cpu: string
    memoryBytes: number
    engineVersion: string
    backend: 'metal'
    medianFirstTokenMs?: number
    medianTokensPerSecond?: number
  }
}

type Binding<Task extends ModelTask, Runtime> = { task: Task; runtime: Runtime }

export type NativeBinding =
  | Binding<'embedding', { engine: 'transformers'; dtype: string }>
  | Binding<'ocr', { engine: 'paddle-ocr' }>
  | Binding<
      'asr',
      { engine: 'sherpa-onnx'; architecture: 'funasr-nano' } | { engine: 'mlx'; architecture: 'qwen3-asr' }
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
    config: { maxContextSize: release.contextSize, sampling: release.sampling },
    projector: release.files.find((file) => file.key === 'projector')?.relPath
  }
}

export function videoDecoder(runtime: ChatRuntime) {
  return runtime.engine === 'llama-server' && runtime.projector ? 'ffmpeg' : undefined
}

type ChatArtifacts =
  | readonly []
  | readonly [Exclude<ChatRuntime['engine'], 'mlx' | 'ryzen-hybrid-bridge'> | 'mlx-node']
  | readonly ['llama-server', 'ffmpeg']

export function requiredArtifacts(runtime: ChatRuntime, needsVideo?: boolean): ChatArtifacts
export function requiredArtifacts(runtime: ModelRuntime): readonly SharedArtifactId[]
export function requiredArtifacts(runtime: ModelRuntime, needsVideo = true): readonly SharedArtifactId[] {
  switch (runtime.engine) {
    case 'ryzen-hybrid-bridge':
      return []
    case 'transformers':
    case 'paddle-ocr':
      return ['onnxruntime-node']
    case 'mlx':
      return ['mlx-node']
    case 'sherpa-onnx':
    case 'node-llama-cpp':
      return [runtime.engine]
    case 'llama-server': {
      const decoder = needsVideo && videoDecoder(runtime)
      return decoder ? [runtime.engine, decoder] : [runtime.engine]
    }
  }
}
