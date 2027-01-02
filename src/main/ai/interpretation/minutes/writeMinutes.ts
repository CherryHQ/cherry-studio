import {
  type InterpretationMinutes,
  MINUTES_SECTIONS,
  type MinutesErrorReason,
  type MinutesOptions,
  type MinutesPoint,
  type MinutesProgress,
  type MinutesSection,
  type MinutesTranscript
} from '@shared/ai/interpretationMinutes'

import { type CheckContext, type CheckedPoint, checkPoint, checkTitle, readSources } from './checkPoints'
import { correctLines, type FailedLine } from './correctLines'
import { type Meeting, prepareMeeting } from './meeting'
import { joinGroups, mergeGroups, type PointGroup } from './mergeParts'
import {
  type EarlierLine,
  earlierLines,
  minutesInstructions,
  type MinutesRequest,
  type PartRange,
  partPrompt,
  readersWishes,
  sectionsOf,
  sentenceLine
} from './minutesRequest'
import { halve, planParts } from './planParts'
import { DraftPointSchema, readObjects, SourceNumberSchema, SourcesSchema } from './readAnswer'

/** Why a request gave no answer. Thrown by what asks the model. */
export class MinutesError extends Error {
  constructor(readonly reason: MinutesErrorReason) {
    super(reason)
    this.name = 'MinutesError'
  }
}

export interface ModelAnswer {
  readonly text: string
  /** The model stopped because its answer became too long. */
  readonly cutOff: boolean
}

export interface WriteMinutesRequest {
  readonly transcript: MinutesTranscript
  readonly options: MinutesOptions
  /** Rejects with a `MinutesError`. */
  readonly generate: (request: MinutesRequest, signal: AbortSignal) => Promise<ModelAnswer>
  /** In tokens, for the instructions and the text of one request. The answer needs room beside it. */
  readonly limit: number
  readonly countTokens: (text: string) => number
  readonly signal: AbortSignal
  readonly onProgress?: (progress: MinutesProgress) => void
  /** The minutes that `options.changes` are about. */
  readonly before?: InterpretationMinutes
  /** From an earlier try with the same transcript, options and model. Only what is still open is written. */
  readonly parts?: readonly MeetingPart[]
}

/** A stretch of the meeting. It is open until the model wrote its minutes. */
export type MeetingPart = PartRange & { readonly written?: PointGroup; readonly failure?: MinutesErrorReason }

export interface WrittenMinutes {
  /** Absent if no part could be written. */
  readonly minutes?: InterpretationMinutes
  /** Absent if nothing is missing. */
  readonly failure?: MinutesErrorReason
  readonly parts: readonly MeetingPart[]
}

/** The next request would fail in the same way. */
const ENDS_RUN: ReadonlySet<MinutesErrorReason> = new Set([
  'cancelled',
  'key_rejected',
  'model_unavailable',
  'no_credit',
  'offline'
])

const FALLBACK_LANGUAGE = 'en-US'
/** In tokens. A model that takes less than this beside the instructions cannot write minutes. */
const SHORTEST_PART = 500

interface PartContext {
  readonly meeting: Meeting
  readonly language: string
  readonly sections: readonly MinutesSection[]
  readonly instructions: string
  readonly earlier: readonly EarlierLine[]
  readonly signal: AbortSignal
  readonly ask: (request: MinutesRequest) => Promise<ModelAnswer>
}

const NO_POINT: readonly unknown[] = ['title', 'end']
const isKnown = (section: unknown) => NO_POINT.includes(section) || MINUTES_SECTIONS.some((known) => known === section)

/** Also true for an answer that only says that there is nothing to write. */
const isUsable = (answer: string) => readObjects(answer).objects.some(({ section }) => isKnown(section))

async function writePart(
  part: PartRange,
  { meeting, language, sections, instructions, earlier, signal, ask }: PartContext
): Promise<PointGroup> {
  const prompt = partPrompt(meeting, part, earlier)
  const askForPart = async () => {
    const { text, cutOff } = await ask({ system: instructions, prompt })
    if (cutOff) throw new MinutesError('too_long')
    return text
  }
  let answer = await askForPart()
  if (!isUsable(answer)) answer = await askForPart()
  if (!isUsable(answer)) throw new MinutesError('answer_invalid')

  const context: CheckContext = { meeting, language, range: part }
  const check = (object: object): CheckedPoint | FailedLine => {
    const draft = DraftPointSchema.safeParse(object)
    if (!draft.success) {
      const supplied = 'sources' in object && Array.isArray(object.sources) ? object.sources : []
      const numbers = supplied.flatMap((value) => {
        const parsed = SourceNumberSchema.safeParse(value)
        return parsed.success ? [parsed.data] : []
      })
      const { sources } = readSources(numbers, context)
      return {
        answer: object,
        problem: 'It does not have the required form.',
        sources: sources.map(({ number }) => number)
      }
    }
    const result = checkPoint(draft.data, context)
    return 'point' in result ? result.point : { answer: object, ...result }
  }
  const { objects, unreadable } = readObjects(answer)
  const title = objects.find(({ section }) => section === 'title')
  const titleSources = SourcesSchema.safeParse(title?.sources)
  const { points, dropped } = await correctLines(
    [
      // What nobody asked for is left out. What belongs to no section may be a point with the wrong name.
      ...objects.filter(({ section }) => !isKnown(section) || sections.some((asked) => asked === section)).map(check),
      ...unreadable.map((line) => ({ answer: line, problem: 'It is not valid JSON.', sources: [] }))
    ],
    {
      checkAgain: check,
      ask: async (correction) => {
        if (signal.aborted) return undefined
        return ask({ system: instructions, prompt: `${prompt}\n\n${correction}` }).then(
          ({ text }) => text,
          ignoreRecoverableFailure
        )
      },
      sourceField: 'sources'
    }
  )
  return {
    title:
      typeof title?.text === 'string' && titleSources.success
        ? checkTitle(title.text, titleSources.data, context)
        : undefined,
    // The part before has already written what only its last sentences say.
    points: points.filter(({ sources }) => sources.at(-1)! > part.start),
    dropped
  }
}

/** Corrections and the merge improve what is there. Without them it stays as it is. */
function ignoreRecoverableFailure(error: unknown): undefined {
  if (!(error instanceof MinutesError) || ENDS_RUN.has(error.reason)) throw error
}

/** Joins points that say exactly the same, which happens where parts overlap. */
function withoutRepetition(points: readonly CheckedPoint[]): CheckedPoint[] {
  const unique = new Map<string, CheckedPoint>()
  for (const point of points) {
    const key = JSON.stringify([point.section, point.text, point.owner, point.due])
    const same = unique.get(key)
    const sources = same && [...new Set([...same.sources, ...point.sources])].sort((a, b) => a - b)
    unique.set(key, sources ? { ...same, sources } : point)
  }
  return [...unique.values()]
}

function missingStretches({ sentences }: Meeting, parts: readonly MeetingPart[]): InterpretationMinutes['missing'] {
  const missing: { fromMs: number; toMs: number; reason: MinutesErrorReason }[] = []
  let previous: MeetingPart | undefined
  for (const part of parts) {
    const before = previous
    previous = part
    if (part.written || !part.failure) continue
    const toMs = sentences[part.end - 1].endMs
    const last = missing.at(-1)
    if (last && before?.failure === part.failure) last.toMs = toMs
    else missing.push({ fromMs: sentences[part.start].startMs, toMs, reason: part.failure })
  }
  return missing
}

function toMinutes(
  { title, points, dropped }: PointGroup,
  {
    transcript,
    meeting,
    options,
    language,
    parts
  }: {
    transcript: MinutesTranscript
    meeting: Meeting
    options: MinutesOptions
    language: string
    parts: readonly MeetingPart[]
  }
): InterpretationMinutes {
  const sourcesOf = (numbers: readonly number[]) => numbers.map((number) => meeting.sentences[number - 1].source)
  const unique = withoutRepetition(points)
  return {
    sessionId: transcript.sessionId,
    template: options.template,
    language,
    ...(title && { title }),
    sections: sectionsOf(options).map((section) => ({
      section,
      points: unique
        .filter((point) => point.section === section)
        .map(
          ({ section: _, sources, ...point }, index): MinutesPoint => ({
            id: `${section}-${index + 1}`,
            ...point,
            sources: sourcesOf(sources)
          })
        )
    })),
    dropped: dropped.map((sources) => ({ sources: sourcesOf(sources) })),
    missing: missingStretches(meeting, parts)
  }
}

/**
 * Writes the minutes of a meeting, in parts if it is long. Every statement in them names the sentences it comes
 * from, and what those sentences do not say is not in it. A part that fails is missing, and the others are kept.
 */
export async function writeMinutes(request: WriteMinutesRequest): Promise<WrittenMinutes> {
  const { transcript, options, generate, limit, countTokens, signal, onProgress } = request
  const meeting = prepareMeeting(transcript)
  const { sentences } = meeting
  const language = options.language ?? meeting.mainLanguage ?? FALLBACK_LANGUAGE
  const sections = sectionsOf(options)
  const instructions = minutesInstructions(options, language)
  const room = Math.max(SHORTEST_PART, limit - countTokens(instructions))
  const earlier = request.before ? earlierLines(request.before, meeting) : []
  const sizes = sentences.map((sentence) => countTokens(sentenceLine(sentence)))
  // A part also holds what was written about its sentences before.
  for (const { sentence, line } of earlier) sizes[sentence - 1] += countTokens(line)
  const ask: PartContext['ask'] = async (asked) => {
    if (signal.aborted) throw new MinutesError('cancelled')
    try {
      return await generate(asked, signal)
    } catch (error) {
      if (signal.aborted) throw new MinutesError('cancelled')
      throw error
    }
  }

  const parts: MeetingPart[] = [...(request.parts ?? planParts(sentences, sizes, room))]
  let stopped: MinutesErrorReason | undefined = signal.aborted ? 'cancelled' : undefined
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    if (part.written) continue
    if (stopped) {
      parts[index] = { ...part, failure: stopped }
      continue
    }
    onProgress?.({ step: 'writing', part: index + 1, parts: parts.length })
    try {
      const { context, start, end } = part
      const written = await writePart(part, { meeting, language, sections, instructions, earlier, signal, ask })
      parts[index] = { context, start, end, written }
      if (signal.aborted) stopped = 'cancelled'
    } catch (error) {
      if (!(error instanceof MinutesError)) throw error
      if (error.reason === 'too_long') {
        const smaller =
          part.context < part.start ? [{ ...part, context: part.start }] : halve(sentences, sizes, part, room)
        if (smaller) {
          parts.splice(index, 1, ...smaller)
          index--
          continue
        }
      }
      parts[index] = { ...part, failure: error.reason }
      if (ENDS_RUN.has(error.reason)) stopped = error.reason
    }
  }

  const groups = parts.flatMap(({ written }) => written ?? [])
  const failureReason = () => (signal.aborted ? 'cancelled' : (stopped ?? parts.find((part) => part.failure)?.failure))
  if (!groups.length) return { failure: failureReason(), parts }
  let merged = joinGroups(groups)
  if (groups.length > 1 && !stopped && !signal.aborted) {
    onProgress?.({ step: 'merging', part: parts.length, parts: parts.length })
    try {
      merged = await mergeGroups(groups, {
        meeting,
        language,
        range: { context: 0, end: sentences.length },
        sections,
        wishes: readersWishes(options),
        limit: room,
        sizeOf: countTokens,
        // An incomplete merge answer can replace complete summaries.
        ask: (asked) => ask(asked).then(({ text, cutOff }) => (cutOff ? undefined : text), ignoreRecoverableFailure)
      })
    } catch (error) {
      if (!(error instanceof MinutesError)) throw error
      stopped = error.reason
    }
  }
  const failure = failureReason()
  return { minutes: toMinutes(merged, { transcript, meeting, options, language, parts }), failure, parts }
}
