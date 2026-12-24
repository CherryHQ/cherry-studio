import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import {
  alignTokenOffsets,
  decodeBioLogits,
  mergeWindowEntities,
  splitTextIntoWindows
} from '@main/ai/localModel/capabilities/redaction/bioDecoder'
import type { RedactionModelDir, RedactionNerEntity } from '@main/ai/localModel/capabilities/redaction/protocol'
import type { RedactionInferenceContract } from '@main/ai/localModel/runtime/inferenceProcess'
import type { UtilityProcessHandlers } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import {
  cacheResource,
  currentRuntimeProfile,
  getOnnxRuntime,
  getTransformers,
  withHardwareFallback
} from './inferenceRuntime'

const MAX_SEQUENCE_LENGTH = 512

interface TokenizerLike {
  model?: {
    convert_ids_to_tokens?: (ids: number[]) => string[]
  }
  decode?: (ids: number[], options?: { skip_special_tokens?: boolean }) => string
  (
    text: string,
    options?: { truncation?: boolean; max_length?: number; padding?: boolean }
  ): Promise<{
    input_ids: { data: BigInt64Array | number[] | Iterable<bigint | number> }
    attention_mask?: { data: BigInt64Array | number[] | Iterable<bigint | number> }
  }>
}

interface OnnxSessionLike {
  inputNames?: readonly string[]
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: Float32Array | number[]; dims: number[] }>>
  release?: () => Promise<void> | void
}

interface LoadedRedactionModel {
  tokenizer: TokenizerLike
  session: OnnxSessionLike
  id2label: Record<string, string>
  ort: { Tensor: new (type: string, data: BigInt64Array, dims: number[]) => unknown }
  dispose: () => Promise<void> | void
}

export interface RedactionHandlerDeps {
  loadModel?: (
    modelDir: RedactionModelDir,
    logger: { info: (m: string) => void; warn: (m: string) => void }
  ) => Promise<LoadedRedactionModel>
}

function readId2Label(modelDir: string): Record<string, string> {
  const labelsPath = path.join(modelDir, 'labels.json')
  const configPath = path.join(modelDir, 'config.json')
  const targetPath = existsSync(labelsPath) ? labelsPath : configPath
  const parsed = JSON.parse(readFileSync(targetPath, 'utf8')) as { id2label?: Record<string, string> }
  if (!parsed.id2label || typeof parsed.id2label !== 'object') {
    throw new Error(`Missing id2label map in ${targetPath}`)
  }
  return parsed.id2label
}

function toNumberArray(data: BigInt64Array | number[] | Iterable<bigint | number>): number[] {
  const out: number[] = []
  for (const value of data) {
    out.push(Number(value))
  }
  return out
}

function toBigInt64Array(values: readonly number[]): BigInt64Array {
  const out = new BigInt64Array(values.length)
  for (let i = 0; i < values.length; i += 1) {
    out[i] = BigInt(values[i])
  }
  return out
}

function convertIdsToTokens(tokenizer: TokenizerLike, ids: readonly number[]): string[] {
  if (typeof tokenizer.model?.convert_ids_to_tokens === 'function') {
    return tokenizer.model.convert_ids_to_tokens([...ids])
  }
  if (typeof tokenizer.decode === 'function') {
    return ids.map((id) => tokenizer.decode!([id], { skip_special_tokens: false }))
  }
  return ids.map(() => '')
}

function getRedactionModel(
  modelDir: RedactionModelDir,
  logger: { info: (m: string) => void; warn: (m: string) => void }
): Promise<LoadedRedactionModel> {
  return cacheResource(modelDir, async () => {
    const { AutoTokenizer } = getTransformers()
    const ort = getOnnxRuntime()
    const profile = currentRuntimeProfile()
    const modelPath = path.join(modelDir, 'model_int8.onnx')
    const [tokenizer, session] = await Promise.all([
      AutoTokenizer.from_pretrained(modelDir) as Promise<TokenizerLike>,
      ort.InferenceSession.create(modelPath, profile.sessionOptions) as Promise<OnnxSessionLike>
    ])
    const id2label = readId2Label(modelDir)
    if (profile.id !== 'cpu') logger.info(`hardware provider active provider=${profile.id} runtime=redaction`)
    return {
      tokenizer,
      session,
      id2label,
      ort,
      dispose: () => session.release?.()
    }
  })
}

async function detectSingleText(
  model: LoadedRedactionModel,
  text: string,
  maxWindows: number | undefined,
  minScore: number | undefined
): Promise<RedactionNerEntity[]> {
  if (!text.trim()) return []
  const windows = splitTextIntoWindows(text, 1000, 200, maxWindows)
  const windowEntities: RedactionNerEntity[][] = []
  const needsTokenTypeIds = model.session.inputNames?.includes('token_type_ids') ?? false

  for (const win of windows) {
    const encoded = await model.tokenizer(win.text, {
      truncation: true,
      max_length: MAX_SEQUENCE_LENGTH,
      padding: false
    })
    const inputIds = toNumberArray(encoded.input_ids.data)
    if (inputIds.length === 0) continue

    const attentionMask = encoded.attention_mask ? toNumberArray(encoded.attention_mask.data) : inputIds.map(() => 1)
    const seqLen = inputIds.length
    const feeds: Record<string, unknown> = {
      input_ids: new model.ort.Tensor('int64', toBigInt64Array(inputIds), [1, seqLen]),
      attention_mask: new model.ort.Tensor('int64', toBigInt64Array(attentionMask), [1, seqLen])
    }
    if (needsTokenTypeIds) {
      feeds.token_type_ids = new model.ort.Tensor('int64', new BigInt64Array(seqLen), [1, seqLen])
    }

    const outputs = await model.session.run(feeds)
    const logitsTensor = outputs.logits ?? Object.values(outputs)[0]
    if (!logitsTensor || logitsTensor.dims.length < 3) continue

    const numLabels = logitsTensor.dims[2]
    const tokens = convertIdsToTokens(model.tokenizer, inputIds)
    const offsets = alignTokenOffsets(win.text, tokens)
    const entities = decodeBioLogits(win.text, offsets, logitsTensor.data, seqLen, numLabels, model.id2label, minScore)
    windowEntities.push(
      entities.map((entity) => ({
        ...entity,
        start: entity.start + win.offset,
        end: entity.end + win.offset
      }))
    )
  }

  return mergeWindowEntities(windowEntities)
}

export function createRedactionHandlers(
  deps: RedactionHandlerDeps = {}
): UtilityProcessHandlers<RedactionInferenceContract> {
  const loadModel = deps.loadModel ?? getRedactionModel
  return {
    detect: ({ modelDir, texts, maxWindows, minScore }, { logger }) =>
      withHardwareFallback(
        async () => {
          const model = await loadModel(modelDir, logger)
          const entitiesByText: RedactionNerEntity[][] = []
          for (const text of texts) {
            entitiesByText.push(await detectSingleText(model, text, maxWindows, minScore))
          }
          return { entitiesByText }
        },
        { logger, describeRequest: () => `request=redaction.detect count=${texts.length}` }
      )
  }
}

export const redactionHandlers: UtilityProcessHandlers<RedactionInferenceContract> = createRedactionHandlers()
