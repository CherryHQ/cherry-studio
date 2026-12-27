import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import {
  alignTokenOffsets,
  decodeBioLogits,
  isRedactionLabelMap,
  mergeWindowEntities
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

const MAX_WINDOWS = 6
// Keep the tokenizer's work bounded by the original six 1,000-character input windows.
const MAX_INPUT_CHARS = MAX_WINDOWS * 1000
const WINDOW_TOKENS = 512 - 2 // Reserve <s> and </s> for every classifier call.
const WINDOW_STRIDE = WINDOW_TOKENS - 64

interface TokenizerLike {
  model?: {
    convert_ids_to_tokens?: (ids: number[]) => string[]
  }
  decode?: (ids: number[], options?: { skip_special_tokens?: boolean }) => string
  (
    text: string,
    options?: { truncation?: boolean; padding?: boolean }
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

interface RedactionHandlerDeps {
  loadModel?: (
    modelDir: RedactionModelDir,
    logger: { info: (m: string) => void; warn: (m: string) => void }
  ) => Promise<LoadedRedactionModel>
}

function readId2Label(modelDir: string): Record<string, string> {
  const labelsPath = path.join(modelDir, 'labels.json')
  const configPath = path.join(modelDir, 'config.json')
  const targetPath = existsSync(labelsPath) ? labelsPath : configPath
  const parsed = JSON.parse(readFileSync(targetPath, 'utf8')) as { id2label?: unknown }
  if (!isRedactionLabelMap(parsed.id2label)) throw new Error('Invalid redaction id2label map')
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
  throw new Error('Cannot decode redaction tokens')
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
    const id2label = readId2Label(modelDir)
    const tokenizer: TokenizerLike = await AutoTokenizer.from_pretrained(modelDir, { local_files_only: true })
    const session: OnnxSessionLike = await ort.InferenceSession.create(modelPath, profile.sessionOptions)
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

async function detectSingleText(model: LoadedRedactionModel, text: string): Promise<RedactionNerEntity[]> {
  if (!text.trim()) return []
  if (text.length > MAX_INPUT_CHARS) throw new Error('Redaction input exceeds the character budget')

  const encoded = await model.tokenizer(text, { truncation: false, padding: false })
  const ids = toNumberArray(encoded.input_ids.data)
  if (ids.length - 2 > WINDOW_TOKENS + (MAX_WINDOWS - 1) * WINDOW_STRIDE) {
    throw new Error('Redaction input exceeds the token window budget')
  }
  const tokens = convertIdsToTokens(model.tokenizer, ids)
  if (ids.length < 3 || tokens.length !== ids.length || tokens[0] !== '<s>' || tokens.at(-1) !== '</s>') {
    throw new Error('Invalid redaction token sequence')
  }
  const offsets = alignTokenOffsets(text, tokens)
  const attention = encoded.attention_mask && toNumberArray(encoded.attention_mask.data)
  if (attention && (attention.length !== ids.length || attention.some((value) => value !== 1))) {
    throw new Error('Invalid unpadded redaction attention mask')
  }

  const windowEntities: RedactionNerEntity[][] = []
  const needsTokenTypeIds = model.session.inputNames?.includes('token_type_ids') ?? false
  const numLabels = Object.keys(model.id2label).length
  // Align once in the original text so repeated tokens in overlapping windows keep their source offsets.
  for (let start = 1; start < ids.length - 1; start += WINDOW_STRIDE) {
    const end = Math.min(start + WINDOW_TOKENS, ids.length - 1)
    const inputIds = [ids[0], ...ids.slice(start, end), ids[ids.length - 1]]
    const seqLen = inputIds.length
    const feeds: Record<string, unknown> = {
      input_ids: new model.ort.Tensor('int64', toBigInt64Array(inputIds), [1, seqLen]),
      attention_mask: new model.ort.Tensor('int64', new BigInt64Array(seqLen).fill(1n), [1, seqLen])
    }
    if (needsTokenTypeIds) {
      feeds.token_type_ids = new model.ort.Tensor('int64', new BigInt64Array(seqLen), [1, seqLen])
    }

    const { logits } = await model.session.run(feeds)
    if (
      !logits ||
      logits.dims.length !== 3 ||
      logits.dims[0] !== 1 ||
      logits.dims[1] !== seqLen ||
      logits.dims[2] !== numLabels
    ) {
      throw new Error('Invalid redaction logits shape')
    }
    const windowOffsets = [null, ...offsets.slice(start, end), null]
    windowEntities.push(decodeBioLogits(text, windowOffsets, logits.data, seqLen, numLabels, model.id2label))
    if (end === ids.length - 1) break
  }

  return mergeWindowEntities(windowEntities)
}

export function createRedactionHandlers(
  deps: RedactionHandlerDeps = {}
): UtilityProcessHandlers<RedactionInferenceContract> {
  const loadModel = deps.loadModel ?? getRedactionModel
  return {
    detect: ({ modelDir, texts }, { logger }) =>
      withHardwareFallback(
        async () => {
          const model = await loadModel(modelDir, logger)
          const entitiesByText: RedactionNerEntity[][] = []
          for (const text of texts) {
            entitiesByText.push(await detectSingleText(model, text))
          }
          return { entitiesByText }
        },
        { logger, describeRequest: () => `request=redaction.detect count=${texts.length}` }
      )
  }
}

export const redactionHandlers: UtilityProcessHandlers<RedactionInferenceContract> = createRedactionHandlers()
