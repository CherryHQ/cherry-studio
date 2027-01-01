import type { CaptionSegment, CaptionSpeaker } from '@shared/ai/interpretation'
import type {
  InterpretationMinutes,
  MinutesPoint,
  MinutesSection,
  MinutesTranscript
} from '@shared/ai/interpretationMinutes'

import type { MinutesRequest } from '../minutesRequest'
import type { ModelAnswer } from '../writeMinutes'
import type { SampleLanguage, SampleMeeting } from './sampleMeetings'

interface ReadPoint {
  readonly id: string
  readonly part: number
  readonly section: MinutesSection
  readonly text: string
}

/** What a model finds in a request. Everything comes from the text that would be sent. */
export interface ReadRequest {
  readonly kind: 'part' | 'correction' | 'merge'
  readonly language: SampleLanguage
  readonly sentences: readonly { readonly n: number; readonly by?: string; readonly text: string }[]
  readonly names: readonly { readonly speaker: string; readonly name: string }[]
  readonly points: readonly ReadPoint[]
  /** Points of the minutes before. */
  readonly earlier: readonly { readonly text: string; readonly sources: readonly number[] }[]
  readonly failed: readonly { readonly fix: number; readonly problem: string; readonly answer: unknown }[]
}

const between = (text: string, tag: string) => {
  const [, inside] = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text) ?? []
  return inside ? inside.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>) : []
}

export function readRequest({ system, prompt }: MinutesRequest): ReadRequest {
  const transcript = between(prompt, 'transcript')
  const failed = between(prompt, 'failed')
  return {
    kind: failed.length ? 'correction' : prompt.startsWith('<points>') ? 'merge' : 'part',
    language: system.includes('Write in Chinese') ? 'zh' : 'en',
    sentences: transcript.filter((line) => 'n' in line) as unknown as ReadRequest['sentences'],
    names: transcript.filter((line) => 'speaker' in line) as unknown as ReadRequest['names'],
    points: between(prompt, 'points') as unknown as ReadRequest['points'],
    earlier: between(prompt, 'earlier') as unknown as ReadRequest['earlier'],
    failed: failed as unknown as ReadRequest['failed']
  }
}

export const lines = (...objects: object[]) => objects.map((object) => JSON.stringify(object)).join('\n')

/** Finds what was planted into a sample, as far as its sentences are in the request. */
export function answerLikeAModel({ planted, transcript }: SampleMeeting, request: ReadRequest): object[] {
  const { kind, language, sentences, points } = request
  if (kind === 'correction') return [{ section: 'end' }]
  if (kind === 'merge') {
    const summaries = points.filter(({ section }) => section === 'summary')
    return [
      { section: 'title', text: summaries[0].text, from: [summaries[0].id] },
      { section: 'summary', text: summaries[0].text, from: summaries.map(({ id }) => id) },
      { section: 'end' }
    ]
  }
  const given = new Map(sentences.map(({ n, text }) => [n, text]))
  const inMinutes = (number: number) => {
    const { source, translation } = transcript.segments[number - 1]
    return source.lang === language ? source.settled : translation.settled
  }
  const first = sentences[0].n
  return [
    { section: 'title', text: inMinutes(first), sources: [first] },
    { section: 'summary', text: inMinutes(first), sources: [first] },
    ...planted
      .filter(({ sources }) =>
        sources.every((number) => given.get(number) === transcript.segments[number - 1].source.settled)
      )
      .map(({ section, text, sources, owner, due }) => ({
        section,
        text: text[language],
        ...(section === 'topics' && { topic: inMinutes(sources[0]) }),
        owner,
        due: due?.[language],
        dueQuote: due?.[transcript.segments[0].source.lang as SampleLanguage],
        sources
      })),
    { section: 'end' }
  ]
}

type Answer = string | object[] | ModelAnswer

/**
 * Stands in for a model. `answer` gets what the request says and what a good model would answer. It can throw, and it
 * can return text, objects for one line each, or a whole answer.
 */
export function standInModel(
  sample: SampleMeeting,
  answer: (request: ReadRequest, good: object[], signal: AbortSignal) => Answer | Promise<Answer> = (_, good) => good
) {
  const requests: (ReadRequest & MinutesRequest)[] = []
  const generate = async (request: MinutesRequest, signal: AbortSignal): Promise<ModelAnswer> => {
    const read = readRequest(request)
    requests.push({ ...request, ...read })
    const given = await answer(read, answerLikeAModel(sample, read), signal)
    if (typeof given === 'string') return { text: given, cutOff: false }
    return Array.isArray(given) ? { text: lines(...given), cutOff: false } : given
  }
  return { generate, requests }
}

interface ShortLine {
  readonly original: string
  readonly lang?: string
  readonly translation?: string
  readonly to?: string
  readonly speaker?: CaptionSpeaker
}

/** A transcript for one rule. Each sentence takes two seconds. */
export function shortTranscript(
  sentences: readonly (string | ShortLine)[],
  gaps: MinutesTranscript['gaps'] = []
): MinutesTranscript {
  return {
    sessionId: 'short',
    gaps,
    segments: sentences.map((sentence, index): CaptionSegment => {
      const {
        original,
        lang = 'en',
        translation = '',
        to = 'zh',
        speaker
      } = typeof sentence === 'string' ? { original: sentence } : sentence
      return {
        id: `s${index + 1}`,
        revision: 1,
        final: true,
        startMs: index * 2_000,
        endMs: index * 2_000 + 1_800,
        speaker,
        source: { lang, settled: original, tentative: '' },
        translation: { lang: to, settled: translation, tentative: '' }
      }
    })
  }
}

export const pointsOf = (
  minutes: InterpretationMinutes | undefined,
  section: MinutesSection
): readonly MinutesPoint[] => minutes?.sections.find((candidate) => candidate.section === section)?.points ?? []

/** As a person reads it, with the ID of each speaker. */
export const plainText = (text: MinutesPoint['text'] | undefined) =>
  text?.map((part) => (typeof part === 'string' ? part : `<${part.speakerId}>`)).join('')
