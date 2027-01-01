import type { CaptionSegment, CaptionText } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'

/** The same conversation in each language. The captions show the languages people chose, not the one of the app. */
const LINES: Readonly<Record<string, readonly string[]>> = {
  zh: ['我们先看第三季度的数据。', '好的，新产品卖得怎么样？', '比我们预想的好。'],
  en: ['Let us start with the third quarter.', 'Sure. How is the new product selling?', 'Better than we expected.']
}
const LINE_COUNT = 3

const LINE_MS = 3_800
const SPEAKING_MS = 1_900
/** The translation follows the original by this much. */
const DELAY_MS = 700
const REST_MS = 1_600
const PASS_MS = LINE_COUNT * LINE_MS + REST_MS
/** When every line of the first pass is complete, for people who prefer no motion. */
export const STILL_MS = PASS_MS - 1

const linesIn = (tag: string) => LINES[tag.split('-')[0]]

function wordsOf(lang: string, text: string): string[] {
  return [...new Intl.Segmenter(lang, { granularity: 'word' }).segment(text)].map(({ segment }) => segment)
}

function reveal(lang: string, words: readonly string[], elapsedMs: number): CaptionText & { shown: number } {
  const shown = Math.min(words.length, Math.max(0, Math.ceil((elapsedMs / SPEAKING_MS) * words.length)))
  // The last words can still change, as they do in a real session.
  const settled = shown === words.length ? shown : Math.max(0, shown - 2)
  return {
    lang,
    shown,
    settled: words.slice(0, settled).join(''),
    tentative: words.slice(settled, shown).join('')
  }
}

/** What the captions of a short conversation look like after this time. It repeats for ever. */
export function sampleCaptions({ first, second, twoWay }: InterpretationLanguagePair, elapsedMs: number) {
  const pass = Math.floor(elapsedMs / PASS_MS)
  const segments: CaptionSegment[] = []
  // The previous pass stays until new lines push it out.
  for (const index of pass ? [pass - 1, pass] : [pass]) {
    for (let line = 0; line < LINE_COUNT; line++) {
      const startMs = index * PASS_MS + line * LINE_MS
      if (startMs > elapsedMs) break
      const back = twoWay && line % 2 === 1
      const [from, to] = back ? [second, first] : [first, second]
      const text = (lang: string, delayMs: number) => {
        const known = linesIn(lang) ? lang : 'en'
        return reveal(known, wordsOf(known, linesIn(known)[line]), elapsedMs - startMs - delayMs)
      }
      const { shown: heard, ...source } = text(from, 0)
      const { shown: translated, ...translation } = text(to, DELAY_MS)
      const final = !source.tentative && !translation.tentative && translated > 0
      segments.push({
        id: `${index}-${line}`,
        revision: heard + translated + 1,
        final,
        startMs,
        source,
        translation
      })
    }
  }
  return segments
}
