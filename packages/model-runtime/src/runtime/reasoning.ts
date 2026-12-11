import type { RuntimeModel } from '../types/model'

/** Extract user-defined request parameters for the selected model. */
export function getCustomParameters(model: Pick<RuntimeModel, 'customParameters'>): Record<string, unknown> {
  return (
    model.customParameters?.reduce<Record<string, unknown>>((acc, param) => {
      if (!param.name?.trim()) return acc

      if (param.type === 'json' && typeof param.value === 'string') {
        const { value } = param
        if (value === 'undefined') return { ...acc, [param.name]: undefined }
        try {
          return { ...acc, [param.name]: JSON.parse(value) }
        } catch {
          return { ...acc, [param.name]: value }
        }
      }

      return { ...acc, [param.name]: param.value }
    }, {}) ?? {}
  )
}

/** Tag used by the response-side reasoning extraction middleware. */
export function getReasoningTagName(modelId: string | undefined): string {
  if (modelId?.includes('gpt-oss')) return 'reasoning'
  if (modelId?.includes('gemini')) return 'thought'
  if (modelId?.includes('seed-oss-36b')) return 'seed:think'
  return 'think'
}
