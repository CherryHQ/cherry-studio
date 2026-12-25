import { type CompoundIcon, useIcon } from '@cherrystudio/ui/icons'
import { getModelLogoRef, getModelPresentationOverride } from '@renderer/utils/model'

/** A model's logo; undefined while it loads or when none is known. `getModelLogoRef` resolves the arguments. */
export function useModelLogo(...args: Parameters<typeof getModelLogoRef>): CompoundIcon | undefined {
  const [model] = args
  const override = model ? getModelPresentationOverride(model.id) : undefined
  const icon = useIcon(override?.icon ? undefined : getModelLogoRef(...args))
  return override?.icon ?? icon
}
