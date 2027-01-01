import { escapeRegExp } from 'es-toolkit'

import type { MinutesSection, MinutesText } from '@shared/ai/interpretationMinutes'

import type { Meeting, MeetingSpeaker, Sentence } from './meeting'
import type { PartRange } from './minutesRequest'
import type { DraftPoint } from './readAnswer'
import { keepsDate, unsaidValues } from './spokenValues'

/** A point of which everything that can be checked was said in its sources. */
export interface CheckedPoint {
  readonly section: MinutesSection
  readonly text: MinutesText
  readonly topic?: MinutesText
  readonly owner?: MinutesText
  readonly due?: string
  /** Numbers of sentences, in their order and without repetition. */
  readonly sources: readonly number[]
  readonly unverified?: true
}

/** `problem` is written for the model. `sources` are those that exist. */
export type PointCheck =
  | { readonly point: CheckedPoint }
  | { readonly problem: string; readonly sources: readonly number[] }

export interface CheckContext {
  readonly meeting: Meeting
  /** BCP 47 tag of the minutes. */
  readonly language: string
  /** The sentences that the model was given. */
  readonly range: Pick<PartRange, 'context' | 'end'>
}

const SPEAKER_LABEL = /@S\d+/g
/** `[12, 13]` after a statement, which some models add although they were told not to. */
const CITATION = /\s*[[【]\s*\d+(?:\s*[,，、–-]\s*\d+)*\s*[\]】]/g
const LINK =
  /(?:https?:\/\/|www\.)[^\s<>()，。；、）】]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?<![\w.-])(?:[a-z\d-]+\.)+(?:com|org|net|io|ai|cn|dev|app|co|eu|de|jp)(?![\w-])(?:\/[^\s<>()，。；、）】]*)?/gi
/** They occur in nearly every sentence and name nobody. */
const PRONOUN =
  /^(?:i|me|we|us|you|he|him|she|her|they|them|it|someone|somebody|我|我们|咱们|你|你们|您|他|她|他们|她们|有人|私|僕|俺|彼|彼女)$/i

const comparable = (text: string) => text.normalize('NFKC').toLowerCase()
const withoutMarks = (text: string) => comparable(text).replace(/[\p{P}\p{Z}\s]+/gu, '')

/** Names in an alphabet end where the word ends. Chinese and Japanese put no space between words. */
function namePattern(names: readonly string[]): RegExp {
  const words = names
    .toSorted((a, b) => b.length - a.length)
    .map((name) => {
      const text = escapeRegExp(name)
      return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(name)
        ? text
        : `(?<![\\p{L}\\p{N}])${text}(?![\\p{L}\\p{N}])`
    })
  return new RegExp(words.join('|'), 'gu')
}

const isNamed = (name: string, sources: readonly Sentence[]) => {
  const pattern = namePattern([comparable(name)])
  return sources.some(({ said }) => said.some((text) => comparable(text).search(pattern) !== -1))
}

const takesPart = ({ id, name }: MeetingSpeaker, sources: readonly Sentence[]) =>
  sources.some(({ speaker }) => speaker?.id === id) || (name !== undefined && isNamed(name, sources))

/** Turns `@S1`, and the name of a speaker, into a reference. Labels that stand for nobody are returned as they are. */
function withSpeakers(text: string, { speakers }: Meeting): { text: MinutesText; unknown: string[] } {
  const names = speakers.flatMap(({ name }) => name ?? [])
  const pattern = new RegExp(
    [SPEAKER_LABEL.source, ...(names.length ? [namePattern(names).source] : [])].join('|'),
    'gu'
  )
  const parts: (string | { speakerId: string })[] = []
  const unknown: string[] = []
  let read = 0
  for (const { 0: found, index } of text.matchAll(pattern)) {
    const meant = speakers.filter(({ label, name }) => label === found || name === found)
    if (!meant.length) unknown.push(found)
    // Two speakers can have the same name. Then it stays a name.
    if (meant.length !== 1) continue
    if (index > read) parts.push(text.slice(read, index))
    parts.push({ speakerId: meant[0].id })
    read = index + found.length
  }
  if (read < text.length) parts.push(text.slice(read))
  return { text: parts, unknown }
}

const speakersIn = (text: MinutesText, { speakers }: Meeting) =>
  text.flatMap((part) => (typeof part === 'string' ? [] : speakers.filter(({ id }) => id === part.speakerId)))

/** Without the speakers, whose labels are no statement. */
export const wordsOf = (text: MinutesText) => text.map((part) => (typeof part === 'string' ? part : ' ')).join('')

/** As the model wrote it, with labels for speakers. */
export const withLabels = (text: MinutesText, { speakers }: Meeting) =>
  text
    .map((part) => (typeof part === 'string' ? part : speakers.find(({ id }) => id === part.speakerId)?.label))
    .join('')

interface TextCheck {
  readonly text: MinutesText
  readonly problems: readonly string[]
  /** What could not be found in sentences of a language that cannot be read. */
  readonly unverified: boolean
}

function checkText(draft: string, sources: readonly Sentence[], { meeting, language }: CheckContext): TextCheck {
  const numbers = new Set(sources.map(({ number }) => number))
  const plain = draft
    .replace(CITATION, (found) => (found.match(/\d+/g)!.every((number) => numbers.has(Number(number))) ? '' : found))
    .trim()
  const { text, unknown } = withSpeakers(plain, meeting)
  const said = sources.flatMap((sentence) => sentence.said)
  const saidMarks = said.map(withoutMarks)
  const words = wordsOf(text)
  const links = (words.match(LINK) ?? []).filter(
    (link) => !saidMarks.some((marks) => marks.includes(withoutMarks(link)))
  )
  const absent = speakersIn(text, meeting).filter((speaker) => !takesPart(speaker, sources))
  const values = unsaidValues(words.replace(LINK, ' '), language, said)
  const readable = sources.every((sentence) => sentence.readable)
  const quoted = (found: readonly string[]) => found.map((value) => `"${value}"`).join(', ')
  return {
    text,
    unverified: values.length > 0 && !readable,
    problems: [
      unknown.length && `There is no speaker ${unknown.join(', ')}.`,
      absent.length &&
        `Not a speaker of the sources, and not named in them: ${absent.map(({ label }) => label).join(', ')}.`,
      links.length && `Not said in the sources: ${quoted(links)}.`,
      values.length && readable && `Not said in the sources: ${quoted(values)}.`
    ].filter((problem) => typeof problem === 'string')
  }
}

function checkOwner(draft: string, sources: readonly Sentence[], { meeting }: CheckContext): MinutesText | undefined {
  const { text, unknown } = withSpeakers(draft, meeting)
  if (unknown.length || PRONOUN.test(draft)) return undefined
  const words = wordsOf(text).trim()
  const speakers = speakersIn(text, meeting)
  if (!speakers.every((speaker) => takesPart(speaker, sources))) return undefined
  return speakers.length || isNamed(words, sources) ? text : undefined
}

/** "Monday" out of "next Monday", or 周一 out of 下周一. 一下 is no such word. */
const CUT_QUOTE = /(?:next|last|(?<!一)[上下][个個一]?)$/

/** The quote proves that a date was said. The date itself may be a translation of it. */
function checkDue(
  due: string,
  quote: string,
  sources: readonly Sentence[],
  { language }: CheckContext
): { due?: string; unverified: boolean } {
  const marks = withoutMarks(quote)
  const isQuoted = (text: string) => {
    const [before, ...after] = withoutMarks(text).split(marks)
    return after.length > 0 && !CUT_QUOTE.test(before)
  }
  const source = marks.length < 2 ? undefined : sources.find(({ said }) => said.some(isQuoted))
  if (!source || due.includes('@S') || !keepsDate(due, language, quote)) return { unverified: false }
  const unsaid = unsaidValues(due, language, [quote]).length > 0
  if (unsaid && source.readable) return { unverified: false }
  return { due, unverified: unsaid }
}

const readSources = (numbers: readonly number[], { meeting, range }: CheckContext) => {
  const wanted = [...new Set(numbers)].sort((a, b) => a - b)
  const isGiven = (number: number) => Number.isInteger(number) && number > range.context && number <= range.end
  return {
    sources: wanted.filter(isGiven).map((number) => meeting.sentences[number - 1]),
    unknown: wanted.filter((number) => !isGiven(number))
  }
}

function checkHeading(draft: string, sources: readonly Sentence[], context: CheckContext): MinutesText | undefined {
  const { text, problems, unverified } = checkText(draft, sources, context)
  return problems.length || unverified ? undefined : text
}

export function checkTitle(draft: string, numbers: readonly number[], context: CheckContext): MinutesText | undefined {
  const { sources, unknown } = readSources(numbers, context)
  return sources.length && !unknown.length ? checkHeading(draft, sources, context) : undefined
}

/** A heading, owner or due date that was not said is taken out of the point. Anything else that was not said fails it. */
export function checkPoint(draft: DraftPoint, context: CheckContext): PointCheck {
  const { sources, unknown } = readSources(draft.sources, context)
  const numbers = sources.map(({ number }) => number)
  if (unknown.length) return { problem: `There is no sentence ${unknown.join(', ')}.`, sources: numbers }
  if (!sources.length) return { problem: 'It has no "sources".', sources: [] }

  const text = checkText(draft.text, sources, context)
  if (text.problems.length) return { problem: text.problems.join(' '), sources: numbers }

  const topic = draft.section === 'topics' && draft.topic ? checkHeading(draft.topic, sources, context) : undefined
  const isTask = draft.section === 'tasks'
  const owner = isTask && draft.owner ? checkOwner(draft.owner, sources, context) : undefined
  const due = isTask && draft.due && draft.dueQuote ? checkDue(draft.due, draft.dueQuote, sources, context) : undefined
  return {
    point: {
      section: draft.section,
      text: text.text,
      ...(topic && { topic }),
      ...(owner && { owner }),
      ...(due?.due && { due: due.due }),
      sources: numbers,
      ...((text.unverified || due?.unverified) && { unverified: true })
    }
  }
}
