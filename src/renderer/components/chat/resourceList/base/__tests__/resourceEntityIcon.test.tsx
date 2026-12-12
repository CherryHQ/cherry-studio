import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  renderAgentEntityIcon,
  renderAssistantEntityIcon
} from '@renderer/components/chat/resourceList/base/resourceEntityIcon'

describe('resourceEntityIcon', () => {
  it('renders static (non-animated) Cherry IP avatars with shape and color in the task list', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    const { container } = render(
      <div>
        {renderAgentEntityIcon('emoji', { configuration: { avatar: 'cherry-ip:whale:cobalt' } }, null)}
        {renderAssistantEntityIcon('emoji', { emoji: 'cherry-ip:fox:emerald' }, null)}
      </div>
    )

    expect(container.querySelector('[data-cherry-ip-outfit="whale"][data-cherry-ip-color="cobalt"]')).not.toBeNull()
    expect(container.querySelector('[data-cherry-ip-outfit="fox"][data-cherry-ip-color="emerald"]')).not.toBeNull()
    expect(rafSpy).not.toHaveBeenCalled()
    rafSpy.mockRestore()
  })
})
