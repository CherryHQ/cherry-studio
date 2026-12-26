import { parse as parseWithDotenv } from 'dotenv'

import { CliConfigError } from './file'

/**
 * Parse a dotenv file into an ordered key-value map.
 *
 * Delegates to the real `dotenv` package — the same loader the CLI tools use to read these files
 * back — so `export KEY=…` prefixes, inline `# comments`, quote handling, and multi-line quoted
 * values all match its semantics (parsing `export GEMINI_API_KEY=…` as the bare key, not
 * `export …`, is what lets `clearCliConfig` actually scrub the managed secret). `dotenv.parse`
 * assigns keys in the order they appear in the file and object insertion order preserves that, so
 * the returned Map keeps entry order for the ordered rewrite in `renderDotenvFile`.
 */
export function parseDotenv(content: string): Map<string, string> {
  return new Map(Object.entries(parseWithDotenv(content)))
}

// python-dotenv also treats these control characters as edge whitespace.
// oxlint-disable-next-line no-control-regex -- python-dotenv whitespace semantics.
const DOTENV_EDGE_WHITESPACE = /^[\s\x1c-\x1f\x85]|[\s\x1c-\x1f\x85]$/

// Bare (unquoted) dotenv values are truncated by standard dotenv parsers at the
// first `#`, lose leading/trailing whitespace, and — for an embedded newline —
// get split across physical lines (dropping everything after the first line).
// Quote whenever that would otherwise corrupt the value on read-back by the CLI
// tool's own loader.
function needsDotenvQuoting(value: string): boolean {
  return value === '' || DOTENV_EDGE_WHITESPACE.test(value) || /[\n\r"'`#\\]/.test(value)
}

// npm dotenv is Cherry's reader while python-dotenv is used by Vibe and Hermes; they disagree on
// backticks and backslash escapes, so choose a representation both read back unchanged.
function canSingleQuote(value: string): boolean {
  // python-dotenv decodes `\\`/`\'`; both parsers let a trailing `\` escape the closing quote.
  return !value.includes("'") && !value.includes('\r') && !value.includes('\\\\') && !value.endsWith('\\')
}

function canDoubleQuote(value: string): boolean {
  // npm expands `\n`/`\r`; python-dotenv decodes `\\ \' \" \a \b \f \n \r \t \v`.
  return !value.includes('"') && !value.endsWith('\\') && !/\\[\\'"abfnrtv\r\n]/.test(value)
}

// Bare values stay literal in both parsers; only `#` and a leading quote or backtick change meaning.
function canRenderBare(value: string): boolean {
  return value !== '' && !DOTENV_EDGE_WHITESPACE.test(value) && !/[\r\n#]/.test(value) && !/^['"`]/.test(value)
}

function doubleQuoteDotenvValue(value: string): string {
  return `"${value.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`
}

function quoteDotenvValue(value: string): string {
  if (canSingleQuote(value)) return `'${value}'`
  if (canDoubleQuote(value)) return doubleQuoteDotenvValue(value)
  if (canRenderBare(value)) return value
  // No quoting style round-trips such values through both parsers; writing one would silently
  // corrupt it on read-back.
  throw new CliConfigError('code.cli_config.dotenv_value_incompatible', {})
}

// python-dotenv expands `${VAR}` / `${VAR:-default}` after quote handling, so no quote style
// can preserve a value matching its POSIX variable pattern; npm dotenv leaves it literal.
const PYTHON_DOTENV_POSIX_VARIABLE = /\$\{[^}:]*(?::-[^}]*)?\}/

function renderDotenvEntry(key: string, value: string): string {
  if (PYTHON_DOTENV_POSIX_VARIABLE.test(value)) {
    throw new CliConfigError('code.cli_config.dotenv_value_incompatible', {})
  }
  return `${key}=${needsDotenvQuoting(value) ? quoteDotenvValue(value) : value}`
}

/**
 * One block of an existing .env file: a `KEY=value` entry (spanning multiple
 * physical lines when its quoted value does) or a line dotenv ignores
 * (comment, blank, garbage) carried through verbatim.
 */
interface DotenvBlock {
  key: string | null
  lines: string[]
}

// Mirrors the key half of dotenv's LINE regex (`export ` prefix, `KEY=` / `KEY: `).
const DOTENV_ENTRY_START = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:\s+)(.*)$/

function hasUnescapedQuote(text: string, quote: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === quote) return true
  }
  return false
}

function splitDotenvBlocks(content: string): DotenvBlock[] {
  // npm dotenv normalizes CRLF and lone CR to LF before splitting entries.
  const lines = content.split(/\r\n?|\n/)
  if (lines.at(-1) === '') lines.pop()
  const blocks: DotenvBlock[] = []
  for (let i = 0; i < lines.length; i++) {
    const match = DOTENV_ENTRY_START.exec(lines[i])
    if (!match) {
      blocks.push({ key: null, lines: [lines[i]] })
      continue
    }
    const blockLines = [lines[i]]
    const rest = match[2].trimStart()
    const quote = ["'", '"', '`'].includes(rest[0]) ? rest[0] : null
    if (quote && !hasUnescapedQuote(rest.slice(1), quote)) {
      // The quoted value continues on later lines; consume up to the closing quote.
      let closed = false
      for (let j = i + 1; j < lines.length; j++) {
        blockLines.push(lines[j])
        if (hasUnescapedQuote(lines[j], quote)) {
          closed = true
          i = j
          break
        }
      }
      // No closing quote anywhere — dotenv reads the opening line alone as a
      // literal single-line value, so leave the rest for the normal scan.
      if (!closed) blockLines.length = 1
    }
    // Demote to a verbatim line when dotenv itself cannot parse the block.
    const key = Object.hasOwn(parseWithDotenv(blockLines.join('\n')), match[1]) ? match[1] : null
    blocks.push({ key, lines: blockLines })
  }
  return blocks
}

/**
 * Render an env map back to file text. When `originalContent` is supplied, the
 * rewrite is a merge that keeps everything dotenv ignores (comments, blank
 * lines, unparseable lines) and unchanged entries byte-for-byte: an entry
 * whose value changed is re-rendered in place, a key deleted from `envMap`
 * loses every occurrence, and keys new to the map are appended at the end.
 */
export function renderDotenvFile(envMap: Map<string, string>, originalContent = ''): string {
  const blocks = splitDotenvBlocks(originalContent)
  // dotenv is last-occurrence-wins, so only a key's final block is authoritative;
  // earlier (shadowed) duplicates are kept verbatim below.
  const lastBlockByKey = new Map<string, DotenvBlock>()
  for (const block of blocks) {
    if (block.key) lastBlockByKey.set(block.key, block)
  }

  const out: string[] = []
  for (const block of blocks) {
    if (!block.key) {
      out.push(...block.lines)
    } else if (!envMap.has(block.key)) {
      // deleted key — drop every occurrence so it cannot resurface on read-back
    } else if (
      lastBlockByKey.get(block.key) !== block ||
      parseWithDotenv(block.lines.join('\n'))[block.key] === envMap.get(block.key)
    ) {
      out.push(...block.lines)
    } else {
      out.push(renderDotenvEntry(block.key, envMap.get(block.key) as string))
    }
  }
  for (const [key, value] of envMap) {
    if (!lastBlockByKey.has(key)) out.push(renderDotenvEntry(key, value))
  }
  return `${out.join('\n')}\n`
}
