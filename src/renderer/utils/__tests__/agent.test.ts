import { describe, expect, it } from 'vitest'

import { deriveCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import {
  getAgentAvatar,
  getAgentAvatarFromConfiguration,
  getAgentDescriptionForDisplay,
  getPermissionModeCards
} from '../agent'

describe('agent utilities', () => {
  it('preserves non-blank stored avatars after trimming', () => {
    expect(getAgentAvatar('  🦞  ')).toBe('🦞')
  })

  it('prefers an uploaded image while retaining the configured emoji fallback', () => {
    expect(getAgentAvatarFromConfiguration({ avatar: '🌟' }, 'file:///avatar.webp')).toBe('file:///avatar.webp')
    expect(getAgentAvatarFromConfiguration({ avatar: '🌟' })).toBe('🌟')
  })

  it('derives a stable Cherry IP avatar from the Agent ID only for an empty or untouched default avatar', () => {
    const derived = deriveCherryIpAvatar('agent-1')

    expect(getAgentAvatarFromConfiguration({ avatar: 'cherry-ip:sprout' }, undefined, 'agent-1')).toBe(derived)
    expect(getAgentAvatarFromConfiguration({ avatar: '  ' }, undefined, 'agent-1')).toBe(derived)
    expect(getAgentAvatarFromConfiguration(undefined, undefined, 'agent-1')).toBe(derived)
    expect(getAgentAvatarFromConfiguration({}, undefined, 'agent-2')).toBe(deriveCherryIpAvatar('agent-2'))

    expect(getAgentAvatarFromConfiguration({ avatar: 'cherry-ip:sprout:cobalt' }, undefined, 'agent-1')).toBe(
      'cherry-ip:sprout:cobalt'
    )
    expect(getAgentAvatarFromConfiguration({ avatar: '🤖' }, undefined, 'agent-1')).toBe('🤖')
    expect(getAgentAvatarFromConfiguration({ avatar: 'cherry-ip:sprout' }, 'file:///a.webp', 'agent-1')).toBe(
      'file:///a.webp'
    )
    expect(
      getAgentAvatarFromConfiguration({ avatar: 'cherry-ip:sprout', builtin_role: 'assistant' }, undefined, 'agent-1')
    ).toBe('cherry-ip:sprout')
    expect(getAgentAvatarFromConfiguration({ avatar: 'cherry-ip:sprout' })).toBe('cherry-ip:sprout')
    expect(getAgentAvatarFromConfiguration({ avatar: '' })).toBe('🤖')
  })

  it('uses localized builtin Cherry Assistant description only when the stored description is empty', () => {
    const t = (key: string) => `translated:${key}`
    expect(
      getAgentDescriptionForDisplay(
        { description: '', configuration: { builtin_role: 'assistant' } },
        t as Parameters<typeof getAgentDescriptionForDisplay>[1]
      )
    ).toBe('translated:agent.builtin.cherry_assistant.description')
    expect(
      getAgentDescriptionForDisplay(
        { description: 'User description', configuration: { builtin_role: 'assistant' } },
        t as Parameters<typeof getAgentDescriptionForDisplay>[1]
      )
    ).toBe('User description')
  })
})

describe('getPermissionModeCards', () => {
  it('drops the unsupported plan mode for pi-durable agents but keeps auto', () => {
    const modes = getPermissionModeCards('pi-durable').map((card) => card.mode)
    expect(modes).not.toContain('plan')
    expect(modes).toEqual(expect.arrayContaining(['default', 'acceptEdits', 'auto', 'bypassPermissions']))
  })
})
