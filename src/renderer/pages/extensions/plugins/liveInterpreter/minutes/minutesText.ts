import { escapeRegExp, sortBy } from 'es-toolkit'
import type { TFunction } from 'i18next'

import { speakerName } from '@renderer/components/interpretation/captionSpeakers'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import { markdownText } from '@renderer/components/interpretation/transcriptExport'
import type { CaptionSpeaker } from '@shared/ai/interpretation'
import type {
  MinutesPoint,
  MinutesSection,
  MinutesTemplate,
  MinutesText,
  MinutesVersion
} from '@shared/ai/interpretationMinutes'

export const TEMPLATE_LABELS = {
  general: 'interpretation.minutes.template.general',
  project: 'interpretation.minutes.template.project',
  interview: 'interpretation.minutes.template.interview',
  class: 'interpretation.minutes.template.class',
  custom: 'interpretation.minutes.template.custom'
} as const satisfies Record<MinutesTemplate, string>

const SECTION_LABELS = {
  summary: 'interpretation.minutes.section.summary',
  topics: 'interpretation.minutes.section.topics',
  decisions: 'interpretation.minutes.section.decisions',
  tasks: 'interpretation.minutes.section.tasks',
  questions: 'interpretation.minutes.section.questions'
} as const satisfies Record<MinutesSection, string>
const OTHER_LABELS = {
  project: { topics: 'interpretation.minutes.section.topics_project' },
  interview: {
    topics: 'interpretation.minutes.section.topics_interview',
    questions: 'interpretation.minutes.section.questions_interview',
    tasks: 'interpretation.minutes.section.tasks_interview'
  },
  class: {
    topics: 'interpretation.minutes.section.topics_class',
    questions: 'interpretation.minutes.section.questions_class',
    tasks: 'interpretation.minutes.section.tasks_class'
  }
} as const satisfies Partial<Record<MinutesTemplate, Partial<Record<MinutesSection, string>>>>

/** What a section is called in this kind of meeting. */
export function sectionLabel(t: TFunction, template: MinutesTemplate, section: MinutesSection): string {
  const others: Partial<Record<MinutesSection, string>> =
    template in OTHER_LABELS ? OTHER_LABELS[template as 'class'] : {}
  return t(others[section] ?? SECTION_LABELS[section])
}

export type SpeakerNames = (speakerId: string) => string

export const speakerNames =
  (t: TFunction, speakers: ReadonlyMap<string, CaptionSpeaker>): SpeakerNames =>
  (speakerId) => {
    const speaker = speakers.get(speakerId)
    return speaker ? speakerName(t, speaker) : t('interpretation.caption.speaker', { number: '?' })
  }

export const plainText = (text: MinutesText, nameOf: SpeakerNames): string =>
  text.map((part) => (typeof part === 'string' ? part : nameOf(part.speakerId))).join('')

/** Speakers that were named before stay references where their name is still in the text, so that they can be renamed. */
export function editedText(written: string, before: MinutesText, nameOf: SpeakerNames): MinutesText {
  const speakers = new Map(before.flatMap((part) => (typeof part === 'string' ? [] : [[nameOf(part.speakerId), part]])))
  if (!speakers.size) return [written]
  const names = [...speakers.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp)
  return written
    .split(new RegExp(`(${names.join('|')})(?!\\d)`))
    .filter(Boolean)
    .map((piece) => speakers.get(piece) ?? piece)
}

/** Points below the heading that they share. Those without one come first, or they would seem to belong to another. */
export function byTopic(points: readonly MinutesPoint[], nameOf: SpeakerNames) {
  const groups = Map.groupBy(points, ({ topic }) => (topic ? plainText(topic, nameOf) : ''))
  return sortBy(
    [...groups].map(([topic, grouped]) => ({ topic, points: grouped })),
    [({ topic }) => topic !== '']
  )
}

interface MarkdownOptions {
  readonly version: MinutesVersion
  readonly startedAt: number
  readonly durationMs: number
  /** Names the stretches without text. */
  readonly gaps?: string
  readonly nameOf: SpeakerNames
  /** Start of a sentence. Undefined if it is not in the transcript. */
  readonly timeOf: (segmentId: string) => number | undefined
  /** In the language of the minutes. */
  readonly t: TFunction
}

/** A note or a document. Whoever gets it reads who wrote it and that it has to be checked. */
export function minutesMarkdown({
  version: { minutes, writer },
  startedAt,
  durationMs,
  gaps,
  nameOf,
  timeOf,
  t
}: MarkdownOptions): string {
  const text = (value: MinutesText) => markdownText(plainText(value, nameOf))
  const times = ({ sources }: MinutesPoint) => {
    const starts = new Set(sources.flatMap(({ segmentId }) => timeOf(segmentId) ?? []).map(formatDuration))
    return starts.size ? ` (${[...starts].join(', ')})` : ''
  }
  const date = new Intl.DateTimeFormat(minutes.language, { dateStyle: 'long', timeStyle: 'short' }).format(startedAt)
  const about = [
    `${date} · ${formatDuration(durationMs)}`,
    markdownText(t('interpretation.minutes.written_by', { model: writer.modelName })),
    ...(gaps ? [markdownText(gaps)] : [])
  ]
  const taskDetails = ({ owner, due }: MinutesPoint) =>
    [
      owner
        ? t('interpretation.minutes.owner', { name: plainText(owner, nameOf) })
        : t('interpretation.minutes.no_owner'),
      ...(due ? [t('interpretation.minutes.due', { date: due })] : [])
    ].map(markdownText)
  const blocks = (section: MinutesSection, points: readonly MinutesPoint[]) => {
    const lines = points.map((point) => `${text(point.text)}${times(point)}`)
    if (section === 'summary') return lines
    if (section === 'tasks')
      return [points.map((point, index) => `- [ ] ${[lines[index], ...taskDetails(point)].join(' · ')}`).join('\n')]
    return [lines.map((line) => `- ${line}`).join('\n')]
  }
  const sections = minutes.sections.map(({ section, points }) => {
    const content = byTopic(points, nameOf).flatMap(({ topic, points: grouped }) => [
      ...(topic ? [`**${markdownText(topic)}**`] : []),
      ...blocks(section, grouped)
    ])
    const heading = `## ${sectionLabel(t, minutes.template, section)}`
    return [heading, ...(content.length ? content : [t('interpretation.minutes.none')])].join('\n\n')
  })
  const title = minutes.title ? text(minutes.title) : t('interpretation.minutes.untitled')
  return `${[`# ${title}`, about.map((line) => `- ${line}`).join('\n'), ...sections].join('\n\n')}\n`
}
