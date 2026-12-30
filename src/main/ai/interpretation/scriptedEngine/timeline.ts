import type { CaptionSegment, CaptionText, InterpretationDirection } from '@shared/ai/interpretation'

import type { InterpretationEngineEvent } from '../engineTypes'
import type { ScriptChunk, ScriptLine, ScriptStep } from './scripts'

const SOURCE_CHUNK_MS = 280
const TRANSLATION_CHUNK_MS = 320
/** Translation waits for enough of the sentence, so it is still running when the next person starts. */
const TRANSLATION_DELAY_MS = 1_400
const SETTLE_MS = 400
const LINE_PAUSE_MS = 600
const SOURCE_TENTATIVE_CHUNKS = 2
const TRANSLATION_TENTATIVE_CHUNKS = 1

export interface TimedEvent {
  /** Session time. */
  readonly atMs: number
  readonly event: InterpretationEngineEvent
}

const join = (chunks: readonly ScriptChunk[], form: 'heard' | 'settled') =>
  chunks.map((chunk) => (typeof chunk === 'string' ? chunk : chunk[form])).join('')

function captionAt(
  { lang, chunks }: ScriptLine['source'],
  elapsedMs: number,
  chunkMs: number,
  tentativeChunks: number
): CaptionText {
  const spoken = Math.max(0, Math.min(chunks.length, Math.floor(elapsedMs / chunkMs)))
  const complete = elapsedMs >= chunks.length * chunkMs + SETTLE_MS
  const settled = complete ? spoken : Math.max(0, spoken - tentativeChunks)
  return {
    lang,
    settled: join(chunks.slice(0, settled), 'settled'),
    tentative: join(chunks.slice(settled, spoken), 'heard')
  }
}

function lineEvents(line: ScriptLine, id: string, startMs: number): { events: TimedEvent[]; spokenMs: number } {
  const spokenMs = line.source.chunks.length * SOURCE_CHUNK_MS
  const translatedMs = TRANSLATION_DELAY_MS + line.translation.chunks.length * TRANSLATION_CHUNK_MS
  const finalMs = Math.max(spokenMs, translatedMs) + SETTLE_MS
  const times = new Set([
    ...line.source.chunks.map((_, index) => (index + 1) * SOURCE_CHUNK_MS),
    spokenMs + SETTLE_MS,
    ...line.translation.chunks.map((_, index) => TRANSLATION_DELAY_MS + (index + 1) * TRANSLATION_CHUNK_MS),
    finalMs
  ])
  const segments = [...times]
    .sort((a, b) => a - b)
    .map((atMs, index): TimedEvent => {
      const segment: CaptionSegment = {
        id,
        revision: index + 1,
        final: atMs === finalMs,
        startMs,
        ...(atMs >= spokenMs && { endMs: startMs + spokenMs }),
        speaker: line.speaker,
        source: captionAt(line.source, atMs, SOURCE_CHUNK_MS, SOURCE_TENTATIVE_CHUNKS),
        translation: captionAt(
          line.translation,
          atMs - TRANSLATION_DELAY_MS,
          TRANSLATION_CHUNK_MS,
          TRANSLATION_TENTATIVE_CHUNKS
        )
      }
      return { atMs: startMs + atMs, event: { type: 'segment', segment } }
    })
  return {
    events: [{ atMs: startMs, event: { type: 'listening', listening: 'speech' } }, ...segments],
    spokenMs
  }
}

/** Lays a script out on session time. Lines in a direction that was not requested are left out. */
export function buildTimeline(
  script: readonly ScriptStep[],
  directions: readonly InterpretationDirection[],
  { idPrefix, startMs }: { idPrefix: string; startMs: number }
): { events: TimedEvent[]; endMs: number } {
  const events: TimedEvent[] = []
  let cursor = startMs
  let settledAt = startMs
  for (const [index, step] of script.entries()) {
    switch (step.type) {
      case 'line': {
        const { source, translation } = step
        if (!directions.some((item) => item.source === source.lang && item.target === translation.lang)) break
        const line = lineEvents(step, `${idPrefix}-${index}`, cursor)
        events.push(...line.events)
        settledAt = Math.max(settledAt, line.events[line.events.length - 1].atMs)
        cursor += line.spokenMs + LINE_PAUSE_MS
        break
      }
      case 'quiet':
        events.push({ atMs: cursor, event: { type: 'listening', listening: step.listening } })
        cursor += step.ms
        break
      case 'disconnect': {
        // Nothing can arrive while disconnected, so earlier translations finish first.
        const fromMs = Math.max(cursor, settledAt)
        const toMs = fromMs + step.ms
        events.push(
          { atMs: fromMs, event: { type: 'connection', connected: false } },
          { atMs: toMs, event: { type: 'gap', gap: { fromMs, toMs, reason: 'connection-lost' } } },
          { atMs: toMs, event: { type: 'connection', connected: true } }
        )
        cursor = toMs
        break
      }
      case 'fail':
        events.push({ atMs: cursor, event: { type: 'failed', reason: step.reason } })
    }
  }
  return { events: events.sort((a, b) => a.atMs - b.atMs), endMs: Math.max(cursor, settledAt) }
}
