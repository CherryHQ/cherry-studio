import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import appLogo from '@renderer/assets/images/logo.png'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { registerCherryCloudModelPresentation } from '@renderer/components/cherryCloud/modelPresentation'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'

describe('useModelLogo', () => {
  // Auto has no model artwork; it must show the official app icon, not the Cherry Cloud provider mark.
  it('shows the official app icon for Cherry Cloud Auto', () => {
    registerCherryCloudModelPresentation()
    const { container } = render(
      <ModelAvatar
        model={{ id: CHERRY_CLOUD_AUTO_MODEL_ID, name: '默认', providerId: 'cherryai-subscription' }}
        size={24}
      />
    )
    expect(container.querySelector('img')).toHaveAttribute('src', appLogo)
  })
})
