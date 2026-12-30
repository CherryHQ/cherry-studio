import { bundledModels } from '../bundled-models'
import { localModelMetadata } from '../schemas/local-model'

export function modelMetadata(modelId: string, contextWindow?: number) {
  const model = bundledModels.models.find((entry) => entry.id === modelId)
  if (!model) throw new Error(`Missing base model: ${modelId}`)
  return {
    modelId,
    functionCall: model.capabilities?.includes('function-call') ?? false,
    ...localModelMetadata.parse({ ...model, contextWindow: contextWindow ?? model.contextWindow })
  }
}

export function sources(repo: string, huggingface: string, modelscope: string, first: 'huggingface' | 'modelscope') {
  const entries: { source: 'huggingface' | 'hf-mirror' | 'modelscope'; repo: string; revision: string }[] = [
    { source: 'huggingface', repo, revision: huggingface },
    { source: 'hf-mirror', repo, revision: huggingface },
    { source: 'modelscope', repo, revision: modelscope }
  ]
  return first === 'huggingface' ? entries : entries.reverse()
}
