import { describe, expect, it, vi } from 'vitest'

import {
  advanceCherryIpRig,
  CHERRY_IP_COLOR_IDS,
  CHERRY_IP_OUTFIT_IDS,
  CHERRY_IP_SHAPES,
  CHERRY_IP_STATES,
  CHERRY_IP_VIEWBOX,
  clearCherryIpRigGaze,
  computeCherryIpFrame,
  createCherryIpRig,
  DEFAULT_CHERRY_IP_COLOR,
  DEFAULT_CHERRY_IP_OUTFIT,
  deriveCherryIpAvatar,
  isCherryIpAvatar,
  isCherryIpCustomColor,
  isCherryIpRigSettled,
  parseCherryIpAvatar,
  parseCherryIpAvatarColor,
  parseCherryIpAvatarSpec,
  pickRandomCherryIpAvatar,
  resolveCherryIpPalette,
  setCherryIpRigGaze,
  setCherryIpRigOutfit,
  setCherryIpRigState,
  tagCherryIpAvatar
} from '../index'

describe('@cherrystudio/cherry-avatar (platform-independent)', () => {
  it('tags and parses all 11 shapes and 8 colors with forward-compatible slug degradation', () => {
    expect(CHERRY_IP_OUTFIT_IDS).toHaveLength(11)
    expect(CHERRY_IP_OUTFIT_IDS[0]).toBe(DEFAULT_CHERRY_IP_OUTFIT)
    expect(CHERRY_IP_COLOR_IDS).toHaveLength(8)

    expect(tagCherryIpAvatar('sprout')).toBe('cherry-ip:sprout')
    expect(tagCherryIpAvatar('sprout', DEFAULT_CHERRY_IP_COLOR)).toBe('cherry-ip:sprout')
    expect(tagCherryIpAvatar('whale', 'cobalt')).toBe('cherry-ip:whale:cobalt')

    expect(parseCherryIpAvatarSpec('cherry-ip:whale:cobalt')).toEqual({ outfit: 'whale', color: 'cobalt' })
    expect(parseCherryIpAvatar('cherry-ip:coder')).toBe('sprout')
    expect(parseCherryIpAvatarColor('cherry-ip:fox:emerald')).toBe('emerald')
    expect(parseCherryIpAvatarSpec('cherry-ip:future-shape:future-color')).toEqual({
      outfit: 'sprout',
      color: 'cherry'
    })
    expect(isCherryIpAvatar('cherry-ip:INVALID')).toBe(false)
    expect(isCherryIpAvatar('cherry-ip:')).toBe(false)
  })

  it('picks every outfit and color pairing at random except the default sprout/cherry', () => {
    const pairings = CHERRY_IP_OUTFIT_IDS.length * CHERRY_IP_COLOR_IDS.length
    const random = vi.spyOn(Math, 'random')
    const picks = new Set<string>()
    for (let step = 0; step < pairings - 1; step += 1) {
      random.mockReturnValueOnce((step + 0.5) / (pairings - 1))
      picks.add(pickRandomCherryIpAvatar())
    }
    for (const edge of [0, 0.999999]) {
      random.mockReturnValueOnce(edge)
      picks.add(pickRandomCherryIpAvatar())
    }
    random.mockRestore()

    expect(picks.size).toBe(pairings - 1)
    expect(picks).not.toContain(tagCherryIpAvatar(DEFAULT_CHERRY_IP_OUTFIT))
    for (const tag of picks) {
      const spec = parseCherryIpAvatarSpec(tag)
      expect(spec && tagCherryIpAvatar(spec.outfit, spec.color)).toBe(tag)
    }
  })

  it('derives a stable avatar per seed that spreads across outfits and colors', () => {
    // Deterministic UUID-shaped seeds: a random batch plus a run created in quick succession.
    let state = 42
    const hex = (length: number) =>
      Array.from({ length }, () => {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0
        return (state >>> 16).toString(16).slice(-1)
      }).join('')
    const randomIds = Array.from({ length: 300 }, () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`)
    const sequentialIds = Array.from(
      { length: 100 },
      (_, i) => `0194f0c2-7a3b-7000-8000-${i.toString(16).padStart(12, '0')}`
    )

    for (const ids of [randomIds, sequentialIds]) {
      const avatars = ids.map(deriveCherryIpAvatar)
      expect(ids.map(deriveCherryIpAvatar)).toEqual(avatars)

      const specs = avatars.map((avatar) => parseCherryIpAvatarSpec(avatar)!)
      expect(new Set(specs.map((spec) => spec.outfit)).size).toBe(CHERRY_IP_OUTFIT_IDS.length)
      expect(new Set(specs.map((spec) => spec.color)).size).toBe(CHERRY_IP_COLOR_IDS.length)

      const counts = new Map<string, number>()
      for (const avatar of avatars) counts.set(avatar, (counts.get(avatar) ?? 0) + 1)
      expect(Math.max(...counts.values())).toBeLessThanOrEqual(ids.length * 0.05)
    }
  })

  it('tags a custom body color as a slug that older clients read as the default color', () => {
    expect(tagCherryIpAvatar('whale', '#FF8800' as `#${string}`)).toBe('cherry-ip:whale:hex-ff8800')
    expect(parseCherryIpAvatarSpec('cherry-ip:whale:hex-ff8800')).toEqual({ outfit: 'whale', color: '#ff8800' })
    expect(isCherryIpCustomColor('#ff8800')).toBe(true)
    expect(isCherryIpCustomColor('#ff88')).toBe(false)
    // A malformed hex segment is still a slug, so it degrades like any unknown color.
    expect(parseCherryIpAvatarSpec('cherry-ip:whale:hex-zz')).toEqual({ outfit: 'whale', color: 'cherry' })
  })

  it('derives a readable palette from a custom body color', () => {
    const orange = resolveCherryIpPalette('#ff8800', false)
    expect(orange.body).toBe('#ff8800')
    expect(orange.eye).toBe('#FFFFFF')
    expect(orange.prop).toBe('#ffa640')
    expect(orange.blush).toBe('#ffc480')
    // A pale body gets dark eyes so they stay visible.
    expect(resolveCherryIpPalette('#fff3c4', false).eye).toBe('#18181B')
    // A near-black body flips to light in dark mode, like ink.
    expect(resolveCherryIpPalette('#101010', true)).toMatchObject({ body: '#F3F4F6', eye: '#101010' })
  })

  it('adapts ink palette for dark mode', () => {
    const lightInk = resolveCherryIpPalette('ink', false)
    const darkInk = resolveCherryIpPalette('ink', true)
    expect(lightInk.body).toBe('#18181B')
    expect(darkInk.body).toBe('#F3F4F6')
    expect(darkInk.eye).toBe('#18181B')
  })

  it('computes deterministic static frames with structured transforms and normalized styles without DOM', () => {
    expect(CHERRY_IP_VIEWBOX).toBe('8 14 184 172')
    const palette = resolveCherryIpPalette('cherry', false)
    for (const outfit of CHERRY_IP_OUTFIT_IDS) {
      for (const state of CHERRY_IP_STATES) {
        const rig = createCherryIpRig({ outfit, state, animated: false, random: () => 0.5 })
        const frame = computeCherryIpFrame(rig, palette, true, () => 0.5)
        expect(frame.bodyPath.startsWith('M')).toBe(true)
        expect(frame.eyeLPath.startsWith('M')).toBe(true)
        expect(frame.eyeRPath.startsWith('M')).toBe(true)
        expect(frame.spiritTransform).toMatchObject({
          pivotX: 100,
          pivotY: 106
        })
        expect(typeof frame.spiritTransform.tx).toBe('number')
        expect(typeof frame.spiritTransform.ty).toBe('number')
        expect(typeof frame.spiritTransform.rotate).toBe('number')
        expect(frame.xEyesTransform).toMatchObject({
          pivotX: 111,
          pivotY: 98
        })
      }
    }

    // Verify normalized style fields on extra elements (no kebab-case DOM attributes)
    const orbitRig = createCherryIpRig({ outfit: 'orbit', state: 'idle', animated: false, random: () => 0.5 })
    const orbitFrame = computeCherryIpFrame(orbitRig, palette, true, () => 0.5)
    expect(orbitFrame.extra?.[0]).toMatchObject({
      tag: 'path',
      style: { fill: 'none', stroke: palette.body, strokeWidth: 9.5, strokeLinecap: 'round' }
    })

    // Verify narrow trait lives on ShapeSpec rather than hardcoded in engine
    expect(CHERRY_IP_SHAPES.whale.narrow).toBe(true)
    expect(CHERRY_IP_SHAPES.orbit.narrow).toBe(true)
    expect(CHERRY_IP_SHAPES.fox.narrow).toBe(true)
    expect(CHERRY_IP_SHAPES.spirit.narrow).toBe(true)
    expect(CHERRY_IP_SHAPES.sprout.narrow).toBeUndefined()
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
})
