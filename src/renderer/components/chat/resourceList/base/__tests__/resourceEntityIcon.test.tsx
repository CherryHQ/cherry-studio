import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  renderAgentEntityIcon,
  renderAssistantEntityIcon,
  supportsAgentAvatarState
} from '@renderer/components/chat/resourceList/base/resourceEntityIcon'
import { deriveCherryIpAvatar, parseCherryIpAvatarSpec } from '@shared/utils/cherryIpAvatar'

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

  it('shows each Agent with an empty or untouched default avatar its own derived avatar', () => {
    const ids = ['3f2b8c1e-0a4d-4e7f-9b21-6c5d8e9f0a1b', '7c9e6679-7425-40de-944b-e07fc1f90ae7']
    const { container } = render(
      <div>
        {renderAgentEntityIcon('emoji', { id: ids[0], configuration: { avatar: 'cherry-ip:sprout' } }, null)}
        {renderAgentEntityIcon('emoji', { id: ids[1], configuration: {} }, null)}
        {renderAgentEntityIcon('emoji', { id: 'custom', configuration: { avatar: 'cherry-ip:sprout:violet' } }, null)}
      </div>
    )

    const shown = [...container.querySelectorAll('[data-cherry-ip-outfit]')].map(
      (node) => `cherry-ip:${node.getAttribute('data-cherry-ip-outfit')}:${node.getAttribute('data-cherry-ip-color')}`
    )
    const expected = ids.map((id) => parseCherryIpAvatarSpec(deriveCherryIpAvatar(id))!)
    expect(shown).toEqual([
      ...expected.map((spec) => `cherry-ip:${spec.outfit}:${spec.color}`),
      'cherry-ip:sprout:violet'
    ])
    expect(shown[0]).not.toBe(shown[1])
  })

  it('uses LocalAgentIcon for untouched local agents and custom avatars once customized', () => {
    const defaultLocal = {
      id: 'default-local',
      localRuntime: {
        runtimeId: 'rt-codex',
        presetId: 'codex',
        providerId: 'prov-codex',
        enabled: true,
        args: [],
        env: {}
      },
      configuration: {}
    }
    const customizedLocal = {
      id: 'custom-local',
      localRuntime: {
        runtimeId: 'rt-codex',
        presetId: 'codex',
        providerId: 'prov-codex',
        enabled: true,
        args: [],
        env: {}
      },
      configuration: { avatar: 'cherry-ip:fox:emerald' }
    }

    expect(supportsAgentAvatarState('emoji', defaultLocal)).toBe(false)
    expect(supportsAgentAvatarState('emoji', customizedLocal)).toBe(true)

    const { container } = render(
      <div>
        <div data-testid="default">{renderAgentEntityIcon('emoji', defaultLocal, null)}</div>
        <div data-testid="custom">{renderAgentEntityIcon('emoji', customizedLocal, null)}</div>
      </div>
    )
    expect(container.querySelector('[data-testid="default"] [data-cherry-ip-outfit]')).toBeNull()
    expect(
      container.querySelector('[data-testid="custom"] [data-cherry-ip-outfit="fox"][data-cherry-ip-color="emerald"]')
    ).not.toBeNull()
  })
})
