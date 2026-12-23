import { type CompoundIcon, useIcon } from '@cherrystudio/ui/icons'
import { getModelLogoRef } from '@renderer/utils/model'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'

import { CherryCloudAutoIcon } from './CherryCloudAutoIcon'

/** A model's logo; undefined while it loads or when none is known. `getModelLogoRef` resolves the arguments. */
export function useModelLogo(...args: Parameters<typeof getModelLogoRef>): CompoundIcon | undefined {
  const [model] = args
  const isAuto = model?.id === CHERRY_CLOUD_AUTO_MODEL_ID
  const icon = useIcon(isAuto ? undefined : getModelLogoRef(...args))
  return isAuto ? CherryCloudAutoIcon : icon
}
