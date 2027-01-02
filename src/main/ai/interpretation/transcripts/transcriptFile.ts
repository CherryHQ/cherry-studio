import * as z from 'zod'

import type {
  CaptionSegment,
  InterpretationEngineIdentity,
  InterpretationGap,
  InterpretationSnapshot,
  InterpretationTranscript,
  InterpretationTranscriptHead
} from '@shared/ai/interpretation'

/** Raise it when older versions of Cherry Studio could misread a file. They then call it unreadable. */
const FORMAT = 1

// Loose objects, so that fields added later survive without a new format.
const captionText = z.looseObject({ lang: z.string(), settled: z.string(), tentative: z.string() })
const segment = z.looseObject({
  id: z.string(),
  revision: z.number(),
  final: z.boolean(),
  startMs: z.number(),
  endMs: z.number().optional(),
  speaker: z
    .looseObject({
      id: z.string(),
      /** Missing in files from before speakers had one. */
      number: z.number().optional(),
      name: z.string().optional(),
      match: z.enum(['none', 'unsure', 'matched', 'manual'])
    })
    .optional(),
  source: captionText,
  translation: captionText
})
const gap: z.ZodType<InterpretationGap> = z.looseObject({
  fromMs: z.number(),
  toMs: z.number(),
  // Any reason, also one that only later versions know: `gapText` tells it without the reason.
  reason: z.string().transform((reason) => reason as InterpretationGap['reason']),
  missing: z.enum(['microphone', 'system']).optional()
})
const engine: z.ZodType<InterpretationEngineIdentity> = z
  .looseObject({ id: z.string(), name: z.string(), demo: z.enum(['conversation', 'failure']).optional() })
  .and(
    z.discriminatedUnion('kind', [
      z.looseObject({ kind: z.literal('local') }),
      z.looseObject({ kind: z.literal('cloud'), service: z.string() })
    ])
  )
const head = z.object({
  format: z.literal(FORMAT),
  sessionId: z.string(),
  startedAt: z.number(),
  durationMs: z.number(),
  engine,
  directions: z.array(z.object({ source: z.string(), target: z.string() })).min(1),
  segmentCount: z.number(),
  gapCount: z.number()
})
const line = z.union([z.strictObject({ segment }), z.strictObject({ gap })])

const hasText = ({ source, translation }: CaptionSegment) =>
  [source, translation].some(({ settled, tentative }) => (settled + tentative).trim())

/**
 * One JSON value per line: the head, then every sentence and every gap. Undefined while there is nothing to keep,
 * which is until the first sentence is finished or the session has ended in the middle of it. `last` says that
 * nothing more will follow although the session has not ended.
 */
export function writeTranscript(
  { state, clock, segments, gaps }: InterpretationSnapshot,
  last = false
): string | undefined {
  if (state.phase === 'idle') return undefined
  const ended = last || state.phase === 'stopped' || state.phase === 'failed'
  const spoken = segments.filter(hasText)
  if (!spoken.some(({ final }) => final || ended)) return undefined
  return linesOf({
    sessionId: state.sessionId,
    startedAt: state.startedAt,
    durationMs: clock.elapsedMs,
    engine: state.engine,
    directions: state.directions,
    segments: spoken,
    gaps
  })
}

/** The same transcript with one more gap. Throws like `readTranscript`. */
export function addGap(content: string, sessionId: string, gap: InterpretationGap): string {
  const transcript = readTranscript(content, sessionId)
  return linesOf({ ...transcript, gaps: [...transcript.gaps, gap] })
}

function linesOf({
  segments,
  gaps,
  directions,
  ...rest
}: Omit<InterpretationTranscript, 'segmentCount' | 'gapCount'>): string {
  const first: z.input<typeof head> = {
    format: FORMAT,
    ...rest,
    directions: [...directions],
    segmentCount: segments.length,
    gapCount: gaps.length
  }
  const lines = [first, ...segments.map((segment) => ({ segment })), ...gaps.map((gap) => ({ gap }))]
  return lines.map((value) => `${JSON.stringify(value)}\n`).join('')
}

/** Counts speakers without a number in the order of their captions, as windows did when these files were written. */
function numberSpeakers(segments: readonly z.infer<typeof segment>[]): CaptionSegment[] {
  const ids = [...new Set(segments.map(({ speaker }) => speaker?.id).filter((id) => id !== undefined))]
  return segments.map(({ speaker, ...rest }) => ({
    ...rest,
    ...(speaker && { speaker: { ...speaker, number: speaker.number ?? ids.indexOf(speaker.id) + 1 } })
  }))
}

/** Throws when the line is damaged, has a newer format or is of another session, which must not be deleted for it. */
export function readTranscriptHead(firstLine: string, sessionId: string): InterpretationTranscriptHead {
  const { format: _format, ...rest } = head.parse(JSON.parse(firstLine))
  if (rest.sessionId !== sessionId) throw new Error('Interpretation transcript is of another session')
  return rest
}

/** Throws when anything is damaged or missing, has a newer format or is of another session. */
export function readTranscript(content: string, sessionId: string): InterpretationTranscript {
  const [first, ...rest] = content.trimEnd().split('\n')
  const transcript = readTranscriptHead(first, sessionId)
  const values = rest.map((text) => line.parse(JSON.parse(text)))
  const segments = values.flatMap((value) => ('segment' in value ? [value.segment] : []))
  const gaps = values.flatMap((value) => ('gap' in value ? [value.gap] : []))
  if (segments.length !== transcript.segmentCount || gaps.length !== transcript.gapCount) {
    throw new Error('Interpretation transcript is incomplete')
  }
  return { ...transcript, segments: numberSpeakers(segments), gaps }
}
