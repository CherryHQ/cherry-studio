import { describe, expect, it } from 'vitest'

import type { CaptionSegment } from '@shared/ai/interpretation'

import { advanceStage, type CaptionStage, openStage, type StageLayout } from '../captionStage'

/** Ten characters fill a line. Two groups of one line each fit, or one group with two lines per side. */
const LAYOUT: StageLayout = {
  lineHeight: { source: 10, translation: 20 },
  gap: 5,
  maxLines: 2,
  height: 65,
  countLines: (_side, { settled, tentative }) => Math.ceil((settled + tentative).length / 10)
}
/** Room for one group only, even without its original. */
const NARROW: StageLayout = { ...LAYOUT, maxLines: 1, height: 30 }
const EMPTY = openStage([], LAYOUT, 0)

let revision = 0
const say = (id: string, source: string, translation = '', final = false): CaptionSegment => ({
  id,
  revision: ++revision,
  final,
  startMs: 0,
  source: { lang: 'en', settled: source, tentative: '' },
  translation: { lang: 'zh', settled: translation, tentative: '' }
})
const done = (id: string, source = id, translation = id) => say(id, source, translation, true)

const at = (stage: CaptionStage, now: number, ...segments: CaptionSegment[]) =>
  advanceStage(stage, segments, LAYOUT, now)
const atNarrow = (stage: CaptionStage, now: number, ...segments: CaptionSegment[]) =>
  advanceStage(stage, segments, NARROW, now)
const ids = ({ groups }: CaptionStage) => groups.map(({ segment }) => segment.id)
const group = (stage: CaptionStage, id: string) => stage.groups.find(({ segment }) => segment.id === id)!

describe('caption stage', () => {
  it('stacks groups from the bottom, each with its original and translation', () => {
    const a = done('a')
    const stage = at(at(EMPTY, 0, a), 10, a, say('b', 'b'))

    expect(stage.groups).toMatchObject([
      { segment: { id: 'a' }, y: 0 },
      { segment: { id: 'b' }, y: 35, lines: { source: 1, translation: 1 } }
    ])
  })

  it('waits for the previous translation and then shows everything said meanwhile', () => {
    let stage = at(EMPTY, 0, say('a', 'a'))
    stage = at(stage, 100, say('a', 'a'), say('b', 'one'))
    expect(ids(stage)).toEqual(['a'])

    stage = at(stage, 2_000, say('a', 'a', 'a', true), say('b', 'one two'))
    expect(ids(stage)).toEqual(['a', 'b'])
    expect(group(stage, 'b').segment.source.settled).toBe('one two')
  })

  it('gives up waiting for a translation after three seconds', () => {
    const [a, b] = [say('a', 'a'), say('b', 'b')]
    let stage = at(at(EMPTY, 0, a), 100, a, b)
    expect(stage.wakeAt).toBe(3_100)

    stage = at(stage, 3_099, a, b)
    expect(ids(stage)).toEqual(['a'])
    stage = at(stage, 3_100, a, b)
    expect(ids(stage)).toEqual(['a', 'b'])
  })

  it('leaves a complete group for one more second before a new speaker pushes it out', () => {
    const long = done('long', 'x'.repeat(15), 'y'.repeat(15))
    const next = say('next', 'next')
    let stage = atNarrow(EMPTY, 0, long)
    expect(stage.groups).toMatchObject([{ y: 0, lines: { source: 1, translation: 1 } }])

    stage = atNarrow(stage, 400, long, next)
    expect(ids(stage)).toEqual(['long'])
    expect(stage.wakeAt).toBe(1_000)

    stage = atNarrow(stage, 1_000, long, next)
    expect(ids(stage)).toEqual(['next'])
    // It leaves whole, not line by line, and is gone after its fade.
    expect(stage.leaving.map(({ segment }) => segment.id)).toEqual(['long'])
    expect(atNarrow(stage, stage.wakeAt!, long, next).leaving).toEqual([])
  })

  it.each([
    ['a short one for a second', 'y'.repeat(15), 400, 1_000],
    ['a longer one as long as it takes to read', 'y'.repeat(40), 2_000, 2_400],
    ['Chinese characters twice as long as letters', '字'.repeat(20), 2_000, 2_400],
    ['a very long one for three seconds at most', 'y'.repeat(200), 2_500, 3_000],
    ['any of them until the next group has waited for 0.7 seconds', 'y'.repeat(40), 1_000, 1_700],
    ['but none for less than half the time it takes to read', 'y'.repeat(40), 100, 1_200],
    ['nor a very long one for more than three seconds', 'y'.repeat(200), 100, 3_000]
  ])('leaves translations on the screen: %s', (_name, translation, nextAt, leavesAt) => {
    const long = done('long', 'x'.repeat(15), translation)
    const next = say('next', 'next')
    const stage = atNarrow(atNarrow(EMPTY, 0, long), nextAt, long, next)
    expect(ids(stage)).toEqual(['long'])
    expect(stage.wakeAt).toBe(leavesAt)
    expect(ids(atNarrow(stage, leavesAt, long, next))).toEqual(['next'])
  })

  it('goes by the length of the original when only that is shown', () => {
    const layout = { ...LAYOUT, lineHeight: { source: 20, translation: 0 }, height: 45 }
    const long = done('long', 'x'.repeat(40), 'y')
    const next = say('next', 'next')
    let stage = advanceStage(openStage([], layout, 0), [long], layout, 0)
    stage = advanceStage(stage, [long, next], layout, 2_000)
    expect(stage.wakeAt).toBe(2_400)
  })

  it('does not let the empty line of a translation push out what people still read', () => {
    const a = done('a', 'a', 'y'.repeat(20))
    const b = say('b', 'b')
    let stage = at(at(EMPTY, 0, a), 100, a, b)
    expect(stage.groups).toMatchObject([
      { segment: { id: 'a' }, y: 0 },
      { segment: { id: 'b' }, y: 55, lines: { source: 1, translation: 0 } }
    ])
    // Nor does it get that line while only the original grows.
    stage = at(stage, 200, a, say('b', 'b b'))
    expect(group(stage, 'b')).toMatchObject({ segment: { source: { settled: 'b b' } }, lines: { translation: 0 } })

    const translated = say('b', 'b b', 'z')
    stage = at(stage, 300, a, translated)
    expect(ids(stage)).toEqual(['a', 'b'])
    expect(stage.wakeAt).toBe(600)
    stage = at(stage, 600, a, translated)
    expect(stage.groups).toMatchObject([{ segment: { id: 'b' }, y: 35, lines: { source: 1, translation: 1 } }])
  })

  it('does not let that empty line push anyone out early either, however long the group has waited', () => {
    const layout = { ...LAYOUT, height: 100 }
    const a = done('a', 'a', 'y'.repeat(40))
    let stage = advanceStage(openStage([], layout, 0), [a], layout, 0)
    stage = advanceStage(stage, [a, say('b', 'b')], layout, 100)
    stage = advanceStage(stage, [a, say('b', 'b'), say('c', 'c')], layout, 200)
    expect(ids(stage)).toEqual(['a', 'b'])

    stage = advanceStage(stage, [a, done('b'), say('c', 'c')], layout, 1_500)
    expect(ids(stage)).toEqual(['a', 'b', 'c'])
    expect(group(stage, 'c').lines).toEqual({ source: 1, translation: 0 })
  })

  it('takes the originals off older groups so that the next one fits, and keeps their translations', () => {
    const [a, b] = [done('a'), done('b')]
    const c = say('c', 'c')
    let stage = at(at(at(EMPTY, 0, a), 100, a, b), 200, a, b, c)
    expect(stage.groups).toMatchObject([{ lines: { source: 1 } }, { lines: { source: 1 } }])
    // Half a second after the translation of the later one.
    expect(stage.wakeAt).toBe(600)

    stage = at(stage, 600, a, b, c)
    expect(stage.leaving).toEqual([])
    expect(stage.groups).toMatchObject([
      { segment: { id: 'a' }, y: 5, lines: { source: 0, translation: 1 } },
      { segment: { id: 'b' }, y: 30, lines: { source: 0, translation: 1 } },
      { segment: { id: 'c' }, y: 55, lines: { source: 1, translation: 0 } }
    ])
  })

  it('keeps the original of an older group that never got a translation', () => {
    const layout = { ...LAYOUT, height: 70 }
    const [untranslated, b, c] = [done('a', 'a', ''), done('b'), say('c', 'c')]
    let stage = advanceStage(openStage([], layout, 0), [untranslated], layout, 0)
    stage = advanceStage(stage, [untranslated, b], layout, 100)
    stage = advanceStage(stage, [untranslated, b, c], layout, 600)
    expect(stage.groups).toMatchObject([
      { segment: { id: 'a' }, lines: { source: 1 } },
      { segment: { id: 'b' }, lines: { source: 0, translation: 1 } },
      { segment: { id: 'c' }, lines: { source: 1 } }
    ])
  })

  it('takes no more originals off than it has to', () => {
    const layout = { ...LAYOUT, height: 70 }
    const [a, b, c] = [done('a'), done('b'), say('c', 'c')]
    let stage = advanceStage(openStage([], layout, 0), [a], layout, 0)
    stage = advanceStage(stage, [a, b], layout, 100)
    stage = advanceStage(stage, [a, b, c], layout, 550)
    expect(ids(stage)).toEqual(['a', 'b', 'c'])
    expect(stage.groups.map(({ lines }) => lines.source)).toEqual([0, 1, 1])
  })

  it('lets an older group leave whole once there was time to read it', () => {
    const [a, b, c] = [done('a'), done('b'), say('c', 'c')]
    const stage = at(at(at(EMPTY, 0, a), 100, a, b), 1_000, a, b, c)
    expect(stage.groups).toMatchObject([
      { segment: { id: 'b' }, lines: { source: 1 } },
      { segment: { id: 'c' }, lines: { source: 1 } }
    ])
  })

  it('keeps groups in order while they leave, whether in the same moment or one shortly after the other', () => {
    const [a, b, spoken, c, d] = [done('a'), done('b'), say('c', 'c'), done('c'), say('d', 'd')]
    const stage = at(at(at(EMPTY, 0, a), 100, a, b), 600, a, b, spoken)
    expect(ids(stage)).toEqual(['a', 'b', 'c'])

    // The translation of c pushes a out, and d pushes b out.
    const together = at(at(stage, 700, a, b, spoken, d), 1_500, a, b, c, d)
    const shortlyAfter = at(at(stage, 1_500, a, b, c), 1_600, a, b, c, d)
    for (const { leaving, groups } of [together, shortlyAfter]) {
      expect(leaving).toMatchObject([
        { segment: { id: 'a' }, y: -50 },
        { segment: { id: 'b' }, y: -25 }
      ])
      expect(groups).toMatchObject([
        { segment: { id: 'c' }, y: 0 },
        { segment: { id: 'd' }, y: 35 }
      ])
    }
  })

  it('reserves the line of a translation once nobody has to read the previous group any more', () => {
    const a = done('a', 'a', 'y'.repeat(20))
    const stage = at(at(EMPTY, 0, a), 1_200, a, say('b', 'b'))
    expect(stage.groups).toMatchObject([{ segment: { id: 'b' }, lines: { source: 1, translation: 1 } }])
  })

  it('holds back a new line until people had half the time to read the group it pushes out', () => {
    const a = done('a')
    let stage = at(at(EMPTY, 0, a), 100, a, say('b', 'short'))
    const grown = say('b', 'short, but now longer')

    stage = at(stage, 200, a, grown)
    expect(ids(stage)).toEqual(['a', 'b'])
    expect(group(stage, 'b').segment.source.settled).toBe('short')

    expect(stage.wakeAt).toBe(500)
    stage = at(stage, 500, a, grown)
    expect(ids(stage)).toEqual(['b'])
    expect(group(stage, 'b')).toMatchObject({ segment: { revision: grown.revision }, lines: { source: 2 } })
  })

  it('shows the last lines of a long utterance and never gives a line back', () => {
    let stage = at(EMPTY, 0, say('a', 'x'.repeat(45)))
    expect(group(stage, 'a')).toMatchObject({ lines: { source: 2, translation: 1 }, textLines: { source: 5 } })

    stage = at(stage, 100, say('a', 'x'))
    expect(group(stage, 'a')).toMatchObject({ lines: { source: 2 }, textLines: { source: 1 } })
  })

  it('keeps the height of an unfinished group once people read on below it', () => {
    let stage = at(EMPTY, 0, say('a', 'a'))
    stage = at(stage, 100, say('a', 'a'), say('b', 'b'))
    const b = say('b', 'b')
    stage = at(stage, 3_100, say('a', 'a'), b)
    stage = at(stage, 3_200, say('a', 'a', 'y'.repeat(25), true), b)

    expect(ids(stage)).toEqual(['a', 'b'])
    expect(group(stage, 'a')).toMatchObject({ lines: { translation: 1 }, textLines: { translation: 3 }, y: 0 })
  })

  it('does not redraw a finished text when a correction arrives', () => {
    const stage = at(at(EMPTY, 0, done('a', 'sheep')), 100, done('a', 'ship'))
    expect(group(stage, 'a').segment.source.settled).toBe('sheep')
  })

  it('opens in the middle of a session with the latest groups that fit, and only continues from there', () => {
    const segments = [done('a'), done('b'), done('c', 'x'.repeat(15)), say('d', 'd')]
    const stage = openStage(segments, LAYOUT, 0)
    expect(ids(stage)).toEqual(['d'])
    expect(stage.leaving).toEqual([])
    expect(ids(at(stage, 100, ...segments))).toEqual(['d'])
  })

  it('shows a segment that only gets its text after a later one has started', () => {
    const [empty, b] = [say('a', ''), done('b')]
    const stage = at(at(EMPTY, 0, empty, b), 100, say('a', 'late'), b)
    expect(ids(stage)).toEqual(['b', 'a'])
  })

  it('leaves out a hidden side and does not wait for its text', () => {
    const layout = { ...LAYOUT, lineHeight: { source: 0, translation: 20 }, height: 45 }
    let stage = advanceStage(openStage([], layout, 0), [say('a', 'spoken')], layout, 0)
    expect(ids(stage)).toEqual([])
    stage = advanceStage(stage, [say('a', 'spoken', 'translated')], layout, 100)
    expect(stage.groups).toMatchObject([{ y: 25, lines: { source: 0, translation: 1 } }])
  })

  it('never overlaps or cuts a group while people talk, nor shrinks one except by its whole original', () => {
    const words = (count: number) => 'word '.repeat(count).trim()
    const segments: CaptionSegment[] = []
    let stage = EMPTY
    let lines = new Map<string, { source: number; translation: number }>()
    for (let step = 0; step < 400; step++) {
      const speaking = Math.floor(step / 9)
      const progress = step % 9
      if (progress === 0) segments.push(say(`s${speaking}`, 'word'))
      else segments[speaking] = say(`s${speaking}`, words(progress), words(Math.max(0, progress - 2)))
      if (speaking && progress === 3) segments[speaking - 1] = done(`s${speaking - 1}`, words(8), words(6))

      stage = at(stage, step * 250, ...segments)
      let bottom = 0
      const now = new Map<string, { source: number; translation: number }>()
      for (const { segment, completeAt, y, lines: shown } of stage.groups) {
        const height = shown.source * 10 + shown.translation * 20
        expect(y).toBeGreaterThanOrEqual(bottom)
        bottom = y + height
        now.set(segment.id, shown)
        const before = lines.get(segment.id) ?? { source: 0, translation: 0 }
        expect(shown.translation).toBeGreaterThanOrEqual(before.translation)
        if (shown.source) expect(shown.source).toBeGreaterThanOrEqual(before.source)
        else expect([completeAt === undefined, segment.id === ids(stage).at(-1)]).toEqual([false, false])
      }
      expect(bottom).toBe(LAYOUT.height)
      lines = now
    }
  })
})
