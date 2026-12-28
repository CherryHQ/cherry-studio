import { parse as parseWithRealDotenv } from 'dotenv'
import { describe, expect, it } from 'vitest'

import { parseDotenv, renderDotenvFile } from '../dotenv'

const PYTHON_DOTENV_VERSIONS = ['1.2.2', '1.2.4'] as const
type PythonDotenvVersion = (typeof PYTHON_DOTENV_VERSIONS)[number]

class PythonDotenvParseError extends Error {}

const PYTHON_DOUBLE_QUOTE_ESCAPES = /\\([\\'"abfnrtv])/g
const PYTHON_SINGLE_QUOTE_ESCAPES = /\\([\\'])/g
const PYTHON_ESCAPED_CHARS: Record<string, string> = {
  '\\': '\\',
  "'": "'",
  '"': '"',
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v'
}

function decodePythonDotenvEscapes(text: string, pattern: RegExp): string {
  return text.replace(pattern, (_match, escaped: string) => PYTHON_ESCAPED_CHARS[escaped] ?? escaped)
}

const PYTHON_DOTENV_TEST_ENV: Readonly<Record<string, string>> = {
  HOME: '/home/tester',
  PRESENT: 'present'
}
const PYTHON_DOTENV_POSIX_VARIABLE = /\$\{([^}:]*)(?::-([^}]*))?\}/g
const PYTHON_DOTENV_WHITESPACE = '[\\s\\u001c-\\u001f\\u0085]'
const PYTHON_DOTENV_MULTILINE_WHITESPACE = new RegExp(`${PYTHON_DOTENV_WHITESPACE}*`, 'y')
// oxlint-disable-next-line no-control-regex -- mirrors python-dotenv whitespace semantics.
const PYTHON_DOTENV_INLINE_WHITESPACE = new RegExp(`(?:[^\\S\\r\\n]|[\\u001c-\\u001f\\u0085])*`, 'y')
// oxlint-disable-next-line no-control-regex -- mirrors python-dotenv whitespace semantics.
const PYTHON_DOTENV_EXPORT = new RegExp(`(?:export(?:[^\\S\\r\\n]|[\\u001c-\\u001f\\u0085])+)?`, 'y')
// oxlint-disable-next-line no-control-regex -- mirrors python-dotenv whitespace semantics.
const PYTHON_DOTENV_UNQUOTED_KEY = new RegExp(`([^=#\\s\\u001c-\\u001f\\u0085]+)`, 'y')
// oxlint-disable-next-line no-control-regex -- mirrors python-dotenv whitespace semantics.
const PYTHON_DOTENV_EQUAL_SIGN = new RegExp(`(=(?:[^\\S\\r\\n]|[\\u001c-\\u001f\\u0085])*)`, 'y')
const PYTHON_DOTENV_TRAILING_COMMENT = new RegExp(`${PYTHON_DOTENV_WHITESPACE}+#.*`)
const PYTHON_DOTENV_TRAILING_WHITESPACE = new RegExp(`${PYTHON_DOTENV_WHITESPACE}+$`)
const PYTHON_DOTENV_COMMENT = new RegExp(`(?:[^\\S\\r\\n]*#[^\\r\\n]*)?`, 'y')
// oxlint-disable-next-line no-control-regex -- mirrors python-dotenv whitespace semantics.
const PYTHON_DOTENV_END_OF_LINE = new RegExp(`(?:[^\\S\\r\\n]|[\\u001c-\\u001f\\u0085])*(?:\\r\\n|\\n|\\r|$)`, 'y')

function resolvePythonDotenvVariables(
  values: Map<string, string | null>,
  env: Readonly<Record<string, string>>
): Map<string, string | null> {
  const resolved = new Map<string, string | null>()
  for (const [name, value] of values) {
    if (value === null) {
      resolved.set(name, null)
      continue
    }
    const resolvedValue = value.replace(
      PYTHON_DOTENV_POSIX_VARIABLE,
      (_match, variable: string, fallback: string | undefined) => {
        if (resolved.has(variable)) return resolved.get(variable) ?? ''
        if (Object.hasOwn(env, variable)) return env[variable]
        return fallback ?? ''
      }
    )
    resolved.set(name, resolvedValue)
  }
  return resolved
}

/**
 * Oracle for the `python-dotenv` parser versions pinned by the Python CLIs (Vibe 1.2.2, Hermes 1.2.4).
 * Mirrors `parser.py` value scanning plus `variables.py` interpolation, so the tests reject
 * representations (such as backtick delimiters or `${VAR}` references) that only npm `dotenv` accepts.
 */
function parseWithPythonDotenv(
  content: string,
  version: PythonDotenvVersion,
  env: Readonly<Record<string, string>> = PYTHON_DOTENV_TEST_ENV
): Map<string, string | null> {
  // Reading the file as text normalizes CR/CRLF line endings before parsing.
  const source = content.replace(/\r\n?/g, '\n')
  let pos = 0

  const read = (regex: RegExp): string[] => {
    regex.lastIndex = pos
    const match = regex.exec(source)
    if (!match) throw new PythonDotenvParseError()
    pos = regex.lastIndex
    return match.slice(1)
  }
  const peek = (count: number): string => source.slice(pos, pos + count)
  const singleQuotedValue = version === '1.2.4' ? /'((?:\\.|[^'\\])*)'/sy : /'((?:\\'|[^'])*)'/y
  const doubleQuotedValue = version === '1.2.4' ? /"((?:\\.|[^"\\])*)"/sy : /"((?:\\"|[^"])*)"/y

  const parseValue = (): string => {
    const char = peek(1)
    if (char === "'") {
      return decodePythonDotenvEscapes(read(singleQuotedValue)[0], PYTHON_SINGLE_QUOTE_ESCAPES)
    }
    if (char === '"') {
      return decodePythonDotenvEscapes(read(doubleQuotedValue)[0], PYTHON_DOUBLE_QUOTE_ESCAPES)
    }
    if (char === '' || char === '\n' || char === '\r') return ''
    const part = read(/([^\r\n]*)/y)[0]
    return part.replace(PYTHON_DOTENV_TRAILING_COMMENT, '').replace(PYTHON_DOTENV_TRAILING_WHITESPACE, '')
  }

  const parseBinding = (): [key: string | null, value: string | null] => {
    try {
      read(PYTHON_DOTENV_MULTILINE_WHITESPACE)
      if (pos >= source.length) return [null, null]
      read(PYTHON_DOTENV_EXPORT)
      let key: string | null
      if (peek(1) === '#') {
        key = null
      } else if (peek(1) === "'") {
        key = read(/'([^']+)'/y)[0]
      } else {
        key = read(PYTHON_DOTENV_UNQUOTED_KEY)[0]
      }
      read(PYTHON_DOTENV_INLINE_WHITESPACE)
      let value: string | null = null
      if (peek(1) === '=') {
        const [equalSign] = read(PYTHON_DOTENV_EQUAL_SIGN)
        if (version === '1.2.4' && equalSign.length > 1 && peek(1) === '#') value = ''
        else value = parseValue()
      }
      read(PYTHON_DOTENV_COMMENT)
      read(PYTHON_DOTENV_END_OF_LINE)
      return [key, value]
    } catch (error) {
      if (!(error instanceof PythonDotenvParseError)) throw error
      read(/[^\r\n]*(?:\r|\n|\r\n)?/y)
      return [null, null]
    }
  }

  const values = new Map<string, string | null>()
  while (pos < source.length) {
    const [key, value] = parseBinding()
    if (key !== null) values.set(key, value)
  }
  return resolvePythonDotenvVariables(values, env)
}

describe('renderDotenvFile', () => {
  it('writes plain values without quotes', () => {
    expect(renderDotenvFile(new Map([['KEY', 'value']]))).toBe('KEY=value\n')
  })

  it('single-quotes a value containing # (single quotes are read back 100% literally)', () => {
    expect(renderDotenvFile(new Map([['HTTPS_PROXY', 'http://user:p#ss@host']]))).toBe(
      "HTTPS_PROXY='http://user:p#ss@host'\n"
    )
  })

  it('single-quotes a value with leading/trailing whitespace', () => {
    expect(renderDotenvFile(new Map([['KEY', ' value ']]))).toBe("KEY=' value '\n")
  })

  it('single-quotes a value containing a double quote instead of escaping it', () => {
    // The real `dotenv` package only re-expands `\n`/`\r` in double-quoted values on read — it never
    // unescapes `\"`, so a `\"`-escaped double-quoted value would come back with the backslash intact.
    expect(renderDotenvFile(new Map([['KEY', 'say "hi"']]))).toBe(`KEY='say "hi"'\n`)
  })

  it('single-quotes an empty value', () => {
    expect(renderDotenvFile(new Map([['KEY', '']]))).toBe("KEY=''\n")
  })

  it('falls back to double-quoting (unescaped) a value containing a single quote', () => {
    expect(renderDotenvFile(new Map([['KEY', "it's fine"]]))).toBe(`KEY="it's fine"\n`)
  })

  it('does not double a backslash in a Windows-style path value', () => {
    // Regression: escaping `\` to `\\` here corrupted the value on read-back, since the real
    // `dotenv` package never unescapes `\\` — it would come back with twice as many backslashes.
    expect(renderDotenvFile(new Map([['KEY', 'C:\\Users\\me']]))).toBe("KEY='C:\\Users\\me'\n")
  })

  it('escapes a raw CR in double quotes instead of single-quoting it', () => {
    expect(renderDotenvFile(new Map([['KEY', 'carriage\rreturn']]))).toBe('KEY="carriage\\rreturn"\n')
  })

  it('leaves a value with a single quote and a literal backslash-n bare so npm dotenv does not expand it', () => {
    expect(renderDotenvFile(new Map([['KEY', "it's\\n"]]))).toBe("KEY=it's\\n\n")
  })

  it('leaves a mixed-quote value ending with a backslash bare so it cannot escape a closing quote', () => {
    expect(renderDotenvFile(new Map([['KEY', `a'b"c\\`]]))).toBe('KEY=a\'b"c\\\n')
  })

  const getUnrepresentableError = (value: string): unknown => {
    try {
      renderDotenvFile(new Map([['KEY', value]]))
    } catch (error) {
      return error
    }
    throw new Error(`Expected ${JSON.stringify(value)} to be rejected`)
  }

  it.each([`a'b"#c`, ` 'a"b `, `it's\\n # comment`, ` leading\\\\backslash`, `a'b"c\u001f`, `\u0085a'b"c`])(
    'rejects %j instead of emitting a value both parsers cannot read back unchanged',
    (value) => {
      expect(getUnrepresentableError(value)).toMatchObject({
        name: 'CliConfigError',
        key: 'code.cli_config.dotenv_value_incompatible'
      })
    }
  )

  it.each(['sk-${HOME}-x', '${TOKEN}', '${MISSING:-fallback}', 'a${}:b', '"quoted-${HOME}"'])(
    'rejects %j because python-dotenv interpolates POSIX variables after unquoting',
    (value) => {
      expect(getUnrepresentableError(value)).toMatchObject({
        name: 'CliConfigError',
        key: 'code.cli_config.dotenv_value_incompatible'
      })
    }
  )
})

describe('renderDotenvFile output round-trips through npm dotenv and python-dotenv', () => {
  const cases = [
    'plain-value',
    'http://user:p#ss@host',
    ' leading-and-trailing ',
    'say "hi"',
    '',
    'C:\\Users\\me',
    'C:\\temp',
    'sk-proj-\\backslash\\and-hash#mixed',
    `a'b"c`,
    `a'b"c\\`,
    "it's\\n",
    'carriage\rreturn',
    'a`b#c',
    'C:\\\\path',
    'line1\nline2',
    'sk-$HOME-x',
    'sk-${HOME-x',
    'sk-${HOME:literal}-x',
    'a\x1f',
    '\x1fabc\x1f',
    'a\x85',
    '\x85abc',
    '\x1c\x1d\x1e\x1f\x85'
  ]

  it.each(cases)('renders %j so both parsers read it back unchanged', (value) => {
    const rendered = renderDotenvFile(new Map([['KEY', value]]))
    expect(parseWithRealDotenv(rendered).KEY).toBe(value)
    for (const version of PYTHON_DOTENV_VERSIONS) {
      expect(parseWithPythonDotenv(rendered, version).get('KEY'), `python-dotenv ${version}`).toBe(value)
    }
  })

  it('models python-dotenv variable interpolation that npm dotenv leaves literal', () => {
    const content = 'KEY=sk-${HOME}-x\nDEFAULT_KEY=${MISSING:-fallback}\n'
    expect(parseWithRealDotenv(content)).toEqual({
      KEY: 'sk-${HOME}-x',
      DEFAULT_KEY: '${MISSING:-fallback}'
    })
    for (const version of PYTHON_DOTENV_VERSIONS) {
      expect(Object.fromEntries(parseWithPythonDotenv(content, version)), `python-dotenv ${version}`).toEqual({
        KEY: 'sk-/home/tester-x',
        DEFAULT_KEY: 'fallback'
      })
    }
  })

  it('models python-dotenv override precedence where earlier file assignments win', () => {
    const content = 'HOME=/custom\nKEY=${HOME}\n'
    for (const version of PYTHON_DOTENV_VERSIONS) {
      expect(Object.fromEntries(parseWithPythonDotenv(content, version)), `python-dotenv ${version}`).toEqual({
        HOME: '/custom',
        KEY: '/custom'
      })
    }
  })
})

describe('renderDotenvFile merge with the original content', () => {
  it('preserves comments, blank lines, and unparseable lines across a rewrite', () => {
    const original = '# gemini config\nUSER_KEY=keep\n\nnot env syntax at all\nGEMINI_API_KEY=old\n'
    const envMap = parseDotenv(original)
    envMap.set('GEMINI_API_KEY', 'new')

    expect(renderDotenvFile(envMap, original)).toBe(
      '# gemini config\nUSER_KEY=keep\n\nnot env syntax at all\nGEMINI_API_KEY=new\n'
    )
  })

  it('keeps a line dotenv ignores because its key is __proto__ verbatim', () => {
    const original = '__proto__=keep\nGEMINI_API_KEY=old\n'
    const envMap = parseDotenv(original)
    envMap.set('GEMINI_API_KEY', 'new')

    expect(renderDotenvFile(envMap, original)).toBe('__proto__=keep\nGEMINI_API_KEY=new\n')
  })

  it('keeps unchanged entries byte-for-byte (quoting style and inline comment survive)', () => {
    const original = "export USER_KEY='keep' # mine\n"
    expect(renderDotenvFile(parseDotenv(original), original)).toBe(original)
  })

  it('leaves unchanged user entries containing interpolation verbatim', () => {
    const original = 'USER_KEY=sk-${HOME}-x\nGEMINI_API_KEY=old\n'
    const envMap = parseDotenv(original)
    envMap.set('GEMINI_API_KEY', 'new')
    expect(renderDotenvFile(envMap, original)).toBe('USER_KEY=sk-${HOME}-x\nGEMINI_API_KEY=new\n')
  })

  it('keeps an unchanged interpolated entry separated by lone carriage returns', () => {
    const original = 'text # user settings\rCACHE_DIR=${HOME}/cache\rGEMINI_API_KEY=old\r'
    const envMap = parseDotenv(original)
    envMap.set('GEMINI_API_KEY', 'new')
    expect(renderDotenvFile(envMap, original)).toBe(
      'text # user settings\nCACHE_DIR=${HOME}/cache\nGEMINI_API_KEY=new\n'
    )
  })

  it('drops every occurrence of a deleted key', () => {
    const original = 'GEMINI_API_KEY=a\n# note\nGEMINI_API_KEY=b\nUSER_KEY=keep\n'
    const envMap = parseDotenv(original)
    envMap.delete('GEMINI_API_KEY')

    expect(renderDotenvFile(envMap, original)).toBe('# note\nUSER_KEY=keep\n')
  })

  it('appends new keys after the preserved content', () => {
    const original = '# header\nUSER_KEY=keep\n'
    const envMap = parseDotenv(original)
    envMap.set('GEMINI_API_KEY', 'sk')

    expect(renderDotenvFile(envMap, original)).toBe('# header\nUSER_KEY=keep\nGEMINI_API_KEY=sk\n')
  })

  it('keeps an unchanged multi-line quoted value verbatim while replacing a neighbor', () => {
    const original = 'USER_PEM="a\nb\nc"\nGEMINI_API_KEY=old\n'
    const envMap = parseDotenv(original)
    envMap.set('GEMINI_API_KEY', 'new')

    expect(renderDotenvFile(envMap, original)).toBe('USER_PEM="a\nb\nc"\nGEMINI_API_KEY=new\n')
  })

  it('replaces a changed multi-line quoted value without disturbing its neighbors', () => {
    const original = '# pem\nUSER_PEM="a\nb\nc"\nAFTER=1\n'
    const envMap = parseDotenv(original)
    envMap.set('USER_PEM', 'flat')

    expect(renderDotenvFile(envMap, original)).toBe('# pem\nUSER_PEM=flat\nAFTER=1\n')
  })

  it('re-reads identically through the real dotenv package after a merge rewrite', () => {
    const original = '# note\nexport USER_KEY="with # hash"\nGEMINI_API_KEY=old # inline\n'
    const envMap = parseDotenv(original)
    envMap.set('GEMINI_API_KEY', 'new')
    const rewritten = renderDotenvFile(envMap, original)

    expect(parseWithRealDotenv(rewritten)).toEqual({ USER_KEY: 'with # hash', GEMINI_API_KEY: 'new' })
  })

  it('clearing a managed key whose value ends with a backslash keeps the following user entry', () => {
    // A quoted closing delimiter preceded by a backslash can be treated as escaped, swallowing the
    // next entry (whose comment ends in a backtick) when that entry is later cleared.
    const original = 'CHERRY_VIBE_API_KEY=old\nUSER_SETTING=keep # literal `\n'
    const envMap = parseDotenv(original)
    envMap.set('CHERRY_VIBE_API_KEY', `a'b"c\\`)
    const rewritten = renderDotenvFile(envMap, original)

    expect(parseWithRealDotenv(rewritten)).toEqual({ CHERRY_VIBE_API_KEY: `a'b"c\\`, USER_SETTING: 'keep' })
    for (const version of PYTHON_DOTENV_VERSIONS) {
      expect(Object.fromEntries(parseWithPythonDotenv(rewritten, version))).toEqual({
        CHERRY_VIBE_API_KEY: `a'b"c\\`,
        USER_SETTING: 'keep'
      })
    }

    const cleared = new Map(envMap)
    cleared.delete('CHERRY_VIBE_API_KEY')
    const afterClear = renderDotenvFile(cleared, rewritten)
    expect(parseWithRealDotenv(afterClear)).toEqual({ USER_SETTING: 'keep' })
    for (const version of PYTHON_DOTENV_VERSIONS) {
      expect(Object.fromEntries(parseWithPythonDotenv(afterClear, version))).toEqual({ USER_SETTING: 'keep' })
    }
  })
})

describe('parseDotenv', () => {
  it('parses a plain unquoted value', () => {
    expect(parseDotenv('KEY=value\n')).toEqual(new Map([['KEY', 'value']]))
  })

  it('unquotes a double-quoted value without truncating at #', () => {
    expect(parseDotenv('HTTPS_PROXY="http://user:p#ss@host"\n')).toEqual(
      new Map([['HTTPS_PROXY', 'http://user:p#ss@host']])
    )
  })

  it('unquotes a single-quoted value', () => {
    expect(parseDotenv("KEY='value'\n")).toEqual(new Map([['KEY', 'value']]))
  })

  it('keeps `\\"` and `\\\\` escapes literal inside double quotes, matching the real dotenv package', () => {
    // Real dotenv only re-expands `\n`/`\r` in double-quoted values; it never unescapes `\"` or `\\`.
    // parseDotenv must match, or rewriting a hand-written `KEY="C:\\path"` would silently drop a backslash.
    const escapedQuote = 'KEY="say \\"hi\\""\n'
    expect(parseDotenv(escapedQuote).get('KEY')).toBe(parseWithRealDotenv(escapedQuote).KEY)
    const backslashPath = 'KEY="C:\\\\path"\n' // on disk: KEY="C:\\path"
    expect(parseDotenv(backslashPath).get('KEY')).toBe(parseWithRealDotenv(backslashPath).KEY)
    expect(parseDotenv(backslashPath).get('KEY')).toBe('C:\\\\path')
  })

  it('skips comment lines and blank lines', () => {
    expect(parseDotenv('# comment\n\nKEY=value\n')).toEqual(new Map([['KEY', 'value']]))
  })

  // Reviewer A1: the old hand-rolled parser read `export GEMINI_API_KEY=…` as the key
  // `export GEMINI_API_KEY`, so `clearCliConfig` (which deletes `GEMINI_API_KEY`) never scrubbed the
  // export-form secret. Parsing now matches the real dotenv loader, which strips the `export ` prefix.
  it.each([
    ['export GEMINI_API_KEY=secret\n', 'GEMINI_API_KEY', 'secret'],
    ['export GOOGLE_GEMINI_BASE_URL=https://x\n', 'GOOGLE_GEMINI_BASE_URL', 'https://x']
  ])('parses the `export ` prefix form %j to the bare key', (line, key, value) => {
    expect(parseDotenv(line)).toEqual(new Map([[key, value]]))
    expect(parseDotenv(line).get(key)).toBe(parseWithRealDotenv(line)[key])
  })

  it('strips an inline comment from an unquoted value, matching the real dotenv package', () => {
    const line = 'GEMINI_API_KEY=secret # my key\n'
    expect(parseDotenv(line).get('GEMINI_API_KEY')).toBe('secret')
    expect(parseDotenv(line).get('GEMINI_API_KEY')).toBe(parseWithRealDotenv(line).GEMINI_API_KEY)
  })

  it('preserves entry order while parsing (unlike the unordered dotenv object)', () => {
    expect([...parseDotenv('export B=2\nA=1\nexport C=3\n').keys()]).toEqual(['B', 'A', 'C'])
  })

  // End-to-end residue check: an export-form managed secret is now keyed correctly, so scrubbing the
  // managed keys and re-rendering leaves only the user's own entries — no leftover managed secret.
  it('lets export-form managed secrets be scrubbed on rewrite (no residue)', () => {
    const parsed = parseDotenv('export GEMINI_API_KEY=secret\nexport GOOGLE_GEMINI_BASE_URL=https://x\nUSER_KEY=keep\n')
    for (const managed of ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']) parsed.delete(managed)
    expect(renderDotenvFile(parsed)).toBe('USER_KEY=keep\n')
  })
})

describe('round-trip', () => {
  const cases = ['plain-value', 'http://user:p#ss@host', ' leading-and-trailing ', 'say "hi"', '', "it's fine"]

  it.each(cases)('renders and re-parses %j unchanged', (value) => {
    const rendered = renderDotenvFile(new Map([['KEY', value]]))
    expect(parseDotenv(rendered).get('KEY')).toBe(value)
  })

  it('preserves a hand-written double-quoted backslash path across a parse→render rewrite', () => {
    // Reviewer scenario: a user hand-writes KEY="C:\\path"; Cherry parses the file then rewrites it.
    // The value the CLI tool (real dotenv) reads back must be identical before and after the rewrite.
    const handWritten = 'KEY="C:\\\\path"\n' // on disk: KEY="C:\\path"
    const original = parseWithRealDotenv(handWritten).KEY
    const rewritten = renderDotenvFile(parseDotenv(handWritten))
    expect(parseWithRealDotenv(rewritten).KEY).toBe(original)
  })

  // Re-review scenario: `clearCliConfig` blind-rewrites the whole .env. Parsing the whole content at
  // once (not line by line) reads a multi-line quoted value correctly, and quoting it on render keeps
  // it from being split across physical lines — so scrubbing a managed secret must not silently
  // corrupt an adjacent user multi-line value on disk.
  it('parses a multi-line quoted value spanning physical lines like the real loader', () => {
    const content = 'GEMINI_API_KEY=secret\nUSER_PEM="a\nb\nc"\nUSER_PLAIN=keep\n'
    expect(parseDotenv(content).get('USER_PEM')).toBe('a\nb\nc')
    expect(parseDotenv(content).get('USER_PEM')).toBe(parseWithRealDotenv(content).USER_PEM)
  })

  it('scrubs the managed key without corrupting a user multi-line value on rewrite', () => {
    const parsed = parseDotenv('GEMINI_API_KEY=secret\nUSER_PEM="a\nb\nc"\nUSER_PLAIN=keep\n')
    parsed.delete('GEMINI_API_KEY')
    const rewritten = renderDotenvFile(parsed)
    expect(parseWithRealDotenv(rewritten).GEMINI_API_KEY).toBeUndefined()
    expect(parseWithRealDotenv(rewritten).USER_PEM).toBe('a\nb\nc')
    expect(parseWithRealDotenv(rewritten).USER_PLAIN).toBe('keep')
  })
})
