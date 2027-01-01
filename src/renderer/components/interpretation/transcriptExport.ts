import type { InterpretationCaptionContent } from '@shared/data/preference/preferenceTypes'

import { formatDuration } from './formatDuration'
import { chosenTexts, type TranscriptEntry, type TranscriptNames } from './transcript'

/** Of a subtitle whose sentence has no known end. */
const LONGEST_GUESS_MS = 5_000

const pad = (value: number, length = 2) => String(value).padStart(length, '0')

/** `01:02:03,456` */
function subtitleTime(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const parts = [seconds / 3600, (seconds / 60) % 60, seconds % 60].map((part) => pad(Math.floor(part)))
  return `${parts.join(':')},${pad(ms % 1000, 3)}`
}

/** An empty line would end the subtitle early, and an arrow would look like its time. */
const subtitleLine = (text: string) => text.replace(/\s+/g, ' ').replaceAll('-->', '→')

/** One subtitle for each sentence, at the time of the session. */
export function transcriptSubtitles(
  entries: readonly TranscriptEntry[],
  { speaker }: Pick<TranscriptNames, 'speaker'>,
  content?: InterpretationCaptionContent
): string {
  const sentences = entries.flatMap((entry) => {
    if ('gap' in entry) return []
    const texts = chosenTexts(entry.segment, content).map(subtitleLine)
    if (!texts.length) return []
    const name = speaker(entry.segment)
    const { startMs, endMs = 0 } = entry.segment
    return [
      {
        start: Math.round(startMs),
        end: Math.round(endMs),
        text: (name ? [`${subtitleLine(name)}: ${texts[0]}`, ...texts.slice(1)] : texts).join('\n')
      }
    ]
  })
  return sentences
    .map(({ start, end, text }, index) => {
      const next = sentences.slice(index + 1).find((later) => later.start > start)
      const until = end > start ? end : Math.min(next?.start ?? Infinity, start + LONGEST_GUESS_MS)
      return `${index + 1}\n${subtitleTime(start)} --> ${subtitleTime(until)}\n${text}\n`
    })
    .join('\n')
}

/** What was said is no markup. */
export function markdownText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\\`*_[\]<>|~$&]/g, '\\$&')
    .replace(/^[#+=-]/, '\\$&')
    .replace(/^(\d+)([.)])/, '$1\\$2')
}

/** A note or a document: its title, then each sentence below its time and speaker. */
export function transcriptMarkdown(
  title: string,
  entries: readonly TranscriptEntry[],
  { speaker, gap }: TranscriptNames,
  content?: InterpretationCaptionContent
): string {
  const blocks = entries.flatMap((entry) => {
    const time = formatDuration(entry.atMs)
    if ('gap' in entry) return [`*${time} ${markdownText(gap(entry.gap))}*`]
    const texts = chosenTexts(entry.segment, content).map(markdownText)
    if (!texts.length) return []
    const name = speaker(entry.segment)
    return [`**${[time, name && markdownText(name)].filter(Boolean).join(' · ')}**`, ...texts]
  })
  return `${[`# ${markdownText(title)}`, ...blocks].join('\n\n')}\n`
}
