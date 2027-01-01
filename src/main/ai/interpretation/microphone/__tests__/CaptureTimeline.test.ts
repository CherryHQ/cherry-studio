import { describe, expect, it } from 'vitest'

import { CaptureTimeline, undeliveredGap } from '../CaptureTimeline'

/** What is reported when listening ends, if the page says how many frames it captured, or gives no answer. */
function gapAtEnd(timeline: CaptureTimeline, sessionElapsedMs: number, capturedFrames?: number) {
  const { gap, undelivered } = timeline.endListening(sessionElapsedMs)
  return gap ?? (undelivered && undeliveredGap(undelivered, capturedFrames))
}

describe('CaptureTimeline', () => {
  it('maps three hours of contiguous chunks onto monotonic session frames with no gaps', () => {
    const timeline = new CaptureTimeline()
    timeline.beginListening(0)
    const chunkFrames = 1_600
    const totalChunks = 108_000 // 3 hours at 100 ms per chunk

    for (let i = 0; i < totalChunks; i++) {
      const placed = timeline.placeChunk(i * chunkFrames, chunkFrames, (i + 1) * 100)
      expect(placed.startFrame).toBe(i * chunkFrames)
      expect(placed.gap).toBeUndefined()
    }
    expect(gapAtEnd(timeline, totalChunks * 100)).toBeUndefined()
  })

  it('ignores fast initial opens under one second and reports slower ones as audio-lost', () => {
    const fast = new CaptureTimeline()
    fast.beginListening(0)
    expect(fast.placeChunk(0, 1_600, 600)).toEqual({ startFrame: 500 * 16 })

    const slow = new CaptureTimeline()
    slow.beginListening(0)
    expect(slow.placeChunk(0, 1_600, 1_500)).toEqual({
      startFrame: 1_400 * 16,
      gap: { fromMs: 0, toMs: 1_400, reason: 'audio-lost' }
    })
  })

  it('reports dropped frames inside a capture as a gap while keeping later frames aligned', () => {
    const timeline = new CaptureTimeline()
    timeline.beginListening(0)
    expect(timeline.placeChunk(0, 1_600, 100)).toEqual({ startFrame: 0 })

    const afterDrop = timeline.placeChunk(8_000, 1_600, 600)
    expect(afterDrop).toEqual({
      startFrame: 8_000,
      gap: { fromMs: 100, toMs: 500, reason: 'audio-lost' }
    })
    expect(timeline.placeChunk(9_600, 1_600, 700)).toEqual({ startFrame: 9_600 })
  })

  it('places a replaced default-device capture using the spec gap example', () => {
    const timeline = new CaptureTimeline()
    timeline.beginListening(599_900)
    expect(timeline.placeChunk(0, 1_600, 600_000)).toEqual({ startFrame: 599_900 * 16 })

    timeline.markCaptureLost(600_000)
    expect(timeline.placeChunk(0, 1_600, 600_600)).toEqual({
      startFrame: 600_500 * 16,
      gap: { fromMs: 600_000, toMs: 600_500, reason: 'audio-lost' }
    })
  })

  it('never moves session frames backwards across pause/resume and flushes failed outages on endListening', () => {
    const timeline = new CaptureTimeline()
    timeline.beginListening(0)
    expect(timeline.placeChunk(0, 1_600, 100)).toEqual({ startFrame: 0 })
    expect(gapAtEnd(timeline, 100)).toBeUndefined()

    // Even if elapsed clock reads slightly behind the last frame, frames stay monotonic.
    timeline.beginListening(50)
    expect(timeline.placeChunk(0, 1_600, 80)).toEqual({ startFrame: 1_600 })

    timeline.markCaptureLost(1_000)
    expect(gapAtEnd(timeline, 4_000)).toEqual({ fromMs: 200, toMs: 4_000, reason: 'audio-lost' })
  })

  it('reports audio that still waited in the window when listening ended', () => {
    const timeline = new CaptureTimeline()
    timeline.beginListening(0)
    for (let i = 0; i < 50; i++) timeline.placeChunk(i * 1_600, 1_600, (i + 1) * 100 + 40)
    expect(gapAtEnd(timeline, 10_040)).toEqual({ fromMs: 5_040, toMs: 10_040, reason: 'audio-lost' })

    timeline.beginListening(10_040)
    expect(timeline.placeChunk(0, 1_600, 10_200).startFrame).toBe(10_100 * 16)
  })

  it('does not take a started chunk or a slow device clock for lost audio', () => {
    const timeline = new CaptureTimeline()
    timeline.beginListening(0)
    // Three hours on a device clock that is 200 ppm slow: over two seconds behind at the end.
    const chunks = 108_000
    let elapsedMs = 0
    for (let i = 0; i < chunks; i++) {
      elapsedMs = (i + 1) * 100.02 + (i % 7) * 10
      timeline.placeChunk(i * 1_600, 1_600, elapsedMs)
    }
    expect(gapAtEnd(timeline, elapsedMs + 99)).toBeUndefined()
  })

  it('goes by the frames that the page counted, because chunks are not finished exactly 100 ms apart', () => {
    const played = () => {
      const timeline = new CaptureTimeline()
      timeline.beginListening(0)
      // Blocks of 128 frames: the first two chunks are finished after 104 and 200 ms.
      timeline.placeChunk(0, 1_600, 104)
      return timeline
    }
    expect(gapAtEnd(played(), 201, 3_200)).toEqual({ fromMs: 104, toMs: 204, reason: 'audio-lost' })
    expect(gapAtEnd(played(), 250, 1_600)).toBeUndefined()
    // The page heard of the end half a second late and counted on until then.
    expect(gapAtEnd(played(), 201, 11_200)).toEqual({ fromMs: 104, toMs: 204, reason: 'audio-lost' })
  })

  it('reports audio of a short session of which nothing arrived', () => {
    const timeline = new CaptureTimeline()
    timeline.beginListening(5_000)
    expect(gapAtEnd(timeline, 5_400, 4_800)).toEqual({ fromMs: 5_100, toMs: 5_400, reason: 'audio-lost' })
  })
})
