import type { Node } from '@vscode/tree-sitter-wasm'

import { type CommandDialect, createCommandParser, initializeCommandParser } from '@main/ai/utils/shellGrammar'

export { type CommandDialect, initializeCommandParser }

export interface CommandRange {
  start: number
  end: number
  source: number
}
export interface CommandWord {
  raw: string
  value?: string
  quoted: boolean
  range: CommandRange
}
export interface ExecutableCommand {
  id: number
  dialect: CommandDialect
  raw: string
  range: CommandRange
  pipeline: string
  pipelines?: string[]
  words: CommandWord[]
  controls: string[]
  /** Enclosing constructs that decide whether and where the command runs, outermost first. */
  blocks?: CommandBlock[]
  substitutions: string[]
  assignments?: CommandWord[]
  functionSource?: string
}
export interface CommandRedirection {
  raw: string
  range: CommandRange
  target?: CommandWord
  operator: string
  pipeline: string
  pipelines?: string[]
  owner?: number
  ownerRange?: CommandRange
  /** Where the redirected command starts; the shell opens the target before running it. */
  opensAt?: number
  /** Enclosing constructs of the redirected command. */
  blocks?: CommandBlock[]
}
export interface CommandHeredoc {
  owner?: number
  ownerRange?: CommandRange
  delimiter: string
  body: string
  quoted: boolean
  stripTabs: boolean
  line: string
  pipeline: string
  pipelines?: string[]
  range: CommandRange
}
/** A construct around a command: a grammar node type, `&&`, `||`, `pipeline` or `background`. */
export interface CommandBlock {
  type: string
  start: number
  /** For `&&` and `||`, where the left operand starts; it ends at `start`. */
  left?: number
}
/** A Bash variable assignment or `for` loop variable; `range` of a loop covers its body. */
export interface CommandVariable {
  name: string
  /** Undefined when the assigned value is not a plain list of words. */
  values?: CommandWord[]
  loop: boolean
  blocks: CommandBlock[]
  range: CommandRange
}
export interface CommandAnalysis {
  hasPowerShellAssignment?: boolean
  sources: { text: string; dialect?: CommandDialect; origin?: CommandRange }[]
  commands: ExecutableCommand[]
  assignments: CommandWord[]
  variables?: CommandVariable[]
  redirections: CommandRedirection[]
  heredocs: CommandHeredoc[]
  diagnostics: { reason: string; range: CommandRange }[]
}

const BLOCK_TYPES = new Set([
  ...['if_statement', 'case_statement', 'switch_statement', 'try_statement', 'trap_statement', 'negated_command'],
  ...['while_statement', 'do_statement', 'for_statement', 'c_style_for_statement', 'foreach_statement'],
  ...['function_definition', 'function_statement', 'script_block'],
  ...['subshell', 'command_substitution', 'process_substitution']
])
/** The Bash grammar reads a compound command after `!`, `time` or `coproc` as commands with these names. */
const RESERVED_WORDS = new Set([
  ...['{', '}', 'if', 'then', 'elif', 'else', 'fi', 'case', 'esac', 'function', 'coproc'],
  ...['for', 'select', 'while', 'until', 'do', 'done']
])
const MAX_INPUT = 65_536
const MAX_NODES = 10_000
const MAX_TREE_DEPTH = 128
export const MAX_COMMAND_NESTING = 8

function children(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null)
}

function descendants(node: Node, predicate: (candidate: Node) => boolean): Node[] {
  const result: Node[] = []
  const pending = [node]
  let visited = 0
  while (pending.length && visited++ < MAX_NODES) {
    const current = pending.pop()!
    if (predicate(current)) result.push(current)
    pending.push(...children(current))
  }
  return result
}

function isBashQuotedNode(node: Node): boolean {
  if (/^(?:raw_string|string|ansi_c_string|translated_string)$/.test(node.type)) return true
  const raw = node.text
  return (
    (raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"')) || raw.startsWith("$'")
  )
}

function collectBashWordParts(node: Node, out: Node[]): void {
  if (node.type === 'concatenation') {
    for (const child of children(node)) collectBashWordParts(child, out)
    return
  }
  out.push(node)
}

function hasBashUnescapedGlob(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '*' || text[i] === '?' || text[i] === '[') return true
  }
  return false
}

// Active Bash brace expansion (`{a,b}`, `{1..5}`, `{a..z}`) runs on unquoted braces even in mixed-quoted words.
function hasBashBraceExpansion(node: Node): boolean {
  const parts: Node[] = []
  collectBashWordParts(node, parts)
  const openBraces: boolean[] = []
  for (const part of parts) {
    if (part.type === 'brace_expression') return true
    if (isBashQuotedNode(part)) continue
    const text = part.text
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === '{') {
        openBraces.push(false)
      } else if (ch === '}') {
        if (openBraces.pop()) return true
      } else if (openBraces.length > 0) {
        if (ch === ',') {
          openBraces[openBraces.length - 1] = true
        } else if (ch === '.' && text[i + 1] === '.') {
          openBraces[openBraces.length - 1] = true
          i++
        }
      }
    }
  }
  return false
}

function decodeWord(node: Node, dialect: CommandDialect, source: number): CommandWord {
  // The PowerShell grammar leaves the comma of `a,b` at the start of the second word.
  const raw = dialect === 'powershell' ? node.text.replace(/^,(?=.)/, '') : node.text
  const range = { start: node.startIndex, end: node.endIndex, source }
  const dynamic =
    descendants(node, (part) =>
      /^(?:variable|expansion|simple_expansion|command_substitution|process_substitution|arithmetic_expansion|sub_expression|member_access|invokation_expression)$/.test(
        part.type
      )
    ).length > 0
  if (dialect === 'bash' && node.type === 'concatenation') {
    const parts = children(node).map((child) => decodeWord(child, dialect, source))
    const quoted = parts.length > 0 && parts.every((part) => part.quoted)
    if (dynamic || hasBashBraceExpansion(node) || parts.some((part) => part.value === undefined)) {
      return { raw, quoted, range }
    }
    return { raw, value: parts.map((part) => part.value!).join(''), quoted, range }
  }
  const quoted = dialect === 'bash' ? isBashQuotedNode(node) : /^['"]/.test(raw) || raw.startsWith("$'")
  if (
    (dialect === 'powershell' && (raw.match(/`+$/)?.[0].length ?? 0) % 2 === 1) ||
    dynamic ||
    (dialect === 'bash' && (hasBashBraceExpansion(node) || (!quoted && hasBashUnescapedGlob(raw))))
  )
    return { raw, quoted, range }
  let value = raw
  if (dialect === 'powershell') {
    if (raw.startsWith("'") && raw.endsWith("'")) value = raw.slice(1, -1).replace(/''/g, "'")
    else {
      if (raw.startsWith('"') && raw.endsWith('"')) value = raw.slice(1, -1)
      value = value
        .replace(/`\r?\n/g, '')
        .replace(/`(.)/gs, (_, char: string) => ({ n: '\n', r: '\r', t: '\t' })[char] ?? char)
    }
  } else if (raw.startsWith("'") && raw.endsWith("'")) value = raw.slice(1, -1)
  else if (raw.startsWith('"') && raw.endsWith('"'))
    value = raw
      .slice(1, -1)
      .replace(/\\\n/g, '')
      .replace(/\\([$`"\\])/g, '$1')
  else if (raw.startsWith("$'")) {
    value = raw
      .slice(2, -1)
      .replace(
        /\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|c.|[abefnrtv'"\\\n])/g,
        (_, escape: string) => {
          if (/^[xuU]/.test(escape)) {
            const code = Number.parseInt(escape.slice(1), 16)
            return code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd'
          }
          if (/^[0-7]/.test(escape)) return String.fromCharCode(Number.parseInt(escape, 8) % 256)
          if (escape.startsWith('c')) return String.fromCharCode(escape.charCodeAt(1) & 31)
          return (
            { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\n': '' }[escape] ?? escape
          )
        }
      )
  } else value = raw.replace(/\\\r?\n/g, '').replace(/\\(.)/gs, '$1')
  return { raw, value, quoted, range }
}

/**
 * The command a redirection belongs to. The Bash grammar attaches `cd dir && ls > file` to the whole list,
 * but the shell applies it to the last command only.
 */
function redirectedCommand(redirect: Node, blocks: CommandBlock[]): { opensAt: number; blocks: CommandBlock[] } {
  const parent = redirect.parent?.type === 'heredoc_redirect' ? redirect.parent.parent : redirect.parent
  if (parent?.type === 'command_elements') return { opensAt: parent.parent?.startIndex ?? parent.startIndex, blocks }
  let target = parent?.type === 'redirected_statement' ? parent.childForFieldName('body') : parent
  let opensAt = redirect.startIndex
  while (target && target.type !== 'program') {
    const { type, startIndex: start } = target
    opensAt = start
    const members = target.children.filter((child): child is Node => child !== null)
    const last = children(target).at(-1)
    if (type === 'redirected_statement') {
      target = target.childForFieldName('body')
      continue
    }
    if (!last || !['list', 'pipeline', 'negated_command'].includes(type)) break
    const operator = members.findLast((child) => !child.isNamed && ['&&', '||'].includes(child.text))
    if (type === 'list' && operator)
      blocks = [...blocks, { type: operator.text, start: operator.startIndex, left: start }]
    if (type === 'pipeline') blocks = [...blocks, { type, start: last.startIndex }]
    if (type === 'negated_command') blocks = [...blocks, { type, start }]
    target = last
  }
  return { opensAt, blocks }
}

/** The PowerShell grammar reads `>file`, without a space, as part of an argument. */
function attachedRedirection(
  node: Node,
  source: number
): { argument?: CommandWord; operator: string; target: CommandWord } | undefined {
  const match = node.type === 'generic_token' && /^([^"'>]*?)([*1-6]?>>?)(?!&)([^>]+)$/.exec(node.text)
  if (!match) return undefined
  const [, argument, operator, file] = match
  const range = { start: node.startIndex, end: node.endIndex, source }
  const word = (raw: string): CommandWord => ({
    raw,
    ...(/[$`"']/.test(raw) ? {} : { value: raw }),
    quoted: false,
    range
  })
  return { ...(argument ? { argument: word(argument) } : {}), operator, target: word(file) }
}

function decodeAssignment(node: Node, dialect: CommandDialect, source: number): CommandWord {
  const word = decodeWord(node, dialect, source)
  const name = node.childForFieldName('name')
  const valueNode = node.childForFieldName('value')
  if (!name || !valueNode) return word
  const { value, quoted } = decodeWord(valueNode, dialect, source)
  return { ...word, quoted, value: value === undefined ? undefined : `${name.text}=${value}` }
}

function decodeBashAssignmentWords(node: Node, source: number): CommandWord[] {
  const valueNode = node.childForFieldName('value')
  if (valueNode?.type === 'array') {
    return children(valueNode).map((element) => decodeWord(element, 'bash', source))
  }
  return [decodeAssignment(node, 'bash', source)]
}

function decodePowerShellAssignmentValues(node: Node, source: number): CommandWord[] {
  const valueNode = node.childForFieldName('value')
  if (!valueNode) return []
  const words: CommandWord[] = []
  const pending = [valueNode]
  let visited = 0
  while (pending.length && visited++ < MAX_NODES) {
    const current = pending.pop()!
    if (current.type === 'command' || current.type === 'assignment_expression') continue
    if (current.type === 'string_literal') {
      words.push(decodeWord(current, 'powershell', source))
      continue
    }
    const next = children(current)
    for (let index = next.length - 1; index >= 0; index--) pending.push(next[index])
  }
  return words
}

/** Variables that a PowerShell construct sets; only a plain string has a known value. */
function powerShellVariables(node: Node, blocks: CommandBlock[], source: number): CommandVariable[] {
  const loop = node.type === 'foreach_statement'
  if (!loop && !['assignment_expression', 'script_parameter', 'function_parameter_declaration'].includes(node.type))
    return []
  const [target, , value] = node.children.filter((child): child is Node => child !== null)
  const targets = loop
    ? children(node)
        .filter(({ type }) => type === 'variable')
        .slice(0, 1)
    : [target ?? node]
  const [text] = value ? descendants(value, ({ type }) => type === 'string_literal') : []
  const plain =
    node.type === 'assignment_expression' && /^[^=]*[^+\-*/%?=]=/.test(node.text) && text?.text === value.text
  return targets
    .flatMap((part) => descendants(part, ({ type }) => type === 'variable'))
    .map((variable) => ({
      name: variable.text.replace(/[${}]/g, '').replace(/^(?:global|local|private|script):/i, ''),
      ...(plain && variable.text === target?.text ? { values: [decodeWord(text, 'powershell', source)] } : {}),
      loop,
      blocks,
      range: { start: node.startIndex, end: node.endIndex, source }
    }))
}

// The PowerShell grammar reports the comma of `a,b` as a missing argument separator, which is valid input.
function hasPowerShellSyntaxError(node: Node): boolean {
  if (node.isError) return true
  if (node.isMissing) return node.type !== ' ' || node.parent?.type !== 'command_argument_sep'
  return node.hasError && node.children.some((child) => child !== null && hasPowerShellSyntaxError(child))
}

function isSplitHerestringPrefix(node: Node, dialect: CommandDialect): boolean {
  if (dialect !== 'bash' || node.type !== 'ERROR' || node.text !== '<<') return false
  const next = node.nextSibling
  if (!next || next.type !== 'file_redirect' || next.startIndex !== node.endIndex) return false
  const nextOperator = next.children
    .filter((child): child is Node => child !== null)
    .find((child) => !child.isNamed)?.text
  return nextOperator === '<'
}

/** Parses syntax without executing input. Call initializeCommandParser before the synchronous bridge. */
export function parseCommandSyntax(text: string, dialect: CommandDialect, source = 0): CommandAnalysis {
  const result: CommandAnalysis = {
    sources: [{ text, dialect }],
    commands: [],
    assignments: [],
    variables: [],
    redirections: [],
    heredocs: [],
    diagnostics: []
  }
  const range = (node: Node): CommandRange => ({ start: node.startIndex, end: node.endIndex, source })
  const diagnostic = (reason: string, at: CommandRange) => result.diagnostics.push({ reason, range: at })
  if (text.length > MAX_INPUT) {
    diagnostic('input-limit', { start: 0, end: text.length, source })
  }
  const parser = createCommandParser(dialect)
  const deadline = performance.now() + 200
  const tree = parser.parse(text.slice(0, MAX_INPUT), undefined, {
    progressCallback: () => performance.now() > deadline
  })
  if (!tree) {
    parser.delete()
    diagnostic('parse-limit', { start: 0, end: text.length, source })
    return result
  }
  let nodes = 0
  try {
    const walk = (
      node: Node,
      pipeline: string,
      pipelines: string[],
      controls: string[],
      depth: number,
      functionSource?: string,
      heredocPipeline = false,
      blocks: CommandBlock[] = []
    ) => {
      if (++nodes > MAX_NODES || depth > MAX_TREE_DEPTH) {
        if (!result.diagnostics.some(({ reason }) => reason === 'node-limit')) diagnostic('node-limit', range(node))
        return
      }
      if (node.type === 'function_definition') functionSource = node.text
      if (node.type === 'heredoc_redirect') heredocPipeline = true
      if (node.type === 'command_substitution' || node.type === 'process_substitution') {
        pipeline = `${source}:root`
        pipelines = []
        controls = [...controls, node.type]
        heredocPipeline = false
      }
      if (BLOCK_TYPES.has(node.type)) blocks = [...blocks, { type: node.type, start: node.startIndex }]
      if ((node.isError || node.isMissing) && !isSplitHerestringPrefix(node, dialect))
        diagnostic('syntax-error', range(node))
      if ((node.type === 'pipeline' || node.type === 'pipeline_chain') && !heredocPipeline) {
        pipeline = `${source}:${node.startIndex}`
        pipelines = [...pipelines, pipeline]
      }
      if (pipeline === `${source}:root` && (node.type === 'command' || node.type === 'redirected_statement')) {
        pipeline = `${source}:statement:${node.startIndex}`
        pipelines = [pipeline]
      }
      if (node.type === 'list')
        controls = [
          ...controls,
          ...node.children
            .filter((part) => part && !part.isNamed && ['&&', '||'].includes(part.text))
            .map((part) => part!.text)
        ]
      if (
        /^(?:list|if_statement|while_statement|for_statement|function_definition|subshell|compound_statement|try_statement|script_block)$/.test(
          node.type
        )
      )
        controls = [...controls, node.type]
      const commandError =
        node.type === 'command' && (dialect === 'powershell' ? hasPowerShellSyntaxError(node) : node.hasError)
      if (node.type === 'command' && !commandError && (text.length <= MAX_INPUT || node.endIndex < MAX_INPUT)) {
        const name = node.childForFieldName(dialect === 'bash' ? 'name' : 'command_name')
        const elements = node.childForFieldName('command_elements')
        const arguments_ =
          dialect === 'bash'
            ? node.childrenForFieldName('argument').filter((child): child is Node => child !== null)
            : (elements?.namedChildren
                .filter((child): child is Node => child !== null)
                .filter((child) => !['command_argument_sep', 'redirection'].includes(child.type))
                .flatMap((child) => (child.type === 'array_literal_expression' ? children(child) : [child])) ?? [])
        if (name) {
          const words = [name, ...arguments_].flatMap((part) => {
            const attached = dialect === 'powershell' ? attachedRedirection(part, source) : undefined
            if (!attached) return [decodeWord(part, dialect, source)]
            result.redirections.push({
              raw: part.text,
              range: range(part),
              operator: attached.operator,
              target: attached.target,
              pipeline,
              pipelines: [...pipelines],
              owner: node.startIndex,
              ownerRange: range(node),
              opensAt: node.startIndex,
              blocks
            })
            return attached.argument ? [attached.argument] : []
          })
          if (dialect === 'bash' && RESERVED_WORDS.has(words[0].raw)) diagnostic('syntax-error', words[0].range)
          if (words[0].value === undefined) diagnostic('dynamic-executable', words[0].range)
          result.commands.push({
            id: result.commands.length,
            dialect,
            raw: node.text,
            range: range(node),
            pipeline,
            pipelines: [...pipelines],
            words,
            controls,
            blocks,
            assignments: children(node)
              .filter((part) => part.type === 'variable_assignment')
              .map((part) => decodeAssignment(part, dialect, source)),
            ...(functionSource ? { functionSource } : {}),
            substitutions: descendants(node, (part) => part.type === 'command_substitution').map((part) =>
              part.text.startsWith('$(') ? part.text.slice(2, -1) : part.text.slice(1, -1)
            )
          })
        } else diagnostic('unsupported-command', range(node))
      }
      if (node.type === 'file_redirect' || node.type === 'redirection' || node.type === 'herestring_redirect') {
        const owner = node.parent?.childForFieldName('body')
        const redirectPipeline = owner?.type === 'pipeline' ? `${source}:${owner.startIndex}` : pipeline
        const redirectPipelines =
          owner?.type === 'pipeline'
            ? [...pipelines, redirectPipeline]
            : pipelines.length
              ? [...pipelines]
              : [redirectPipeline]
        let ownerNode =
          node.parent?.type === 'redirected_statement'
            ? owner
            : node.parent?.type === 'command'
              ? node.parent
              : node.parent?.type === 'command_elements' && node.parent.parent?.type === 'command'
                ? node.parent.parent
                : null
        while (ownerNode?.type === 'pipeline' || ownerNode?.type === 'redirected_statement') {
          ownerNode =
            ownerNode.type === 'pipeline' ? (children(ownerNode).at(-1) ?? null) : ownerNode.childForFieldName('body')
        }
        const file = node.childForFieldName('destination') ?? children(node).at(-1)
        // PowerShell keeps the space before the name in this node.
        const destination = file?.type === 'redirected_file_name' ? children(file).at(-1) : file
        const rawOperator =
          node.children.filter((child): child is Node => child !== null).find((child) => !child.isNamed)?.text ??
          node.text.split(/\s/)[0]
        const splitPrefix =
          dialect === 'bash' &&
          node.type === 'file_redirect' &&
          rawOperator === '<' &&
          node.previousSibling?.type === 'ERROR' &&
          node.previousSibling.text === '<<' &&
          node.previousSibling.endIndex === node.startIndex
            ? node.previousSibling
            : undefined
        const operator = splitPrefix ? '<<<' : rawOperator
        result.redirections.push({
          raw: splitPrefix ? `${splitPrefix.text}${node.text}` : node.text,
          range: splitPrefix ? { start: splitPrefix.startIndex, end: node.endIndex, source } : range(node),
          operator,
          pipeline: redirectPipeline,
          pipelines: redirectPipelines,
          ...(ownerNode?.type === 'command' ? { owner: ownerNode.startIndex } : {}),
          ...(ownerNode ? { ownerRange: range(ownerNode) } : {}),
          ...(destination ? { target: decodeWord(destination, dialect, source) } : {}),
          ...redirectedCommand(node, blocks)
        })
      }
      if (node.type === 'heredoc_redirect') {
        const owner = node.parent?.childForFieldName('body')
        const redirectPipeline = owner?.type === 'pipeline' ? `${source}:${owner.startIndex}` : pipeline
        const redirectPipelines =
          owner?.type === 'pipeline'
            ? [...pipelines, redirectPipeline]
            : pipelines.length
              ? [...pipelines]
              : [redirectPipeline]
        let ownerNode = owner
        while (ownerNode?.type === 'pipeline' || ownerNode?.type === 'redirected_statement') {
          ownerNode =
            ownerNode.type === 'pipeline' ? (children(ownerNode).at(-1) ?? null) : ownerNode.childForFieldName('body')
        }
        const start = children(node).find((child) => child.type === 'heredoc_start')
        const body = children(node).find((child) => child.type === 'heredoc_body')
        if (start && body) {
          const lineStart = text.lastIndexOf('\n', node.startIndex) + 1
          const lineEnd = text.indexOf('\n', node.startIndex)
          result.heredocs.push({
            ...(ownerNode?.type === 'command' ? { owner: ownerNode.startIndex } : {}),
            ...(ownerNode ? { ownerRange: range(ownerNode) } : {}),
            delimiter: start.text.replace(/['"\\]/g, ''),
            body: body.text,
            quoted: /['"\\]/.test(start.text),
            stripTabs: node.text.startsWith('<<-'),
            line: text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd),
            range: range(node),
            pipeline: redirectPipeline,
            pipelines: redirectPipelines
          })
        }
      }
      if (
        dialect === 'bash' &&
        node.type === 'variable_assignment' &&
        node.parent?.type !== 'command' &&
        !node.hasError &&
        (text.length <= MAX_INPUT || node.endIndex < MAX_INPUT)
      ) {
        result.assignments.push(...decodeBashAssignmentWords(node, source))
      }
      if (dialect === 'bash' && /^(?:variable_assignment|for_statement)$/.test(node.type)) {
        const loop = node.type === 'for_statement'
        const name = node.childForFieldName(loop ? 'variable' : 'name')
        const values = node.childrenForFieldName('value').filter((child): child is Node => child !== null)
        const plain = !node.hasError && !/^\w+\+=/.test(node.text) && values.every(({ type }) => type !== 'array')
        if (name && node.parent?.type !== 'command')
          result.variables?.push({
            name: name.text,
            ...(plain ? { values: values.map((value) => decodeWord(value, dialect, source)) } : {}),
            loop,
            blocks,
            range: range(node)
          })
      }
      if (dialect === 'powershell') result.variables?.push(...powerShellVariables(node, blocks, source))
      if (dialect === 'powershell' && node.type === 'assignment_expression') {
        result.hasPowerShellAssignment = true
        if (!node.hasError && (text.length <= MAX_INPUT || node.endIndex < MAX_INPUT)) {
          result.assignments.push(...decodePowerShellAssignmentValues(node, source))
        }
      }
      if (dialect === 'powershell' && node.type === 'invokation_expression')
        diagnostic('dynamic-executable-input', range(node))
      const members = node.children.filter((child): child is Node => child !== null)
      const piped = members.some(({ isNamed, type }) => !isNamed && (type === '|' || type === '|&'))
      let operator: CommandBlock[] = []
      for (const [index, child] of members.entries()) {
        if ((!child.isNamed || child.type === 'pipeline_chain_tail') && ['&&', '||'].includes(child.text))
          operator = [{ type: child.text, start: child.startIndex, left: node.startIndex }]
        if (!child.isNamed) continue
        const own = [...blocks, ...operator]
        if (piped) own.push({ type: 'pipeline', start: child.startIndex })
        if (dialect === 'bash' && members[index + 1]?.type === '&')
          own.push({ type: 'background', start: child.startIndex })
        walk(child, pipeline, pipelines, controls, depth + 1, functionSource, heredocPipeline, own)
      }
    }
    walk(tree.rootNode, `${source}:root`, [], [], 0)
  } finally {
    tree.delete()
    parser.delete()
  }
  return result
}

export async function parseCommand(text: string, dialect: CommandDialect): Promise<CommandAnalysis> {
  await initializeCommandParser()
  return parseCommandSyntax(text, dialect)
}
