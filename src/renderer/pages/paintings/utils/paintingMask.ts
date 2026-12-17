import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

const MASKED_EDITING_MODEL = /^(?:google\/|models\/)?gemini-nano-banana-3(?:$|-)/i

/**
 * Image adapter families that reject a BASE_IMAGE/MASK pair before the request
 * leaves the app. `@ai-sdk/google-vertex` still throws "Gemini image models do
 * not support mask-based image editing."; #26944 patched `@ai-sdk/google`, which
 * serves the direct Gemini path only (#26989).
 */
const MASK_REJECTING_ADAPTER_FAMILIES: ReadonlySet<string> = new Set(['google-vertex'])

/** The adapter family the painting image call resolves to, when the provider is known. */
function resolveImageAdapterFamily(
  provider: Pick<Provider, 'defaultChatEndpoint' | 'endpointConfigs'> | undefined,
  model?: Pick<Model, 'endpointTypes'>
): string | undefined {
  if (!provider) return undefined
  const endpointType = model?.endpointTypes?.[0] ?? provider.defaultChatEndpoint
  return endpointType ? provider.endpointConfigs?.[endpointType]?.adapterFamily : undefined
}

/**
 * Whether the model accepts a hard edit mask (BASE_IMAGE + MASK reference pair).
 * Only Nano Banana 3 does today, and only when its provider's image adapter can
 * carry the pair; an unresolved provider keeps the model-level answer.
 */
export function supportsMaskedEditing(
  modelId: string | undefined,
  provider?: Pick<Provider, 'defaultChatEndpoint' | 'endpointConfigs'>,
  model?: Pick<Model, 'endpointTypes'>
): boolean {
  if (!modelId || !MASKED_EDITING_MODEL.test(modelId)) return false
  // The JSON image-edit dialect has no mask field and rejects masked edits
  // before submission; don't offer a mask the selected dialect cannot carry.
  if (provider?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]?.dialect?.imageEditDialect === 'json-images') {
    return false
  }
  const adapterFamily = resolveImageAdapterFamily(provider, model)
  return !adapterFamily || !MASK_REJECTING_ADAPTER_FAMILIES.has(adapterFamily)
}
