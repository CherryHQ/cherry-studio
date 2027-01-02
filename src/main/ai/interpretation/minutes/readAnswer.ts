import * as z from 'zod'

import { MINUTES_SECTIONS } from '@shared/ai/interpretationMinutes'

/** In characters. Longer than any point, so a brace that is never closed costs little. */
const LONGEST_OBJECT = 6_000
const LONGEST_LEFTOVER = 1_000

const optionalText = z.string().trim().min(1).max(200).nullish().catch(undefined)
export const SourceNumberSchema = z
  .union([
    z.number(),
    z
      .string()
      .regex(/^[1-9]\d*$/)
      .transform(Number)
  ])
  .pipe(z.int().positive())
export const SourcesSchema = z.array(SourceNumberSchema)

/** One point as the model wrote it. Nothing in it has been checked. */
export const DraftPointSchema = z.object({
  section: z.enum(MINUTES_SECTIONS),
  text: z.string().trim().min(1).max(2_000),
  topic: optionalText,
  owner: optionalText,
  due: optionalText,
  dueQuote: optionalText,
  sources: SourcesSchema.default([])
})
export type DraftPoint = z.infer<typeof DraftPointSchema>

export interface AnswerObjects {
  /** Everything that has a `section`, or what else `isLine` accepts. */
  readonly objects: readonly Record<string, unknown>[]
  /** Lines that were meant to be one and cannot be read. */
  readonly unreadable: readonly string[]
}

/** End of the object that starts at `start`, or -1. Braces inside strings do not count. */
function objectEnd(text: string, start: number): number {
  let depth = 0
  let quoted = false
  for (let index = start; index < Math.min(text.length, start + LONGEST_OBJECT); index++) {
    const character = text[index]
    if (quoted) {
      if (character === '\\') index++
      else if (character === '"') quoted = false
    } else if (character === '"') quoted = true
    else if (character === '{') depth++
    else if (character === '}' && --depth === 0) return index + 1
  }
  return -1
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return undefined
  }
}

/**
 * Finds the objects of an answer wherever they are: between other text, in a code block, or inside a larger object or
 * list. An answer that was cut off keeps its complete ones.
 */
export function readObjects(answer: string, isLine = (value: object): boolean => 'section' in value): AnswerObjects {
  const objects: Record<string, unknown>[] = []
  const leftover: string[] = []
  let read = 0
  let next = answer.indexOf('{')
  while (next !== -1) {
    const end = objectEnd(answer, next)
    const value = end === -1 ? undefined : parseObject(answer.slice(next, end))
    if (value && isLine(value)) {
      objects.push(value)
      leftover.push(answer.slice(read, next))
      read = end
      next = answer.indexOf('{', end)
    } else {
      next = answer.indexOf('{', next + 1)
    }
  }
  leftover.push(answer.slice(read))
  return {
    objects,
    unreadable: leftover
      .flatMap((text) => text.split('\n'))
      .filter((line) => line.includes('"section"'))
      .map((line) => line.trim().slice(0, LONGEST_LEFTOVER))
  }
}
