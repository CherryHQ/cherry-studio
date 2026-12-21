/**
 * PROTOTYPE (eurfelux/gen-ui-state-prototype): a tiny JavaScript-expression subset for `render_ui` state.
 * It parses into an AST and evaluates against a plain scope, so model text never runs as code.
 */

type Node =
  | { kind: 'literal'; value: unknown }
  | { kind: 'name'; name: string }
  | { kind: 'member'; object: Node; property: Node }
  | { kind: 'call'; name: string; args: Node[] }
  | { kind: 'unary'; op: string; operand: Node }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'conditional'; test: Node; then: Node; otherwise: Node }

export class GenUiExpressionError extends Error {}

type Token = { type: 'number' | 'string' | 'name' | 'punct'; value: string }

const PUNCTUATORS = [
  '===',
  '!==',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '!',
  '?',
  ':',
  '(',
  ')',
  '[',
  ']',
  '.',
  ','
]

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (/\s/.test(char)) {
      index++
      continue
    }
    const number = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(source.slice(index))
    if (number) {
      tokens.push({ type: 'number', value: number[0] })
      index += number[0].length
      continue
    }
    if (char === '"' || char === "'") {
      let end = index + 1
      let value = ''
      while (end < source.length && source[end] !== char) {
        if (source[end] === '\\' && end + 1 < source.length) end++
        value += source[end]
        end++
      }
      if (end >= source.length) throw new GenUiExpressionError('Unterminated string')
      tokens.push({ type: 'string', value })
      index = end + 1
      continue
    }
    const name = /^[A-Za-z_$][\w$]*/.exec(source.slice(index))
    if (name) {
      tokens.push({ type: 'name', value: name[0] })
      index += name[0].length
      continue
    }
    const punct = PUNCTUATORS.find((candidate) => source.startsWith(candidate, index))
    if (!punct) throw new GenUiExpressionError(`Unexpected "${char}"`)
    tokens.push({ type: 'punct', value: punct })
    index += punct.length
  }
  return tokens
}

const BINARY_PRECEDENCE: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '==': 3,
  '!=': 3,
  '===': 3,
  '!==': 3,
  '<': 4,
  '<=': 4,
  '>': 4,
  '>=': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
  '%': 6
}

/** Parses an expression; throws GenUiExpressionError on anything outside the subset. */
export function parseGenUiExpression(source: string): Node {
  const tokens = tokenize(source)
  let position = 0
  const peek = () => tokens[position]
  const isPunct = (value: string) => peek()?.type === 'punct' && peek()?.value === value
  const expect = (value: string) => {
    if (!isPunct(value)) throw new GenUiExpressionError(`Expected "${value}"`)
    position++
  }

  const primary = (): Node => {
    const token = tokens[position++]
    if (!token) throw new GenUiExpressionError('Unexpected end')
    if (token.type === 'number') return { kind: 'literal', value: Number(token.value) }
    if (token.type === 'string') return { kind: 'literal', value: token.value }
    if (token.type === 'name') {
      if (token.value === 'true') return { kind: 'literal', value: true }
      if (token.value === 'false') return { kind: 'literal', value: false }
      if (token.value === 'null') return { kind: 'literal', value: null }
      if (isPunct('(')) {
        position++
        const args: Node[] = []
        while (!isPunct(')')) {
          args.push(conditional())
          if (!isPunct(')')) expect(',')
        }
        position++
        return { kind: 'call', name: token.value, args }
      }
      return { kind: 'name', name: token.value }
    }
    if (token.value === '(') {
      const inner = conditional()
      expect(')')
      return inner
    }
    throw new GenUiExpressionError(`Unexpected "${token.value}"`)
  }

  const postfix = (): Node => {
    let node = primary()
    for (;;) {
      if (isPunct('.')) {
        position++
        const property = tokens[position++]
        if (property?.type !== 'name') throw new GenUiExpressionError('Expected a property name')
        node = { kind: 'member', object: node, property: { kind: 'literal', value: property.value } }
      } else if (isPunct('[')) {
        position++
        const property = conditional()
        expect(']')
        node = { kind: 'member', object: node, property }
      } else {
        return node
      }
    }
  }

  const unary = (): Node => {
    if (isPunct('!') || isPunct('-') || isPunct('+')) {
      const op = tokens[position++].value
      return { kind: 'unary', op, operand: unary() }
    }
    return postfix()
  }

  const binary = (minPrecedence: number): Node => {
    let left = unary()
    for (;;) {
      const token = peek()
      const precedence = token?.type === 'punct' ? BINARY_PRECEDENCE[token.value] : undefined
      if (precedence === undefined || precedence < minPrecedence) return left
      position++
      const right = binary(precedence + 1)
      left = { kind: 'binary', op: token.value, left, right }
    }
  }

  const conditional = (): Node => {
    const test = binary(1)
    if (!isPunct('?')) return test
    position++
    const then = conditional()
    expect(':')
    return { kind: 'conditional', test, then, otherwise: conditional() }
  }

  const node = conditional()
  if (position < tokens.length) throw new GenUiExpressionError(`Unexpected "${tokens[position].value}"`)
  return node
}

const toNumber = (value: unknown) => {
  const number = Number(value)
  if (Number.isNaN(number)) throw new GenUiExpressionError(`Not a number: ${JSON.stringify(value)}`)
  return number
}

const FUNCTIONS: Record<string, (...args: unknown[]) => unknown> = {
  round: (value, digits = 0) => {
    const factor = 10 ** toNumber(digits)
    return Math.round(toNumber(value) * factor) / factor
  },
  floor: (value) => Math.floor(toNumber(value)),
  ceil: (value) => Math.ceil(toNumber(value)),
  abs: (value) => Math.abs(toNumber(value)),
  sqrt: (value) => Math.sqrt(toNumber(value)),
  pow: (base, exponent) => toNumber(base) ** toNumber(exponent),
  min: (...values) => Math.min(...values.flat().map(toNumber)),
  max: (...values) => Math.max(...values.flat().map(toNumber)),
  sum: (values) =>
    (Array.isArray(values) ? values : [values]).reduce<number>((total, item) => total + toNumber(item), 0),
  fixed: (value, digits = 0) => toNumber(value).toFixed(toNumber(digits)),
  join: (values, separator = ', ') => (Array.isArray(values) ? values.join(String(separator)) : String(values ?? ''))
}

export type GenUiScope = Readonly<Record<string, unknown>>

function evaluate(node: Node, scope: GenUiScope): unknown {
  switch (node.kind) {
    case 'literal':
      return node.value
    case 'name':
      if (!Object.hasOwn(scope, node.name)) throw new GenUiExpressionError(`Unknown name "${node.name}"`)
      return scope[node.name]
    case 'member': {
      const object = evaluate(node.object, scope)
      const property = evaluate(node.property, scope)
      if ((Array.isArray(object) || typeof object === 'string') && property === 'length') return object.length
      if (typeof object !== 'object' || object === null) {
        throw new GenUiExpressionError(`Cannot read ${JSON.stringify(property)} of ${JSON.stringify(object)}`)
      }
      const key = String(property)
      return Object.hasOwn(object, key) ? (object as Record<string, unknown>)[key] : undefined
    }
    case 'call': {
      if (!Object.hasOwn(FUNCTIONS, node.name)) throw new GenUiExpressionError(`Unknown function "${node.name}"`)
      return FUNCTIONS[node.name](...node.args.map((arg) => evaluate(arg, scope)))
    }
    case 'unary': {
      const operand = evaluate(node.operand, scope)
      if (node.op === '!') return !operand
      return node.op === '-' ? -toNumber(operand) : toNumber(operand)
    }
    case 'binary': {
      if (node.op === '&&') return evaluate(node.left, scope) && evaluate(node.right, scope)
      if (node.op === '||') return evaluate(node.left, scope) || evaluate(node.right, scope)
      const left = evaluate(node.left, scope)
      const right = evaluate(node.right, scope)
      switch (node.op) {
        case '==':
        case '===':
          return left === right
        case '!=':
        case '!==':
          return left !== right
        case '+':
          return typeof left === 'string' || typeof right === 'string'
            ? `${format(left)}${format(right)}`
            : toNumber(left) + toNumber(right)
        case '-':
          return toNumber(left) - toNumber(right)
        case '*':
          return toNumber(left) * toNumber(right)
        case '/':
          return toNumber(left) / toNumber(right)
        case '%':
          return toNumber(left) % toNumber(right)
        case '<':
          return toNumber(left) < toNumber(right)
        case '<=':
          return toNumber(left) <= toNumber(right)
        case '>':
          return toNumber(left) > toNumber(right)
        case '>=':
          return toNumber(left) >= toNumber(right)
      }
      throw new GenUiExpressionError(`Unknown operator "${node.op}"`)
    }
    case 'conditional':
      return evaluate(node.test, scope) ? evaluate(node.then, scope) : evaluate(node.otherwise, scope)
  }
}

export function evaluateGenUiExpression(source: string, scope: GenUiScope): unknown {
  return evaluate(parseGenUiExpression(source), scope)
}

/** Root state names an expression reads; function names and property names are not included. */
export function genUiExpressionNames(source: string): string[] {
  const names = new Set<string>()
  const walk = (node: Node): void => {
    if (node.kind === 'name') names.add(node.name)
    else if (node.kind === 'member') {
      walk(node.object)
      walk(node.property)
    } else if (node.kind === 'call') node.args.forEach(walk)
    else if (node.kind === 'unary') walk(node.operand)
    else if (node.kind === 'binary') {
      walk(node.left)
      walk(node.right)
    } else if (node.kind === 'conditional') {
      walk(node.test)
      walk(node.then)
      walk(node.otherwise)
    }
  }
  walk(parseGenUiExpression(source))
  return [...names]
}

/** How an interpolated value reads in text; float noise such as 0.30000000000000004 is rounded away. */
export function format(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6)
  if (Array.isArray(value)) return value.map(format).join(', ')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export const GEN_UI_INTERPOLATION = /\{([^{}]+)\}/g
const WHOLE = /^\{([^{}]+)\}$/

/**
 * Resolves `{expression}` inside a string. A string that is one whole expression yields the value itself,
 * so a number prop can be computed. An expression that fails stays as written.
 */
export function interpolateGenUiString(text: string, scope: GenUiScope, { streaming = false } = {}): unknown {
  const whole = WHOLE.exec(text)
  if (whole) {
    try {
      return evaluateGenUiExpression(whole[1], scope)
    } catch {
      return text
    }
  }
  // A brace the model has not closed yet would flash as literal text.
  const open = streaming ? text.lastIndexOf('{') : -1
  const complete = open > text.lastIndexOf('}') ? text.slice(0, open) : text
  return complete.replace(GEN_UI_INTERPOLATION, (placeholder, source: string) => {
    try {
      return format(evaluateGenUiExpression(source, scope))
    } catch {
      return placeholder
    }
  })
}
