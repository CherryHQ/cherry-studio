import type { InterpretationDirection } from '@shared/ai/interpretation'

type Directions = readonly InterpretationDirection[]
export type LanguageSide = keyof InterpretationDirection

/** The languages of a session. When both are interpreted, their order means nothing. */
export interface LanguagePair extends InterpretationDirection {
  readonly bothWays: boolean
}

const reverse = ({ source, target }: InterpretationDirection) => ({ source: target, target: source })
const lists = (supported: Directions, { source, target }: InterpretationDirection) =>
  supported.some((direction) => direction.source === source && direction.target === target)

export function pairOf(directions: Directions): LanguagePair {
  const [{ source, target }] = directions
  return { source, target, bothWays: directions.length === 2 }
}

export function directionsOf({ source, target, bothWays }: LanguagePair): InterpretationDirection[] {
  const direction = { source, target }
  return bothWays ? [direction, reverse(direction)] : [direction]
}

/** Each language once, in the engine's order. */
export function languagesOn(side: LanguageSide, supported: Directions, pair: LanguagePair): string[] {
  return [...new Set([...supported.map((direction) => direction[side]), pair[side]])]
}

export const canReverse = (supported: Directions, pair: LanguagePair) => lists(supported, reverse(pair))

export const reversed = (pair: LanguagePair): LanguagePair => ({ ...pair, ...reverse(pair) })

/**
 * Keeps the other language when the engine can combine the two, and otherwise takes the first one it can combine.
 * Choosing the language of the other side swaps them.
 */
export function chooseLanguage(
  supported: Directions,
  pair: LanguagePair,
  side: LanguageSide,
  language: string
): LanguagePair {
  const otherSide = side === 'source' ? 'target' : 'source'
  const wanted = language === pair[otherSide] ? pair[side] : pair[otherSide]
  const partners = supported
    .filter((direction) => direction[side] === language)
    .map((direction) => direction[otherSide])
  const partner = partners.includes(wanted) ? wanted : partners[0]
  const chosen = side === 'source' ? { source: language, target: partner } : { source: partner, target: language }
  return { ...chosen, bothWays: pair.bothWays && lists(supported, reverse(chosen)) }
}
