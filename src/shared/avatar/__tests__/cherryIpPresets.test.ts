import { describe, expect, it } from 'vitest'

import {
  CHERRY_IP_AVATAR_PREFIX,
  CHERRY_IP_COLOR_IDS,
  CHERRY_IP_OUTFIT_IDS,
  CherryIpOutfitIdSchema,
  DEFAULT_CHERRY_IP_COLOR,
  DEFAULT_CHERRY_IP_OUTFIT,
  isCherryIpAvatar,
  parseCherryIpAvatar,
  parseCherryIpAvatarColor,
  parseCherryIpAvatarSpec,
  tagCherryIpAvatar
} from '@shared/avatar/cherryIpPresets'
import { agentRequestSchemas } from '@shared/ipc/schemas/agent'
import { assistantRequestSchemas } from '@shared/ipc/schemas/assistant'

describe('cherryIpPresets', () => {
  it('pins "sprout" first as the default and includes all 11 minimal-face shapes', () => {
    expect(CHERRY_IP_OUTFIT_IDS[0]).toBe('sprout')
    expect(DEFAULT_CHERRY_IP_OUTFIT).toBe('sprout')
    expect(CHERRY_IP_OUTFIT_IDS).toEqual([
      'sprout',
      'flame',
      'whale',
      'orbit',
      'spirit',
      'ghost',
      'spark',
      'mochi',
      'visor',
      'fox',
      'cloud'
    ])
    expect(new Set(CHERRY_IP_OUTFIT_IDS).size).toBe(11)
  })

  it('round-trips every shape + color combination via tagCherryIpAvatar / parseCherryIpAvatarSpec', () => {
    expect(CHERRY_IP_COLOR_IDS).toHaveLength(8)
    expect(DEFAULT_CHERRY_IP_COLOR).toBe('cherry')
    expect(tagCherryIpAvatar('sprout', 'cherry')).toBe('cherry-ip:sprout')
    expect(tagCherryIpAvatar('whale', 'cobalt')).toBe('cherry-ip:whale:cobalt')
    expect(parseCherryIpAvatarSpec('cherry-ip:whale:cobalt')).toEqual({ outfit: 'whale', color: 'cobalt' })
    expect(parseCherryIpAvatar('cherry-ip:whale:cobalt')).toBe('whale')
    expect(parseCherryIpAvatarColor('cherry-ip:whale:cobalt')).toBe('cobalt')
    expect(parseCherryIpAvatarSpec('cherry-ip:whale:invalid-color')).toBeUndefined()
    expect(parseCherryIpAvatarSpec('cherry-ip:whale:cobalt:extra')).toBeUndefined()

    for (const outfitId of CHERRY_IP_OUTFIT_IDS) {
      const tagged = tagCherryIpAvatar(outfitId)
      expect(tagged).toBe(`${CHERRY_IP_AVATAR_PREFIX}${outfitId}`)
      expect(parseCherryIpAvatar(tagged)).toBe(outfitId)
      expect(parseCherryIpAvatarColor(tagged)).toBe('cherry')
      expect(isCherryIpAvatar(tagged)).toBe(true)
      expect(CherryIpOutfitIdSchema.safeParse(outfitId).success).toBe(true)
    }
  })

  it('migrates legacy saved cherry-ip presets to the default shape on read', () => {
    expect(parseCherryIpAvatar('cherry-ip:none')).toBe('sprout')
    expect(parseCherryIpAvatar('cherry-ip:pm')).toBe('sprout')
    expect(parseCherryIpAvatar('cherry-ip:coder')).toBe('sprout')
    expect(isCherryIpAvatar('cherry-ip:coder')).toBe(true)
  })

  it('rejects invalid, empty, or non-preset avatar strings', () => {
    const invalidInputs = [
      undefined,
      '',
      '🤖',
      'sprout',
      'cherry-ip:',
      'cherry-ip:unknown',
      'cherry-ip:SPROUT',
      'cherry-ip: sprout',
      'file:///avatar.png',
      'https://example.com/cherry-ip:sprout.png'
    ]
    for (const value of invalidInputs) {
      expect(parseCherryIpAvatar(value)).toBeUndefined()
      expect(isCherryIpAvatar(value)).toBe(false)
    }
  })

  it('validates agent.set_avatar and assistant.set_avatar IPC schemas for minimal-face preset payloads', () => {
    const agentSchema = agentRequestSchemas['agent.set_avatar'].input
    const assistantSchema = assistantRequestSchemas['assistant.set_avatar'].input

    expect(agentSchema.safeParse({ agentId: 'a1', avatar: { kind: 'preset', preset: 'sprout' } }).success).toBe(true)
    expect(
      agentSchema.safeParse({ agentId: 'a1', avatar: { kind: 'preset', preset: 'whale', color: 'cobalt' } }).success
    ).toBe(true)
    expect(
      agentSchema.safeParse({ agentId: 'a1', avatar: { kind: 'preset', preset: 'whale', color: 'rainbow' } }).success
    ).toBe(false)
    expect(agentSchema.safeParse({ agentId: 'a1', avatar: { kind: 'preset', preset: 'not-real' } }).success).toBe(false)

    const validAssistantId = '00000000-0000-4000-8000-000000000001'
    expect(
      assistantSchema.safeParse({ assistantId: validAssistantId, avatar: { kind: 'preset', preset: 'orbit' } }).success
    ).toBe(true)
    expect(
      assistantSchema.safeParse({ assistantId: validAssistantId, avatar: { kind: 'preset', preset: 'invalid' } })
        .success
    ).toBe(false)
  })
})
