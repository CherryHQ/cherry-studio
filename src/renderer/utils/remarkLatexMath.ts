import type { ElementContent, Properties } from 'hast'
import type { InlineMath, Link, Math, Paragraph, PhrasingContent, Root, RootContent, Text } from 'mdast'
import type { CompileContext, Extension as FromMarkdownExtension } from 'mdast-util-from-markdown'
import type { Construct, Extension as MicromarkExtension, State, Token, Tokenizer } from 'micromark-util-types'
import type { Plugin } from 'unified'
import type { Parent, Position } from 'unist'
import { SKIP, visit } from 'unist-util-visit'

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    latexBracketMath: 'latexBracketMath'
    latexBracketMathData: 'latexBracketMathData'
    latexDelimitedMath: 'latexDelimitedMath'
    latexDirectMath: 'latexDirectMath'
    latexDirectMathData: 'latexDirectMathData'
    latexEnvironmentMath: 'latexEnvironmentMath'
    latexMathData: 'latexMathData'
  }
}

declare module 'mdast' {
  interface Data {
    latexMathKind?: LatexMathKind
    hName?: string | undefined
    hChildren?: ElementContent[] | undefined
    hProperties?: Properties | undefined
  }

  interface Math {
    type: 'math'
    value: string
    meta?: string | null | undefined
    data?: Data | undefined
    position?: Position | undefined
  }

  interface InlineMath {
    type: 'inlineMath'
    value: string
    data?: Data | undefined
    position?: Position | undefined
  }

  interface PhrasingContentMap {
    inlineMath: InlineMath
  }

  interface RootContentMap {
    inlineMath: InlineMath
    math: Math
  }
}

type LatexMathKind = 'bracket' | 'environment' | 'paren'

const BACKSLASH = 92
const DOLLAR = 36
const OPEN_PAREN = 40
const CLOSE_PAREN = 41
const OPEN_BRACKET = 91
const CLOSE_BRACKET = 93
const SPACE = 32
const ENVIRONMENT_NAMES = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'aligned',
  'gather',
  'gather*',
  'gathered',
  'multline',
  'multline*'
])

const DISPLAY_COMMAND_PATTERN = /\\(?:begin|tag)\b/

function hasUnescapedDisplayCommand(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== BACKSLASH) continue
    if (index + 1 < value.length && value.charCodeAt(index + 1) === BACKSLASH) {
      index += 1
      continue
    }
    if (/^(?:begin|tag)\b/.test(value.slice(index + 1))) return true
  }
  return false
}

function removeNestedDelimiters(value: string, kind: Exclude<LatexMathKind, 'environment'>): string {
  const open = kind === 'paren' ? OPEN_PAREN : OPEN_BRACKET
  const close = kind === 'paren' ? CLOSE_PAREN : CLOSE_BRACKET
  let result = ''

  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== BACKSLASH || index + 1 === value.length) {
      result += value[index]
      continue
    }

    const marker = value.charCodeAt(index + 1)
    if (marker === open || marker === close) {
      index += 1
      continue
    }

    result += value.slice(index, index + 2)
    index += 1
  }

  return result
}

const latexDelimitedMath: Construct = {
  name: 'latexDelimitedMath',
  tokenize: function tokenizeLatexDelimitedMath(effects, ok, nok) {
    let open = 0
    let close = 0
    let depth = 1

    return start

    function start(code: number | null): State | undefined {
      if (code !== BACKSLASH) return nok(code)
      effects.enter('latexDelimitedMath')
      effects.consume(code)
      return openingMarker
    }

    function openingMarker(code: number | null): State | undefined {
      if (code === OPEN_PAREN) {
        open = OPEN_PAREN
        close = CLOSE_PAREN
      } else if (code === OPEN_BRACKET) {
        open = OPEN_BRACKET
        close = CLOSE_BRACKET
      } else {
        return nok(code)
      }
      effects.consume(code)
      return contentStart
    }

    function contentStart(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) {
        effects.enter('lineEnding')
        effects.consume(code)
        effects.exit('lineEnding')
        return contentStart
      }
      effects.enter('latexMathData')
      return content(code)
    }

    function content(code: number | null): State | undefined {
      if (code === null || code <= -3) {
        effects.exit('latexMathData')
        return code === null ? nok(code) : contentStart(code)
      }
      effects.consume(code)
      return code === BACKSLASH ? afterBackslash : content
    }

    function afterBackslash(code: number | null): State | undefined {
      if (code === null) return nok(code)
      effects.consume(code)
      if (code === open) depth += 1
      if (code === close) depth -= 1
      if (depth === 0) {
        effects.exit('latexMathData')
        effects.exit('latexDelimitedMath')
        return ok
      }
      return content
    }
  } satisfies Tokenizer
}

const latexNonLazyContinuation: Construct = {
  partial: true,
  tokenize: function tokenizeLatexNonLazyContinuation(effects, ok, nok) {
    const lineStart = (code: number | null): State | undefined => {
      return this.parser.lazy[this.now().line] ? nok(code) : ok(code)
    }

    return start

    function start(code: number | null): State | undefined {
      if (code === null) return ok(code)
      effects.enter('lineEnding')
      effects.consume(code)
      effects.exit('lineEnding')
      return lineStart
    }
  } satisfies Tokenizer
}

const latexDirectMath: Construct = {
  name: 'latexDirectMath',
  concrete: true,
  tokenize: function tokenizeLatexDirectMath(effects, ok, nok) {
    const beginPrefix = 'begin{'
    let indentation = 0
    let fenceSize = 0
    let prefixIndex = 0
    let environmentName = ''
    let opening = ''
    let closing = ''
    let candidate = ''
    let candidateIndex = 0
    let candidateDepth = 0
    let depth = 1
    let remainingFence = 0

    return start

    function start(code: number | null): State | undefined {
      effects.enter('latexDirectMath')
      return linePrefix(code)
    }

    function linePrefix(code: number | null): State | undefined {
      if (code === SPACE && indentation < 3) {
        indentation += 1
        effects.consume(code)
        return linePrefix
      }
      return openingFence(code)
    }

    function openingFence(code: number | null): State | undefined {
      if (code === DOLLAR) {
        fenceSize += 1
        effects.consume(code)
        return openingFence
      }
      if (fenceSize < 2 || code !== BACKSLASH) return nok(code)
      effects.consume(code)
      return begin
    }

    function begin(code: number | null): State | undefined {
      if (code !== beginPrefix.charCodeAt(prefixIndex)) return nok(code)
      effects.consume(code)
      prefixIndex += 1
      return prefixIndex === beginPrefix.length ? name : begin
    }

    function name(code: number | null): State | undefined {
      if (code === 125) {
        if (!environmentName) return nok(code)
        effects.consume(code)
        opening = `\\begin{${environmentName}}`
        closing = `\\end{${environmentName}}`
        return contentStart
      }
      if (code === null || !/[A-Za-z*]/.test(String.fromCharCode(code))) return nok(code)
      environmentName += String.fromCharCode(code)
      effects.consume(code)
      return name
    }

    function contentStart(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
      effects.enter('latexDirectMathData')
      return content(code)
    }

    function content(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) {
        effects.exit('latexDirectMathData')
        return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
      }
      effects.consume(code)
      return code === BACKSLASH ? candidateStart : content
    }

    function candidateStart(code: number | null): State | undefined {
      if (code === opening.charCodeAt(1)) {
        candidate = opening
        candidateDepth = 1
      } else if (code === closing.charCodeAt(1)) {
        candidate = closing
        candidateDepth = -1
      } else {
        return content(code)
      }
      candidateIndex = 1
      return candidateMatch(code)
    }

    function candidateMatch(code: number | null): State | undefined {
      if (code !== candidate.charCodeAt(candidateIndex)) return content(code)
      effects.consume(code)
      candidateIndex += 1
      if (candidateIndex !== candidate.length) return candidateMatch

      depth += candidateDepth
      if (depth === 0) {
        remainingFence = fenceSize
        return closingFence
      }
      return content
    }

    function closingFence(code: number | null): State | undefined {
      if (remainingFence > 0) {
        if (code !== DOLLAR) return nok(code)
        remainingFence -= 1
        effects.consume(code)
        return closingFence
      }
      if (code === SPACE || code === 9) {
        effects.consume(code)
        return closingFence
      }
      if (code !== null && code > -3) return nok(code)
      effects.exit('latexDirectMathData')
      effects.exit('latexDirectMath')
      return ok(code)
    }
  } satisfies Tokenizer
}

const latexMultilineDollarMath: Construct = {
  name: 'latexMultilineDollarMath',
  concrete: true,
  tokenize: function tokenizeLatexMultilineDollarMath(effects, ok, nok) {
    let indentation = 0
    let fenceSize = 0
    let closingSize = 0
    let contentSeenOnLine = false

    return start

    function start(code: number | null): State | undefined {
      effects.enter('latexDirectMath')
      return linePrefix(code)
    }

    function linePrefix(code: number | null): State | undefined {
      if (code === SPACE && indentation < 3) {
        indentation += 1
        effects.consume(code)
        return linePrefix
      }
      return openingFence(code)
    }

    function openingFence(code: number | null): State | undefined {
      if (code === DOLLAR) {
        fenceSize += 1
        effects.consume(code)
        return openingFence
      }
      if (fenceSize < 2 || code === null || code <= -3) return nok(code)
      effects.enter('latexDirectMathData')
      return firstLine(code)
    }

    function firstLine(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) {
        effects.exit('latexDirectMathData')
        return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
      }
      if (code === DOLLAR) {
        closingSize = 0
        return firstLineClosingFence(code)
      }
      effects.consume(code)
      return firstLine
    }

    function firstLineClosingFence(code: number | null): State | undefined {
      if (code === DOLLAR) {
        closingSize += 1
        effects.consume(code)
        return firstLineClosingFence
      }
      return closingSize === fenceSize ? nok(code) : firstLine(code)
    }

    function contentStart(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
      contentSeenOnLine = false
      effects.enter('latexDirectMathData')
      return content(code)
    }

    function content(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) {
        effects.exit('latexDirectMathData')
        return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
      }
      if (code === DOLLAR) {
        closingSize = 0
        return closingFence(code)
      }
      if (code !== SPACE && code !== 9) contentSeenOnLine = true
      effects.consume(code)
      return content
    }

    function closingFence(code: number | null): State | undefined {
      if (code === DOLLAR) {
        closingSize += 1
        effects.consume(code)
        return closingFence
      }
      if (closingSize !== fenceSize) return content(code)
      if (!contentSeenOnLine) return nok(code)
      return closingTail(code)
    }

    function closingTail(code: number | null): State | undefined {
      if (code === SPACE || code === 9) {
        effects.consume(code)
        return closingTail
      }
      if (code !== null && code > -3) return content(code)
      effects.exit('latexDirectMathData')
      effects.exit('latexDirectMath')
      return ok(code)
    }
  } satisfies Tokenizer
}

const latexBracketBlockMath: Construct = {
  name: 'latexBracketBlockMath',
  concrete: true,
  tokenize: function tokenizeLatexBracketBlockMath(effects, ok, nok) {
    let indentation = 0
    let depth = 1

    return start

    function start(code: number | null): State | undefined {
      effects.enter('latexBracketMath')
      return linePrefix(code)
    }

    function linePrefix(code: number | null): State | undefined {
      if (code === SPACE && indentation < 3) {
        indentation += 1
        effects.consume(code)
        return linePrefix
      }
      return openingMarker(code)
    }

    function openingMarker(code: number | null): State | undefined {
      if (code !== BACKSLASH) return nok(code)
      effects.consume(code)
      return openingBracket
    }

    function openingBracket(code: number | null): State | undefined {
      if (code !== OPEN_BRACKET) return nok(code)
      effects.consume(code)
      return openingTail
    }

    // Only an opener that owns its line becomes a block; the text tokenizer already
    // handles a formula that opens and closes inside one paragraph line.
    function openingTail(code: number | null): State | undefined {
      if (code === SPACE || code === 9) {
        effects.consume(code)
        return openingTail
      }
      if (code === null || code > -3) return nok(code)
      return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
    }

    function contentStart(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
      effects.enter('latexBracketMathData')
      return content(code)
    }

    function content(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) {
        effects.exit('latexBracketMathData')
        return effects.attempt(latexNonLazyContinuation, contentStart, nok)(code)
      }
      effects.consume(code)
      return code === BACKSLASH ? afterBackslash : content
    }

    function afterBackslash(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) return content(code)
      effects.consume(code)
      if (code === OPEN_BRACKET) depth += 1
      if (code === CLOSE_BRACKET) depth -= 1
      if (depth === 0) return closingTail
      return content
    }

    function closingTail(code: number | null): State | undefined {
      if (code === SPACE || code === 9) {
        effects.consume(code)
        return closingTail
      }
      if (code !== null && code > -3) return nok(code)
      effects.exit('latexBracketMathData')
      effects.exit('latexBracketMath')
      return ok(code)
    }
  } satisfies Tokenizer
}

const latexEnvironmentMath: Construct = {
  name: 'latexEnvironmentMath',
  previous(code) {
    return code === null || code <= -3 || code === 32
  },
  tokenize: function tokenizeLatexEnvironmentMath(effects, ok, nok) {
    const startColumn = this.now().column
    const beginPrefix = 'begin{'
    let prefixIndex = 0
    let environmentName = ''
    let opening = ''
    let closing = ''
    let candidate = ''
    let candidateIndex = 0
    let candidateDepth = 0
    let depth = 1

    return start

    function start(code: number | null): State | undefined {
      if (code !== BACKSLASH || startColumn > 4) return nok(code)
      effects.enter('latexEnvironmentMath')
      effects.consume(code)
      return begin
    }

    function begin(code: number | null): State | undefined {
      if (code !== beginPrefix.charCodeAt(prefixIndex)) return nok(code)
      effects.consume(code)
      prefixIndex += 1
      return prefixIndex === beginPrefix.length ? name : begin
    }

    function name(code: number | null): State | undefined {
      if (code === 125) {
        if (!ENVIRONMENT_NAMES.has(environmentName)) return nok(code)
        effects.consume(code)
        opening = `\\begin{${environmentName}}`
        closing = `\\end{${environmentName}}`
        return contentStart
      }
      if (code === null || !/[A-Za-z*]/.test(String.fromCharCode(code))) return nok(code)
      environmentName += String.fromCharCode(code)
      effects.consume(code)
      return name
    }

    function contentStart(code: number | null): State | undefined {
      if (code === null) return nok(code)
      if (code <= -3) {
        effects.enter('lineEnding')
        effects.consume(code)
        effects.exit('lineEnding')
        return contentStart
      }
      effects.enter('latexMathData')
      return content(code)
    }

    function content(code: number | null): State | undefined {
      if (code === null || code <= -3) {
        effects.exit('latexMathData')
        return code === null ? nok(code) : contentStart(code)
      }
      effects.consume(code)
      if (code !== BACKSLASH) return content
      return candidateStart
    }

    function candidateStart(code: number | null): State | undefined {
      if (code === opening.charCodeAt(1)) {
        candidate = opening
        candidateDepth = 1
      } else if (code === closing.charCodeAt(1)) {
        candidate = closing
        candidateDepth = -1
      } else {
        return content(code)
      }
      candidateIndex = 1
      return candidateMatch(code)
    }

    function candidateMatch(code: number | null): State | undefined {
      if (code !== candidate.charCodeAt(candidateIndex)) return content(code)
      effects.consume(code)
      candidateIndex += 1
      if (candidateIndex !== candidate.length) return candidateMatch

      depth += candidateDepth
      if (depth === 0) {
        effects.exit('latexMathData')
        effects.exit('latexEnvironmentMath')
        return ok
      }
      return content
    }
  } satisfies Tokenizer
}

const latexMathSyntax: MicromarkExtension = {
  flowInitial: {
    [BACKSLASH]: latexBracketBlockMath,
    [DOLLAR]: [latexDirectMath, latexMultilineDollarMath],
    [SPACE]: [latexDirectMath, latexMultilineDollarMath, latexBracketBlockMath]
  },
  text: {
    [BACKSLASH]: [latexDelimitedMath, latexEnvironmentMath]
  }
}

function createDirectMath(token: Token, context: CompileContext): void {
  const raw = context.sliceSerialize(token).trimStart()
  const fence = /^\${2,}/.exec(raw)?.[0]
  if (!fence) return
  const closingIndex = raw.lastIndexOf(fence)
  const value = raw.slice(fence.length, closingIndex)
  const node: Math = {
    type: 'math',
    meta: null,
    value,
    data: {
      hName: 'pre',
      hChildren: [
        {
          type: 'element',
          tagName: 'code',
          properties: { className: ['language-math', 'math-display'] },
          children: [{ type: 'text', value }]
        }
      ]
    }
  }
  context.enter(node, token)
}

function createBracketMath(token: Token, context: CompileContext): void {
  const raw = context.sliceSerialize(token).trimStart()
  const closingIndex = raw.lastIndexOf('\\]')
  if (closingIndex < 2) return
  const value = removeNestedDelimiters(raw.slice(2, closingIndex), 'bracket')
  const node: Math = {
    type: 'math',
    meta: null,
    value,
    data: {
      hName: 'pre',
      hChildren: [
        {
          type: 'element',
          tagName: 'code',
          properties: { className: ['language-math', 'math-display'] },
          children: [{ type: 'text', value }]
        }
      ]
    }
  }
  context.enter(node, token)
}

function createInlineMath(token: Token, context: CompileContext): void {
  const raw = context.sliceSerialize(token)
  const kind: LatexMathKind = raw[1] === '(' ? 'paren' : raw[1] === '[' ? 'bracket' : 'environment'
  const value = kind === 'environment' ? raw : removeNestedDelimiters(raw.slice(2, -2), kind)

  const node: InlineMath = {
    type: 'inlineMath',
    value,
    data: {
      hName: 'code',
      hProperties: { className: ['language-math', 'math-inline'] },
      hChildren: [],
      latexMathKind: kind
    }
  }
  context.enter(node, token)
  context.buffer()
}

function exitInlineMath(token: Token, context: CompileContext): void {
  context.resume()
  const node = context.stack[context.stack.length - 1]
  if (node.type !== 'inlineMath') return
  context.exit(token)
  node.data!.hChildren = [{ type: 'text', value: node.value }]
}

const latexMathFromMarkdown: FromMarkdownExtension = {
  canContainEols: ['latexBracketMath', 'latexDelimitedMath', 'latexDirectMath', 'latexEnvironmentMath'],
  enter: {
    latexBracketMath(this: CompileContext, token: Token) {
      createBracketMath(token, this)
    },
    latexDelimitedMath(this: CompileContext, token: Token) {
      createInlineMath(token, this)
    },
    latexDirectMath(this: CompileContext, token: Token) {
      createDirectMath(token, this)
    },
    latexEnvironmentMath(this: CompileContext, token: Token) {
      createInlineMath(token, this)
    }
  },
  exit: {
    latexBracketMath(this: CompileContext, token: Token) {
      this.exit(token)
    },
    latexMathData(this: CompileContext, token: Token) {
      this.config.enter.data.call(this, token)
      this.config.exit.data.call(this, token)
    },
    latexDelimitedMath(this: CompileContext, token: Token) {
      exitInlineMath(token, this)
    },
    latexDirectMath(this: CompileContext, token: Token) {
      this.exit(token)
    },
    latexEnvironmentMath(this: CompileContext, token: Token) {
      exitInlineMath(token, this)
    }
  }
}

function getLatexMathKind(node: InlineMath): LatexMathKind | undefined {
  return node.data?.latexMathKind
}

function toPlainText(node: InlineMath): Text {
  const kind = getLatexMathKind(node)
  const value = kind === 'paren' ? `(${node.value})` : kind === 'bracket' ? `[${node.value}]` : node.value
  return { type: 'text', value, position: node.position }
}

function isInlineMath(node: unknown): node is InlineMath {
  return typeof node === 'object' && node !== null && 'type' in node && node.type === 'inlineMath' && 'value' in node
}

function demoteLinkMath(node: Link): void {
  const demote = (parent: Parent): void => {
    parent.children = parent.children.map((child) => {
      if (isInlineMath(child) && getLatexMathKind(child)) return toPlainText(child)
      if ('children' in child && Array.isArray(child.children)) demote(child as Parent)
      return child
    })
  }
  demote(node)
}

function isIndependentEnvironment(node: InlineMath, source: string): boolean {
  const offset = node.position?.start.offset
  if (offset === undefined) return false
  const lineStart = Math.max(source.lastIndexOf('\n', offset - 1), source.lastIndexOf('\r', offset - 1)) + 1
  return /^ {0,3}$/.test(source.slice(lineStart, offset))
}

function demoteEmbeddedEnvironments(tree: Root, source: string): void {
  visit(tree, 'inlineMath', (node, index, parent) => {
    if (
      getLatexMathKind(node) === 'environment' &&
      !isIndependentEnvironment(node, source) &&
      parent &&
      typeof index === 'number'
    ) {
      parent.children[index] = toPlainText(node)
    }
  })
}

function isDollarDisplayMath(node: InlineMath, source: string, paragraph: Paragraph): boolean {
  const start = node.position?.start
  const end = node.position?.end
  if (start?.offset === undefined || end?.offset === undefined) return false
  if (!source.startsWith('$$', start.offset)) return false
  // A bare $ inside single-line $$ is prose or unbalanced input, not a display formula.
  if (node.value.replace(/\\./g, '').includes('$')) return false
  if (start.line !== end.line) return false

  const [first, second] = paragraph.children
  const firstOffset = first?.position?.start.offset
  const startsParagraph =
    node === first ||
    (node === second &&
      first?.type === 'text' &&
      firstOffset !== undefined &&
      /^[\t ]*$/.test(source.slice(firstOffset, start.offset)))
  const hasDisplayCommand = hasUnescapedDisplayCommand(node.value)
  if (startsParagraph && hasDisplayCommand) return true
  if (!hasDisplayCommand && !/^[\t ]*(?:[\r\n]|$)/.test(source.slice(end.offset))) return false

  // The parser retains a literal quote marker in the preceding paragraph text.
  const previous = paragraph.children[paragraph.children.indexOf(node) - 1]
  if (previous?.type === 'text' && />[\t ]*$/.test(previous.value)) return false
  const paragraphStart = paragraph.position?.start
  const firstPrefix =
    paragraphStart?.offset === undefined
      ? ''
      : source.slice(paragraphStart.offset - paragraphStart.column + 1, paragraphStart.offset)
  const maxQuotes = firstPrefix.match(/>/g)?.length ?? 0
  const prefix = source.slice(start.offset - start.column + 1, start.offset)
  let quotes = 0
  // Accept indentation, blockquote markers within the paragraph's quote depth, and opening list or task markers.
  for (let index = 0; index < prefix.length;) {
    const char = prefix[index]
    if (char === ' ' || char === '\t') {
      index += 1
    } else if (char === '>' && quotes < maxQuotes) {
      quotes += 1
      index += 1
    } else {
      const marker = startsParagraph && /^(?:[-*+]|\d{1,9}[.)]|\[[\t xX]\])(?=[\t ])/.exec(prefix.slice(index))
      if (!marker) return false
      index += marker[0].length
    }
  }
  return true
}

function isDisplayLatexMath(node: InlineMath, source: string, paragraph: Paragraph): boolean {
  const kind = getLatexMathKind(node)
  return (
    kind === 'environment' ||
    (kind === 'bracket' && (node.value.includes('\n') || DISPLAY_COMMAND_PATTERN.test(node.value))) ||
    (kind === undefined && isDollarDisplayMath(node, source, paragraph))
  )
}

function createDisplayMath(node: InlineMath): Math {
  return {
    type: 'math',
    meta: null,
    value: node.value,
    data: {
      hName: 'pre',
      hChildren: [
        {
          type: 'element',
          tagName: 'code',
          properties: { className: ['language-math', 'math-display'] },
          children: [{ type: 'text', value: node.value }]
        }
      ]
    },
    position: node.position
  }
}

function createParagraph(children: PhrasingContent[]): Paragraph | undefined {
  if (children.length === 0) return undefined
  const first = children[0]
  const last = children[children.length - 1]
  return {
    type: 'paragraph',
    children,
    position: first.position && last.position ? { start: first.position.start, end: last.position.end } : undefined
  }
}

function splitDisplayMath(paragraph: Paragraph, source: string): RootContent[] {
  const result: RootContent[] = []
  let phrasing: PhrasingContent[] = []

  for (const child of paragraph.children) {
    if (child.type !== 'inlineMath' || !isDisplayLatexMath(child, source, paragraph)) {
      if (child.type === 'inlineMath') delete child.data?.latexMathKind
      phrasing.push(child)
      continue
    }

    const separatesDisplays =
      result.at(-1)?.type === 'math' &&
      phrasing.every((node) => node.type === 'break' || (node.type === 'text' && /^[\t \r\n]*$/.test(node.value)))
    if (!separatesDisplays) {
      const before = createParagraph(phrasing)
      if (before) result.push(before)
    }
    result.push(createDisplayMath(child))
    phrasing = []
  }

  const after = createParagraph(phrasing)
  if (after) result.push(after)
  return result
}

function promoteDisplayMath(tree: Root, source: string): void {
  visit(tree, 'paragraph', (node, index, parent) => {
    if (
      !parent ||
      typeof index !== 'number' ||
      !node.children.some((child) => child.type === 'inlineMath' && isDisplayLatexMath(child, source, node))
    ) {
      return
    }
    const replacements = splitDisplayMath(node, source)
    parent.children.splice(index, 1, ...replacements)
    return index + replacements.length
  })
}

// A lone `=`/`-` line inside an environment makes CommonMark read the preceding lines as a setext heading.
function repairSetextEnvironments(tree: Root, source: string): void {
  // Compute same-name balanced pairs once. Re-scanning the remaining source
  // for every unclosed heading would make malformed input quadratic.
  // Literal code, definitions, HTML, tables and quotes cannot close an outer
  // environment. Preorder ranges are ordered; SKIP keeps them disjoint.
  // Precompute line-prefix eligibility once, rather than scanning a long
  // line backwards again for each unmatched opener sharing a closer.
  const linePrefixIsWhitespace = new Uint8Array(source.length)
  let whitespaceOnly = true
  for (let offset = 0; offset < source.length; offset++) {
    linePrefixIsWhitespace[offset] = whitespaceOnly ? 1 : 0
    const char = source[offset]
    if (char === '\n' || char === '\r') whitespaceOnly = true
    else if (char !== ' ' && char !== '\t') whitespaceOnly = false
  }
  const excludedRanges: Array<{ start: number; end: number }> = []
  const containerRanges: Array<{ start: number; end: number }> = []
  visit(tree, (node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    const nodeType: string = node.type
    if (
      (nodeType === 'listItem' || nodeType === 'footnoteDefinition' || nodeType === 'defListDescription') &&
      start !== undefined &&
      end !== undefined
    )
      containerRanges.push({ start, end })
    if (
      node.type !== 'code' &&
      node.type !== 'inlineCode' &&
      node.type !== 'blockquote' &&
      node.type !== 'definition' &&
      node.type !== 'html' &&
      node.type !== 'table' &&
      nodeType !== 'defListTerm'
    )
      return undefined
    if (start !== undefined && end !== undefined) excludedRanges.push({ start, end })
    return SKIP
  })
  let excludedIndex = 0
  let containerIndex = 0
  const activeContainers: number[] = []
  const matchingEnds = new Map<number, number>()
  const openings = new Map<number, Map<string, number[]>>()
  const marker = /\\(begin|end)\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?)\}/y
  for (let cursor = 0; cursor < source.length; cursor++) {
    while (excludedIndex < excludedRanges.length && excludedRanges[excludedIndex].end <= cursor) excludedIndex++
    const excludedRange = excludedRanges[excludedIndex]
    if (excludedRange && cursor >= excludedRange.start) {
      cursor = excludedRange.end - 1
      continue
    }

    // TeX comments run through the physical line ending. Their marker text
    // must not close a real environment. Escaped percent signs are data.
    if (source[cursor] === '%') {
      while (cursor < source.length && source[cursor] !== '\n' && source[cursor] !== '\r') cursor++
      continue
    }
    if (source.charCodeAt(cursor) !== BACKSLASH) continue
    if (source[cursor + 1] === '%') {
      cursor++
      continue
    }
    if (source.charCodeAt(cursor + 1) === BACKSLASH) {
      cursor++
      continue
    }
    marker.lastIndex = cursor
    const match = marker.exec(source)
    if (!match || !ENVIRONMENT_NAMES.has(match[2])) continue
    // Consume each flow-container boundary once. Sibling and nested owners have
    // separate marker stacks, so a closer cannot escape its container.
    while (activeContainers.length && containerRanges[activeContainers[activeContainers.length - 1]].end <= cursor)
      activeContainers.pop()
    while (containerIndex < containerRanges.length && containerRanges[containerIndex].start <= cursor) {
      while (
        activeContainers.length &&
        containerRanges[activeContainers[activeContainers.length - 1]].end <= containerRanges[containerIndex].start
      )
        activeContainers.pop()
      if (containerRanges[containerIndex].end > cursor) activeContainers.push(containerIndex)
      containerIndex++
    }
    const owner = activeContainers.at(-1) ?? -1
    const ownerOpenings = openings.get(owner) ?? new Map<string, number[]>()
    openings.set(owner, ownerOpenings)
    const name = match[2]
    if (match[1] === 'begin') {
      const stack = ownerOpenings.get(name) ?? []
      stack.push(cursor)
      ownerOpenings.set(name, stack)
    } else {
      const start = ownerOpenings.get(name)?.pop()
      if (start !== undefined) matchingEnds.set(start, marker.lastIndex)
    }
    cursor = marker.lastIndex - 1
  }

  visit(tree, (parent) => {
    // A raw source slice still contains continuation-line container syntax
    // such as blockquote `>` prefixes. Skip that entire subtree rather
    // than passing those prefixes to KaTeX as mathematical operators.
    if (parent.type === 'blockquote') return SKIP
    if (!('children' in parent)) return undefined
    const children = parent.children as RootContent[]
    // A standalone closer still supports Markdown-looking formula bodies.
    // For an inline closer, unrelated structural siblings are stronger
    // evidence of prose than blank paragraph breaks alone.
    const structureCounts = [0]
    for (const child of children) {
      let structured = child.type !== 'paragraph'
      if (!structured) {
        visit(child, (descendant) => {
          if (descendant.type === 'link' || descendant.type === 'image') structured = true
        })
      }
      structureCounts.push(structureCounts[structureCounts.length - 1] + (structured ? 1 : 0))
    }
    const repaired: RootContent[] = []
    for (let i = 0; i < children.length; i++) {
      const node = children[i]
      const start = node.position?.start.offset
      const name =
        node.type === 'heading' && start !== undefined
          ? /^ {0,3}\\begin\{([^}\r\n]+)\}/.exec(source.slice(start, node.position?.end.offset))?.[1]
          : undefined
      const markerStart =
        start === undefined ? undefined : start + (source.slice(start, start + 3).match(/^ */)?.[0].length ?? 0)
      const closeEnd = markerStart === undefined ? undefined : matchingEnds.get(markerStart)
      if (!name || !ENVIRONMENT_NAMES.has(name) || closeEnd === undefined || start === undefined) {
        repaired.push(node)
        continue
      }
      // Child positions are ordered. Locate the first balanced closer's sibling
      // without scanning all later siblings again for nested heading candidates.
      let lo = i
      let hi = children.length
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2)
        const end = children[mid].position?.end.offset
        if (end !== undefined && end < closeEnd) lo = mid + 1
        else hi = mid
      }
      const endNode = children[lo]
      const end = endNode?.position?.end.offset
      if (end === undefined || end < closeEnd || source.slice(closeEnd, end).trim()) {
        // The first balanced closer has trailing prose: preserve the original
        // unsupported path instead of consuming unrelated Markdown later on.
        repaired.push(node)
        continue
      }
      // In or after unrelated structured siblings, an inline closing command may
      // be a prose mention. Preserve those siblings instead of swallowing them.
      const closerStart = closeEnd - `\\end{${name}}`.length
      if (structureCounts[lo + 1] > structureCounts[i + 1] && !linePrefixIsWhitespace[closerStart]) {
        repaired.push(node)
        continue
      }
      const raw = source.slice(start, closeEnd).trim()
      const position = { start: node.position!.start, end: endNode.position!.end }
      repaired.push(createDisplayMath({ type: 'inlineMath', value: raw, position }))
      i = lo
    }
    parent.children = repaired
    return undefined
  })
}

function repairMathMeta(tree: Root, source: string): void {
  visit(tree, 'math', (node) => {
    if (!/^\\(?:begin|tag)\b/.test(node.meta ?? '')) return
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return

    const raw = source.slice(start, end)
    const match = /^(\${2,})([^\r\n$]+)(\r\n|\n|\r)([\s\S]*[^\r\n])(?:\r\n|\n|\r)?\1[ \t]*$/.exec(raw)
    if (!match) return

    node.value = `${match[2]}${match[3]}${match[4]}`
    node.meta = null
    node.data = {
      hName: 'pre',
      hChildren: [
        {
          type: 'element',
          tagName: 'code',
          properties: { className: ['language-math', 'math-display'] },
          children: [{ type: 'text', value: node.value }]
        }
      ]
    }
  })
}

export const remarkLatexMath: Plugin<[], Root> = function remarkLatexMath() {
  const data = this.data()
  const micromarkExtensions = data.micromarkExtensions || (data.micromarkExtensions = [])
  const fromMarkdownExtensions = data.fromMarkdownExtensions || (data.fromMarkdownExtensions = [])
  micromarkExtensions.push(latexMathSyntax)
  fromMarkdownExtensions.push(latexMathFromMarkdown)

  return (tree, file) => {
    const source = String(file)
    visit(tree, 'link', demoteLinkMath)
    repairSetextEnvironments(tree, source)
    demoteEmbeddedEnvironments(tree, source)
    promoteDisplayMath(tree, source)
    repairMathMeta(tree, source)
  }
}
