const MASKED_EDITING_MODEL = /^(?:google\/|models\/)?gemini-nano-banana-3(?:$|-)/i

/**
 * Whether the model accepts a hard edit mask (BASE_IMAGE + MASK reference pair).
 * Only Nano Banana 3 does today; every other Gemini image model rejects a mask.
 */
export function supportsMaskedEditing(modelId: string | undefined): boolean {
  return !!modelId && MASKED_EDITING_MODEL.test(modelId)
}
