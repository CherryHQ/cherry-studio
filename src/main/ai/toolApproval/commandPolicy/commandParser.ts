import path from 'node:path'

import { Language, Parser, type Node } from '@vscode/tree-sitter-wasm'

import { application } from '@application'

export type CommandDialect = 'bash' | 'powershell'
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
  substitutions: string[]
  assignments?: CommandWord[]
  functionSource?: string
}
export interface CommandRedirection {
  raw: string
  range: CommandRange
  target?: CommandWord
  operator: string
  descriptor?: number
  pipeline: string
  pipelines?: string[]
  owner?: number
  ownerRange?: CommandRange
}
export interface CommandHeredoc {
  owner?: number
  ownerRange?: CommandRange
  descriptor?: number
  delimiter: string
  body: string
  quoted: boolean
  stripTabs: boolean
  line: string
  pipeline: string
  pipelines?: string[]
  range: CommandRange
}
export interface CommandAnalysis {
  hasPowerShellAssignment?: boolean
  sources: { text: string; dialect?: CommandDialect; origin?: CommandRange }[]
  commands: ExecutableCommand[]
  assignments: CommandWord[]
  redirections: CommandRedirection[]
  heredocs: CommandHeredoc[]
  diagnostics: { reason: string; range: CommandRange }[]
}

const MAX_INPUT = 65_536
const MAX_NODES = 10_000
const MAX_TREE_DEPTH = 128
export const MAX_COMMAND_NESTING = 8
let languages: Record<CommandDialect, Language> | undefined
let initialization: Promise<void> | undefined

/** Grammar tables are immutable; each invocation disposes its own parser and syntax tree. A failed load retries. */
export function initializeCommandParser(): Promise<void> {
  initialization ??= (async () => {
    const assets = application.getPath('feature.agents.command_parser_assets')
    await Parser.init({ locateFile: (filename: string) => path.join(assets, filename) })
    const [bash, powershell] = await Promise.all([
      Language.load(path.join(assets, 'tree-sitter-bash.wasm')),
      Language.load(path.join(assets, 'tree-sitter-powershell.wasm'))
    ])
    languages = { bash, powershell }
  })().catch((error: unknown) => {
    initialization = undefined
    throw error
  })
  return initialization
}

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
  const raw = node.text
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

function isSplitHerestringPrefix(node: Node, dialect: CommandDialect): boolean {
  if (dialect !== 'bash' || node.type !== 'ERROR' || node.text !== '<<') return false
  const next = node.nextSibling
  if (!next || next.startIndex !== node.endIndex) return false
  if (node.parent?.type === 'file_redirect' && !next.isNamed && next.text === '<') return true
  if (next.type !== 'file_redirect') return false
  const nextOperator = next.children
    .filter((child): child is Node => child !== null)
    .find((child) => !child.isNamed)?.text
  return nextOperator === '<'
}

function isHeredocDescriptorError(node: Node, dialect: CommandDialect): boolean {
  if (dialect !== 'bash' || node.type !== 'ERROR' || node.parent?.type !== 'heredoc_redirect') return false
  if (
    /^\d+$/.test(node.text) &&
    node.nextSibling?.type === 'file_redirect' &&
    node.nextSibling.startIndex === node.endIndex
  )
    return true
  const k = children(node)
  return (
    k.length === 2 &&
    k[0].type === 'number' &&
    /^\d+$/.test(k[0].text) &&
    k[1].type === 'file_redirect' &&
    k[0].endIndex === k[1].startIndex
  )
}

function parseDescriptor(node: Node, dialect: CommandDialect): number | undefined {
  const field = node.childForFieldName('descriptor')?.text
  if (field && /^\d+$/.test(field)) return Number.parseInt(field, 10)
  const prev = dialect === 'bash' ? node.previousSibling : null
  if (!prev || prev.endIndex !== node.startIndex) return undefined
  if (
    /^\d+$/.test(prev.text) &&
    (prev.type === 'number' || prev.type === 'ERROR' || prev.firstNamedChild?.type === 'number')
  )
    return Number.parseInt(prev.text, 10)
  const last = prev.type === 'command' || prev.type === 'file_redirect' ? children(prev).at(-1) : undefined
  const isTrailingNum = last?.type === 'number' && last.endIndex === node.startIndex && /^\d+$/.test(last.text)
  return isTrailingNum &&
    (prev.type !== 'file_redirect' || last.startIndex !== prev.childForFieldName('destination')?.startIndex)
    ? Number.parseInt(last.text, 10)
    : undefined
}

function redirectMeta(
  node: Node,
  dialect: CommandDialect,
  source: number,
  pipeline: string,
  pipelines: readonly string[]
) {
  let ctx: Node | null = node.parent
  if (ctx?.type === 'ERROR' && ctx.parent?.type === 'heredoc_redirect') ctx = ctx.parent
  if (ctx?.type === 'heredoc_redirect' && ctx.parent?.type === 'redirected_statement') ctx = ctx.parent
  const body =
    ctx?.type === 'redirected_statement'
      ? ctx.childForFieldName('body')
      : ctx?.type === 'command'
        ? ctx
        : ctx?.type === 'command_elements' && ctx.parent?.type === 'command'
          ? ctx.parent
          : undefined
  const redirectPipeline = body?.type === 'pipeline' ? `${source}:${body.startIndex}` : pipeline
  const redirectPipelines =
    body?.type === 'pipeline'
      ? [...pipelines, redirectPipeline]
      : pipelines.length
        ? [...pipelines]
        : [redirectPipeline]
  let owner: Node | null = body ?? null
  while (owner?.type === 'pipeline' || owner?.type === 'redirected_statement')
    owner = owner.type === 'pipeline' ? (children(owner).at(-1) ?? null) : owner.childForFieldName('body')
  const descriptor = parseDescriptor(node, dialect)
  return {
    ...(owner?.type === 'command' ? { owner: owner.startIndex } : {}),
    ...(owner ? { ownerRange: { start: owner.startIndex, end: owner.endIndex, source } } : {}),
    ...(descriptor !== undefined ? { descriptor } : {}),
    pipeline: redirectPipeline,
    pipelines: redirectPipelines
  }
}

/** Parses syntax without executing input. Call initializeCommandParser before the synchronous bridge. */
export function parseCommandSyntax(text: string, dialect: CommandDialect, source = 0): CommandAnalysis {
  if (!languages) throw new Error('Command parser has not been initialized')
  const result: CommandAnalysis = {
    sources: [{ text, dialect }],
    commands: [],
    assignments: [],
    redirections: [],
    heredocs: [],
    diagnostics: []
  }
  const range = (node: Node): CommandRange => ({ start: node.startIndex, end: node.endIndex, source })
  const diagnostic = (reason: string, at: CommandRange) => result.diagnostics.push({ reason, range: at })
  if (text.length > MAX_INPUT) {
    diagnostic('input-limit', { start: 0, end: text.length, source })
  }
  const parser = new Parser()
  parser.setLanguage(languages[dialect])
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
      heredocPipeline = false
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
      if (
        (node.isError || node.isMissing) &&
        !isSplitHerestringPrefix(node, dialect) &&
        !isHeredocDescriptorError(node, dialect)
      )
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
      if (node.type === 'command' && !node.hasError && (text.length <= MAX_INPUT || node.endIndex < MAX_INPUT)) {
        const name = node.childForFieldName(dialect === 'bash' ? 'name' : 'command_name')
        const elements = node.childForFieldName('command_elements')
        const isAdjacentDescriptorNumber = (part: Node) => {
          const sib = part.nextSibling ?? (part.endIndex === node.endIndex ? node.nextSibling : null)
          return (
            part.type === 'number' &&
            (sib?.type === 'herestring_redirect' ||
              sib?.type === 'file_redirect' ||
              sib?.type === 'heredoc_redirect') &&
            sib.startIndex === part.endIndex
          )
        }
        const arguments_ =
          dialect === 'bash'
            ? node
                .childrenForFieldName('argument')
                .filter((child): child is Node => child !== null && !isAdjacentDescriptorNumber(child))
            : (elements?.namedChildren
                .filter((child): child is Node => child !== null)
                .filter((child) => child.type !== 'command_argument_sep') ?? [])
        const nameIsRedirectDescriptor =
          dialect === 'bash' &&
          name?.firstNamedChild?.type === 'number' &&
          name.nextSibling?.type === 'herestring_redirect' &&
          name.nextSibling.startIndex === name.endIndex
        const commandNodes = nameIsRedirectDescriptor ? arguments_ : name ? [name, ...arguments_] : []
        if (commandNodes.length > 0) {
          const words = commandNodes.map((part) => decodeWord(part, dialect, source))
          // tree-sitter-bash drops a bare `-` argument immediately before `heredoc_redirect`.
          const next = node.nextSibling
          if (
            dialect === 'bash' &&
            node.parent?.type === 'redirected_statement' &&
            next?.type === 'heredoc_redirect' &&
            next.startIndex > node.endIndex
          ) {
            const gap = text.slice(node.endIndex, next.startIndex)
            if (/^\s+-\s*$/.test(gap)) {
              const start = node.endIndex + gap.indexOf('-')
              words.push({ raw: '-', value: '-', quoted: false, range: { start, end: start + 1, source } })
            }
          }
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
        const destination = node.childForFieldName('destination') ?? children(node).at(-1)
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
        const innerSplitPrefix =
          !splitPrefix &&
          dialect === 'bash' &&
          node.type === 'file_redirect' &&
          rawOperator === '<' &&
          node.children.some((child) => child !== null && isSplitHerestringPrefix(child, dialect))
        result.redirections.push({
          ...redirectMeta(node, dialect, source, pipeline, pipelines),
          raw: splitPrefix ? `${splitPrefix.text}${node.text}` : node.text,
          range: splitPrefix ? { start: splitPrefix.startIndex, end: node.endIndex, source } : range(node),
          operator: splitPrefix || innerSplitPrefix ? '<<<' : rawOperator,
          ...(destination ? { target: decodeWord(destination, dialect, source) } : {})
        })
      }
      if (node.type === 'heredoc_redirect') {
        const start = children(node).find((child) => child.type === 'heredoc_start')
        const body = children(node).find((child) => child.type === 'heredoc_body')
        if (start && body) {
          const lineStart = text.lastIndexOf('\n', node.startIndex) + 1
          const lineEnd = text.indexOf('\n', node.startIndex)
          result.heredocs.push({
            ...redirectMeta(node, dialect, source, pipeline, pipelines),
            delimiter: start.text.replace(/['"\\]/g, ''),
            body: body.text,
            quoted: /['"\\]/.test(start.text),
            stripTabs: node.text.startsWith('<<-'),
            line: text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd),
            range: range(node)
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
      if (dialect === 'powershell' && node.type === 'assignment_expression') {
        result.hasPowerShellAssignment = true
        if (!node.hasError && (text.length <= MAX_INPUT || node.endIndex < MAX_INPUT)) {
          result.assignments.push(...decodePowerShellAssignmentValues(node, source))
        }
      }
      if (dialect === 'powershell' && node.type === 'invokation_expression')
        diagnostic('dynamic-executable-input', range(node))
      for (const child of children(node))
        walk(child, pipeline, pipelines, controls, depth + 1, functionSource, heredocPipeline)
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
