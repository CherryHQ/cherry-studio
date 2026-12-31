import { application } from '@application'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import type {
  UtilityProcessContract,
  UtilityProcessDefinition,
  UtilityProcessMethod,
  UtilityProcessStreamMethod
} from '@main/core/utilityProcess/types'

import type { SharedArtifactId } from '../acquisition/runtimeArtifacts'
import type {
  AsrSegment,
  AsrTranscribePayload,
  RecognitionUpdate,
  SpeechDetection,
  StreamingAsrModelPaths
} from '../capabilities/asr/protocol'
import type { EmbeddingCountTokensPayload, EmbeddingEmbedPayload } from '../capabilities/embedding/protocol'
import type { OcrLine, OcrRecognizePayload } from '../capabilities/ocr/protocol'
import type { RedactionDetectPayload, RedactionDetectResult } from '../capabilities/redaction/protocol'
import { runtimeArtifactManager } from '../installation/RuntimeArtifactManager'
import { CPU_LOCAL_INFERENCE_PROFILE, resolveLocalInferenceProfile } from './inferenceAcceleration'
import type { InferenceInitData, LocalInferenceRuntimeProfile } from './protocol'

export type EmbeddingInferenceContract = {
  methods: {
    embed: UtilityProcessMethod<EmbeddingEmbedPayload, number[][]>
    countTokens: UtilityProcessMethod<EmbeddingCountTokensPayload, number[]>
  }
}

export type OcrInferenceContract = {
  methods: {
    recognize: UtilityProcessMethod<OcrRecognizePayload, { text: string; lines: OcrLine[][] }>
  }
}

export type RedactionInferenceContract = {
  methods: {
    detect: UtilityProcessMethod<RedactionDetectPayload, RedactionDetectResult>
  }
}

export type AsrInferenceContract = {
  methods: {
    transcribe: UtilityProcessMethod<AsrTranscribePayload, { text: string; segments: AsrSegment[] }>
  }
  streams: {
    transcribe: UtilityProcessStreamMethod<
      { modelDir: string; sampleRate: number },
      { metadata: { startFrame: number }; payload: Uint8Array },
      {
        metadata:
          | { type: 'ready' }
          | { type: 'revision'; revision: number; text: string; provisionalStart: number; final: boolean }
      },
      { text: string }
    >
    /** Has no length limit. */
    recognize: UtilityProcessStreamMethod<
      { modelPaths: StreamingAsrModelPaths; detection?: SpeechDetection },
      /** Only audio has a payload. */
      { metadata: { type: 'audio'; startFrame: number } | { type: 'settle' }; payload?: Uint8Array },
      {
        metadata:
          | { type: 'ready' }
          | { type: 'segment'; index: number; revision: number; start: number; end: number; final: boolean }
          | Exclude<RecognitionUpdate, { type: 'segment' }>
        /** The words of a segment as JSON, because frame metadata is flat. */
        payload?: Uint8Array
      },
      null
    >
  }
}

const INFERENCE_IDLE_TIMEOUT_MS = 60 * 1000

type RuntimeProfileResolver = () => LocalInferenceRuntimeProfile

export type InferenceProcessDefinition<Contract extends UtilityProcessContract> = UtilityProcessDefinition<
  Contract,
  InferenceInitData
> &
  Readonly<{ resolveRuntimeProfile: RuntimeProfileResolver }>

function resolveConfiguredRuntimeProfile(): LocalInferenceRuntimeProfile {
  return resolveLocalInferenceProfile(
    application.get('PreferenceService').get('feature.local_model.hardware_acceleration.enabled')
  )
}

function createInferenceInitData(
  artifacts: readonly SharedArtifactId[],
  resolveRuntimeProfile: RuntimeProfileResolver
): InferenceInitData {
  return {
    appPath: application.getPath('app.root'),
    artifactPaths: Object.fromEntries(artifacts.map((id) => [id, runtimeArtifactManager.entryPath(id)])),
    runtimeProfile: resolveRuntimeProfile()
  }
}

export function defineInferenceProcess<Contract extends UtilityProcessContract>({
  artifacts,
  id,
  entry,
  idleTimeoutMs = INFERENCE_IDLE_TIMEOUT_MS,
  resolveRuntimeProfile = resolveConfiguredRuntimeProfile
}: {
  artifacts: readonly SharedArtifactId[]
  id: string
  entry: string
  idleTimeoutMs?: number
  resolveRuntimeProfile?: RuntimeProfileResolver
}): InferenceProcessDefinition<Contract> {
  const definition = defineUtilityProcess<Contract, InferenceInitData>({
    id,
    entry,
    cancellation: 'terminate',
    idleTimeoutMs,
    createInitData: () => createInferenceInitData(artifacts, resolveRuntimeProfile)
  })
  return Object.freeze({ ...definition, resolveRuntimeProfile })
}

export const embeddingInferenceProcess = defineInferenceProcess<EmbeddingInferenceContract>({
  artifacts: ['onnxruntime-node'],
  id: 'inference.embedding',
  entry: 'inference-embedding'
})

export const ocrInferenceProcess = defineInferenceProcess<OcrInferenceContract>({
  artifacts: ['onnxruntime-node'],
  id: 'inference.ocr',
  entry: 'inference-ocr'
})

export const redactionInferenceProcess = defineInferenceProcess<RedactionInferenceContract>({
  artifacts: ['onnxruntime-node'],
  id: 'inference.redaction',
  entry: 'inference-redaction',
  // Keep the worker warm across normal chat pauses to avoid repeated cold-start timeouts.
  idleTimeoutMs: 10 * 60_000,
  // astrlink-guard-int8 uses external .onnx_data weights that fail under CoreML EP; CPU INT8 avoids cold fallback churn.
  resolveRuntimeProfile: () => CPU_LOCAL_INFERENCE_PROFILE
})
