import { sumBy } from 'es-toolkit'

import type { Sentence } from './meeting'
import type { PartRange } from './minutesRequest'

/** Sentences of the part before that a part begins with, so that an answer to them is understood. */
const CONTEXT_SENTENCES = 4
/** Share of a part, on both sides of the ideal cut, in which the longest pause is looked for. */
const CUT_WINDOW = 0.15
/** Leaves room for the context and for cuts that are not in the ideal place. */
const FILL = 0.85

const toPart = (start: number, end: number): PartRange => ({
  context: Math.max(0, start - CONTEXT_SENTENCES),
  start,
  end
})

function fitContext(part: PartRange, sizes: readonly number[], limit: number): PartRange {
  let room = limit - sumBy(sizes.slice(part.start, part.end), (size) => size)
  let context = part.start
  while (context > part.context && sizes[context - 1] <= room) {
    context--
    room -= sizes[context]
  }
  return { ...part, context }
}

/** Cuts at the longest pause near `share` of the text. A part needs at least two sentences for that. */
function cut(
  sentences: readonly Sentence[],
  sizes: readonly number[],
  { start, end }: PartRange,
  share: number
): [PartRange, PartRange] {
  const total = sumBy(sizes.slice(start, end), (size) => size)
  let before = 0
  let best = { index: start + 1, pause: -1, distance: Number.POSITIVE_INFINITY }
  for (let index = start + 1; index < end; index++) {
    before += sizes[index - 1]
    const distance = Math.abs(before / total - share)
    const pause = distance <= CUT_WINDOW ? sentences[index].startMs - sentences[index - 1].endMs : -1
    if (pause > best.pause || (pause === best.pause && distance < best.distance)) best = { index, pause, distance }
  }
  return [toPart(start, best.index), toPart(best.index, end)]
}

/** Splits a meeting so that each part has at most `limit`, in the unit of `sizes`. One sentence is never split. */
export function planParts(sentences: readonly Sentence[], sizes: readonly number[], limit: number): PartRange[] {
  const split = (part: PartRange): PartRange[] => {
    const total = sumBy(sizes.slice(part.start, part.end), (size) => size)
    if (total <= (part.start ? limit * FILL : limit) || part.end - part.start < 2) return [part]
    const count = Math.max(2, Math.ceil(total / (limit * FILL)))
    const [first, second] = cut(sentences, sizes, part, Math.ceil(count / 2) / count)
    return [...split(first), ...split(second)]
  }
  return split(toPart(0, sentences.length)).map((part) => fitContext(part, sizes, limit))
}

/** Undefined if there is nothing left to halve. */
export const halve = (sentences: readonly Sentence[], sizes: readonly number[], part: PartRange, limit: number) =>
  part.end - part.start < 2 ? undefined : cut(sentences, sizes, part, 0.5).map((half) => fitContext(half, sizes, limit))
