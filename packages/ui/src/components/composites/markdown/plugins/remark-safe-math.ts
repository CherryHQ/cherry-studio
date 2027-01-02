import remarkMath from 'remark-math'
import type { Plugin } from 'unified'

export interface RemarkSafeMathOptions {
  /** Whether single-dollar `$x$` inline math is enabled (defaults to `true` via `remark-math`). */
  singleDollarTextMath?: boolean | null | undefined
}

type Code = number | null
type State = (code: Code) => State | undefined

interface MicromarkToken {
  type: string
}

interface MicromarkEffects {
  enter: (type: string) => MicromarkToken
  exit: (type: string) => MicromarkToken
  consume: (code: Code) => void
}

interface MicromarkTokenizeContext {
  events?: unknown[]
}

interface MicromarkConstruct {
  name?: string
  tokenize: (this: MicromarkTokenizeContext, effects: MicromarkEffects, ok: State, nok: State) => State
  resolve?: unknown
  previous?: unknown
}

interface MicromarkExtension {
  text?: Record<number, MicromarkConstruct | MicromarkConstruct[] | undefined>
}

const DOLLAR = 36
const SPACE = 32
const TAB = 9
const DIGIT_0 = 48
const DIGIT_9 = 57

// In micromark, line endings are < -2, horizontal tab is -2, virtual space is -1, and ASCII space is 32.
const isMarkdownLineEnding = (code: Code): boolean => code !== null && code < -2
const isWhitespaceOrLineEnding = (code: Code): boolean => code !== null && (code < 0 || code === SPACE || code === TAB)
const isAsciiDigit = (code: Code): boolean => code !== null && code >= DIGIT_0 && code <= DIGIT_9

function createSafeMathText(original: MicromarkConstruct): MicromarkConstruct {
  return {
    name: original.name ?? 'mathText',
    resolve: original.resolve,
    previous: original.previous,
    tokenize(effects, ok, nok) {
      let sizeOpen = 0
      let size = 0
      let token: MicromarkToken | undefined
      let lastCode: Code = null
      let hasNonWhitespace = false

      const start: State = (code) => {
        effects.enter('mathText')
        effects.enter('mathTextSequence')
        return sequenceOpen(code)
      }

      const sequenceOpen: State = (code) => {
        if (code === DOLLAR) {
          effects.consume(code)
          sizeOpen++
          return sequenceOpen
        }

        // Pandoc rule: single opening `$` cannot precede whitespace, line ending, or EOF.
        if (sizeOpen === 1 && (code === null || isWhitespaceOrLineEnding(code))) {
          return nok(code)
        }

        effects.exit('mathTextSequence')
        return between(code)
      }

      const between: State = (code) => {
        if (code === null) {
          return nok(code)
        }
        if (code === DOLLAR) {
          token = effects.enter('mathTextSequence')
          size = 0
          return sequenceClose(code)
        }
        if (code === SPACE) {
          effects.enter('space')
          effects.consume(code)
          effects.exit('space')
          lastCode = code
          return between
        }
        if (isMarkdownLineEnding(code)) {
          effects.enter('lineEnding')
          effects.consume(code)
          effects.exit('lineEnding')
          lastCode = code
          return between
        }

        effects.enter('mathTextData')
        return data(code)
      }

      const data: State = (code) => {
        if (code === null || code === SPACE || code === DOLLAR || isMarkdownLineEnding(code)) {
          effects.exit('mathTextData')
          return between(code)
        }
        effects.consume(code)
        lastCode = code
        if (!isWhitespaceOrLineEnding(code)) {
          hasNonWhitespace = true
        }
        return data
      }

      const sequenceClose: State = (code) => {
        if (code === DOLLAR) {
          effects.consume(code)
          size++
          return sequenceClose
        }
        if (size === sizeOpen) {
          // Pandoc rules: single closing `$` cannot follow whitespace, be empty, or precede an ASCII digit.
          if (sizeOpen === 1 && (!hasNonWhitespace || isWhitespaceOrLineEnding(lastCode) || isAsciiDigit(code))) {
            return nok(code)
          }
          effects.exit('mathTextSequence')
          effects.exit('mathText')
          return ok(code)
        }
        // Abort single-dollar candidate on `$$` so backtracking keeps the currency `$` literal.
        if (sizeOpen === 1) {
          return nok(code)
        }
        if (token) {
          token.type = 'mathTextData'
        }
        return data(code)
      }

      return start
    }
  }
}

/**
 * Wrapper around `remark-math` that enforces Pandoc delimiter boundaries for single-dollar
 * inline math while leaving double-dollar math and disabled single-dollar mode unchanged.
 */
export const remarkSafeMath: Plugin<[RemarkSafeMathOptions?]> = function remarkSafeMath(options) {
  remarkMath.call(this as never, options)

  if (options?.singleDollarTextMath === false) {
    return
  }

  const data = this.data() as { micromarkExtensions?: MicromarkExtension[] }
  const extension = data.micromarkExtensions?.at(-1)
  const original = extension?.text?.[DOLLAR]
  if (extension?.text && original && !Array.isArray(original)) {
    extension.text[DOLLAR] = createSafeMathText(original)
  }
}
