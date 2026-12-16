// A served ID or its unqualified name can be an intentional display name.
export function isLeakedInternalPresetSlugName(
  name: string | null | undefined,
  modelId: string,
  presetModelId: string | null | undefined
): boolean {
  return (
    !!presetModelId && name === presetModelId && modelId !== presetModelId && modelId.split('/').pop() !== presetModelId
  )
}
