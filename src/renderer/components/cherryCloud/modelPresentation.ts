import { isModelTagVisible, modelMatchesDisplayTag, registerModelPresentation } from '@renderer/utils/model'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'

import { CherryCloudAutoIcon } from './CherryCloudAutoIcon'

/** Registers Auto's presentation: the app icon, and only the free chip instead of capability chips. */
export function registerCherryCloudModelPresentation(): void {
  registerModelPresentation(CHERRY_CLOUD_AUTO_MODEL_ID, {
    icon: CherryCloudAutoIcon,
    displayTags: (model, options, provider) =>
      (['free'] as const).filter(
        (tag) => isModelTagVisible(tag, options) && modelMatchesDisplayTag(model, tag, provider)
      )
  })
}
