import { describe, expect, it } from 'vitest'

import {
  advanceCherryIpRig,
  CHERRY_IP_COLOR_IDS,
  CHERRY_IP_OUTFIT_IDS,
  CHERRY_IP_STATES,
  CHERRY_IP_VIEWBOX,
  clearCherryIpRigGaze,
  computeCherryIpFrame,
  createCherryIpRig,
  DEFAULT_CHERRY_IP_COLOR,
  DEFAULT_CHERRY_IP_OUTFIT,
  deriveCherryIpStateFromMessage,
  isCherryIpAvatar,
  isCherryIpRigSettled,
  parseCherryIpAvatar,
  parseCherryIpAvatarColor,
  parseCherryIpAvatarSpec,
  resolveCherryIpPalette,
  setCherryIpRigGaze,
  setCherryIpRigOutfit,
  setCherryIpRigState,
  tagCherryIpAvatar
} from '../index'

describe('@cherrystudio/cherry-avatar (platform-independent)', () => {
  it('tags and parses all 11 shapes and 8 colors', () => {
    expect(CHERRY_IP_OUTFIT_IDS).toHaveLength(11)
    expect(CHERRY_IP_OUTFIT_IDS[0]).toBe(DEFAULT_CHERRY_IP_OUTFIT)
    expect(CHERRY_IP_COLOR_IDS).toHaveLength(8)

    expect(tagCherryIpAvatar('sprout')).toBe('cherry-ip:sprout')
    expect(tagCherryIpAvatar('sprout', DEFAULT_CHERRY_IP_COLOR)).toBe('cherry-ip:sprout')
    expect(tagCherryIpAvatar('whale', 'cobalt')).toBe('cherry-ip:whale:cobalt')

    expect(parseCherryIpAvatarSpec('cherry-ip:whale:cobalt')).toEqual({ outfit: 'whale', color: 'cobalt' })
    expect(parseCherryIpAvatar('cherry-ip:coder')).toBe('sprout')
    expect(parseCherryIpAvatarColor('cherry-ip:fox:emerald')).toBe('emerald')
    expect(isCherryIpAvatar('cherry-ip:unknown')).toBe(false)
  })

  it('adapts ink palette for dark mode', () => {
    const lightInk = resolveCherryIpPalette('ink', false)
    const darkInk = resolveCherryIpPalette('ink', true)
    expect(lightInk.body).toBe('#18181B')
    expect(darkInk.body).toBe('#F3F4F6')
    expect(darkInk.eye).toBe('#18181B')
  })

  it('computes deterministic static frames for every outfit and state without DOM', () => {
    expect(CHERRY_IP_VIEWBOX).toBe('8 14 184 172')
    const palette = resolveCherryIpPalette('cherry', false)
    for (const outfit of CHERRY_IP_OUTFIT_IDS) {
      for (const state of CHERRY_IP_STATES) {
        const rig = createCherryIpRig({ outfit, state, animated: false, random: () => 0.5 })
        const frame = computeCherryIpFrame(rig, palette, true, () => 0.5)
        expect(frame.bodyPath.startsWith('M')).toBe(true)
        expect(frame.eyeLPath.startsWith('M')).toBe(true)
        expect(frame.eyeRPath.startsWith('M')).toBe(true)
        expect(frame.spiritTransform).toContain('translate(')
      }
    }
  })

  it('advances spring transitions, gaze tracking, and settles stationary states', () => {
    const palette = resolveCherryIpPalette('cobalt', false)
    const rig = createCherryIpRig({ outfit: 'sprout', state: 'idle', trackMouse: true, random: () => 0.5 })

    setCherryIpRigGaze(rig, 0.8, -0.4)
    advanceCherryIpRig(rig, 0.05)
    expect(rig.focusX).toBeGreaterThan(0)
    expect(rig.focusY).toBeLessThan(0)

    clearCherryIpRigGaze(rig)
    expect(rig.cursorAge).toBe(10)

    setCherryIpRigOutfit(rig, 'fox')
    expect(rig.shape).toBe('fox')
    expect(rig.pop).toBe(0)

    setCherryIpRigState(rig, 'paused', true, () => 0.5)
    expect(isCherryIpRigSettled(rig)).toBe(false)

    // Advance past spring settle time (1.42s) and clear dirty flag after painting
    for (let i = 0; i < 40; i += 1) {
      advanceCherryIpRig(rig, 0.05)
      rig.dirty = false
      computeCherryIpFrame(rig, palette, false, () => 0.5)
    }
    expect(isCherryIpRigSettled(rig)).toBe(true)
  })

  it('derives avatar animation states from platform-neutral message status and parts', () => {
    expect(deriveCherryIpStateFromMessage('success', [], false, false)).toBe('idle')
    expect(deriveCherryIpStateFromMessage('success', [], true, false)).toBe('success')
    expect(deriveCherryIpStateFromMessage('error', [], false, false)).toBe('error')
    expect(deriveCherryIpStateFromMessage('pending', [{ type: 'reasoning', state: 'streaming' }], false, true)).toBe(
      'thinking'
    )
    expect(deriveCherryIpStateFromMessage('pending', [{ type: 'tool-web_search' }], false, true)).toBe('searching')
    expect(deriveCherryIpStateFromMessage('pending', [{ type: 'tool-bash' }], false, true)).toBe('running')
    expect(
      deriveCherryIpStateFromMessage('pending', [{ type: 'tool-bash', state: 'approval-requested' }], false, true)
    ).toBe('paused')
  })
})
