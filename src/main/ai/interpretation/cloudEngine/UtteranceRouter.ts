import type { InterpretationDirection } from '@shared/ai/interpretation'
import { shareScript } from '@shared/ai/languageScripts'

import { isDone, type Utterance } from './cloudLink'
import { languageByScript } from './scriptLanguage'

/** How much further a lane has to be before it counts as having missed an utterance. */
const WAIT_MS = 5_000
const MAX_SHOWN = 50

interface Heard {
  readonly lane: number
  readonly utterance: Utterance
}

/**
 * Every lane hears everybody. With two directions, this shows each utterance only in the lane whose direction
 * begins with its language. If both lanes took it for the other's, or the other one missed it, it is still shown.
 */
export class UtteranceRouter {
  private readonly decisions = new Map<string, boolean>()
  /** Complete, but without words or left to the other lane, which has not shown it yet. */
  private hidden: Heard[] = []
  private readonly shown = new Map<string, Heard>()

  constructor(
    private readonly directions: readonly InterpretationDirection[],
    /** Whether a lane can no longer bring anything that was said before this moment. */
    private readonly hasPassed: (lane: number, ms: number, waitMs: number) => boolean,
    private readonly show: (lane: number, utterance: Utterance) => void
  ) {}

  receive(lane: number, utterance: Utterance): void {
    const { id } = utterance
    const belongs = this.decisions.get(id) ?? this.belongsTo(lane, utterance)
    if (belongs === undefined) return
    if (isDone(utterance)) this.decisions.delete(id)
    else this.decisions.set(id, belongs)
    if (belongs) {
      this.remember({ lane, utterance })
      this.show(lane, utterance)
    } else if (isDone(utterance) && (utterance.original || utterance.originalState === 'failed')) {
      this.hidden.push({ lane, utterance })
    }
    this.rescue()
  }

  /** Shows what nobody else will show. Call it whenever a lane got further. */
  rescue(): void {
    for (const heard of this.hidden) {
      if (!this.hidden.includes(heard)) continue
      const { lane, utterance } = heard
      const fromOther = (other: Heard) => other.lane !== lane && isSameSpeech(other.utterance, utterance)
      const twin = this.hidden.find(fromOther)
      const isShown = [...this.shown.values()].some(fromOther)
      if (!isShown && !twin && !this.hasPassed(1 - lane, utterance.endMs ?? utterance.startMs, WAIT_MS)) continue
      this.hidden = this.hidden.filter((other) => other !== heard && other !== twin)
      if (isShown) continue
      const both = twin ? [heard, twin].toSorted((a, b) => a.lane - b.lane) : [heard]
      const chosen = both.find((one) => !isSilent(one.utterance)) ?? both[0]
      if (!isSilent(chosen.utterance)) this.remember(chosen)
      // It was translated into the language that it is in.
      this.show(chosen.lane, { ...chosen.utterance, translationState: 'failed' })
    }
  }

  /** Whether another lane showed somebody speaking all this time. */
  isShownElsewhere(lane: number, fromMs: number, toMs: number): boolean {
    return [...this.shown.values()].some(
      ({ lane: other, utterance }) =>
        other !== lane && utterance.startMs <= fromMs && (utterance.endMs ?? Infinity) >= toMs
    )
  }

  private belongsTo(lane: number, utterance: Utterance): boolean | undefined {
    if (this.directions.length === 1) return true
    // There is nothing to show, but the other lane may have understood it.
    if (isSilent(utterance)) return isDone(utterance) ? false : undefined
    const [first, second] = this.directions.map(({ source }) => source)
    const language = utterance.language ?? languageByScript(utterance.original, [first, second])
    const spoken = language && closest(language, first, second)
    if (spoken) return this.directions[lane].source === spoken
    return language || isDone(utterance) ? lane === 0 : undefined
  }

  private remember(heard: Heard): void {
    this.shown.set(heard.utterance.id, heard)
    if (this.shown.size > MAX_SHOWN) this.shown.delete(this.shown.keys().next().value!)
  }
}

const isSilent = ({ original, translation }: Utterance) => !original && !translation

/** A related language goes where its script fits, like Cantonese to Chinese. */
export function closest(language: string, first: string, second: string): string | undefined {
  if (language === first || language === second) return language
  const fitsFirst = shareScript(language, first)
  const fitsSecond = shareScript(language, second)
  if (fitsFirst === fitsSecond) return undefined
  return fitsFirst ? first : second
}

/** The lanes cut speech a little differently, so most of the shorter one has to match. */
function isSameSpeech(a: Utterance, b: Utterance): boolean {
  const aEnd = a.endMs ?? Infinity
  const bEnd = b.endMs ?? Infinity
  const common = Math.min(aEnd, bEnd) - Math.max(a.startMs, b.startMs)
  return common > 0 && common >= Math.min(aEnd - a.startMs, bEnd - b.startMs) / 2
}
