import { execFileSync } from 'child_process'
import { existsSync } from 'fs'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { tryTestRipgrepPath } from '@main/services/file/tree/__tests__/ripgrepTestUtils'

import { callBuiltinTool, toolText } from '../../__tests__/builtinMcpClient'
import { createFileSystemServer } from '../server'
import * as types from '../types'

vi.mock('@main/utils/binaryResolver', () => ({ getBinaryPath: async () => realRipgrepPath }))
vi.mock('@main/utils/binaryEnv', () => ({ getBinaryExecutionEnv: () => ({}) }))

function resolveRealRipgrepPath() {
  const bundled = path.join(
    process.cwd(),
    'resources',
    'binaries',
    `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'rg.exe' : 'rg'
  )
  return existsSync(bundled) ? bundled : tryTestRipgrepPath()
}

const realRipgrepPath = resolveRealRipgrepPath()

async function grepTool(args: Record<string, unknown>, root: string) {
  const result = await callBuiltinTool(() => createFileSystemServer(root), 'grep', args)
  if (result.isError) throw new Error(toolText(result))
  return result
}

const getTextContent = toolText

function mockRipgrep(lines: string[], result: Partial<types.RipgrepStreamResult> = {}, stderrLines: string[] = []) {
  const progress = { yielded: 0 }
  const spy = vi.spyOn(types, 'streamRipgrep').mockImplementation(async (_args, options) => {
    const stderr = stderrLines
      .map((line) => line.replace(/\r?\n$/, ''))
      .filter((line) => options.onStderrLine?.(line) !== false)
      .join('\n')
    return {
      lines: (async function* () {
        for (const line of lines) {
          progress.yielded++
          yield line
        }
      })(),
      result: Promise.resolve({ started: true, exitCode: 0, stderr, timedOut: false, ...result })
    }
  })
  return { spy, progress }
}

function matchRecord(file: string, line: number, text: string) {
  return JSON.stringify({
    type: 'match',
    data: { path: { text: file }, lines: { text: `${text}\n` }, line_number: line }
  })
}

const summaryRecord = JSON.stringify({ type: 'summary', data: {} })

function oversizeRecord(file: string, size = 52_428_801) {
  return `rg: DEBUG|ignore::walk|crates/ignore/src/walk.rs:1786: ignoring ${file}: ${size} bytes`
}

function skipNotice(count: number, files: string[] = []) {
  const sample = files.length ? `, including ${files.join(', ')}` : ''
  return `(Skipped ${count} ${count === 1 ? 'file' : 'files'} over 50 MiB${sample}; results may be incomplete. Search a skipped text file directly by path.)`
}

describe('grep MCP ripgrep integration', () => {
  const tempDirs: string[] = []

  async function createTempDir(prefix: string) {
    const tempRoot = path.join(process.cwd(), '.context', 'vitest-temp')
    await fs.mkdir(tempRoot, { recursive: true })
    const tempDir = await fs.mkdtemp(path.join(tempRoot, prefix))
    tempDirs.push(tempDir)
    return tempDir
  }

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(tempDirs.splice(0).map((tempDir) => fs.rm(tempDir, { recursive: true, force: true })))
  })

  it('passes pattern after a `--` end-of-options separator so flag-like patterns are literal', async () => {
    const workspaceRoot = await createTempDir('grep-injection-root-')

    const { spy: streamRipgrepSpy } = mockRipgrep([summaryRecord], { exitCode: 1 })

    // A pattern that, without `--`, ripgrep would interpret as its preprocessor flag (→ RCE).
    await grepTool({ pattern: '--pre=/bin/sh', path: workspaceRoot }, workspaceRoot)

    expect(streamRipgrepSpy).toHaveBeenCalledTimes(1)
    const rgArgs = streamRipgrepSpy.mock.calls[0][0]

    const dashDashIndex = rgArgs.indexOf('--')
    const patternIndex = rgArgs.indexOf('--pre=/bin/sh')

    // `--` must appear and must come immediately before the pattern (and validated path).
    expect(dashDashIndex).toBeGreaterThanOrEqual(0)
    expect(patternIndex).toBe(dashDashIndex + 1)
    // The flag-like pattern is a positional after `--`, not an option ripgrep would parse.
    expect(rgArgs[patternIndex - 1]).toBe('--')
  })

  it('accepts ripgrep regex syntax that JavaScript does not support', async () => {
    const workspaceRoot = await createTempDir('grep-ripgrep-regex-root-')
    const pattern = '(?P<word>foo)'
    const { spy: streamRipgrepSpy } = mockRipgrep([summaryRecord], { exitCode: 1 })

    const result = await grepTool({ pattern, path: workspaceRoot }, workspaceRoot)

    expect(streamRipgrepSpy).toHaveBeenCalledOnce()
    expect(streamRipgrepSpy.mock.calls[0][0]).toContain(pattern)
    expect(getTextContent(result)).toBe('No matches found')
  })

  it("reports ripgrep's error when it rejects the pattern instead of searching in-process", async () => {
    const workspaceRoot = await createTempDir('grep-rejected-pattern-root-')
    await fs.writeFile(path.join(workspaceRoot, 'match.txt'), 'needle')
    mockRipgrep([], { exitCode: 2, stderr: 'rg: regex parse error:\n    (\n    ^\nerror: unclosed group\n' })

    await expect(grepTool({ pattern: '(', path: workspaceRoot }, workspaceRoot)).rejects.toThrow(
      'grep failed: rg: regex parse error'
    )
  })

  it('returns the matches ripgrep found when some paths could not be searched', async () => {
    const workspaceRoot = await createTempDir('grep-partial-root-')
    const matchedFile = path.join(workspaceRoot, 'match.txt')
    await fs.writeFile(matchedFile, 'needle')
    mockRipgrep([matchRecord(matchedFile, 1, 'needle'), summaryRecord], { exitCode: 2 })

    const text = getTextContent(await grepTool({ pattern: 'needle', path: workspaceRoot }, workspaceRoot))

    expect(text).toContain('1: needle')
    expect(text).toContain('Some paths could not be searched')
  })

  it('reports a missing search path instead of returning no matches', async () => {
    const workspaceRoot = await createTempDir('grep-missing-path-root-')
    const { spy } = mockRipgrep([summaryRecord], { exitCode: 2 })

    await expect(
      grepTool({ pattern: 'needle', path: path.join(workspaceRoot, 'no-such-dir') }, workspaceRoot)
    ).rejects.toThrow('Path not found')
    expect(spy).not.toHaveBeenCalled()
  })

  it('fails when the ripgrep binary cannot be started', async () => {
    const workspaceRoot = await createTempDir('grep-no-binary-root-')
    await fs.writeFile(path.join(workspaceRoot, 'match.txt'), 'needle')
    mockRipgrep([], { started: false, exitCode: null })

    await expect(grepTool({ pattern: 'needle', path: workspaceRoot }, workspaceRoot)).rejects.toThrow(
      'grep is unavailable'
    )
  })

  it('stops reading ripgrep output after one match past the limit', async () => {
    const workspaceRoot = await createTempDir('grep-limit-root-')
    const matchedFile = path.join(workspaceRoot, 'match.txt')
    await fs.writeFile(matchedFile, 'needle')
    const records = Array.from({ length: 500 }, (_, index) => matchRecord(matchedFile, index + 1, 'needle'))
    const { progress } = mockRipgrep(records, { exitCode: null })

    const text = getTextContent(await grepTool({ pattern: 'needle', path: workspaceRoot }, workspaceRoot))

    expect(progress.yielded).toBe(types.MAX_GREP_MATCHES + 1)
    expect(text).toContain(`${types.MAX_GREP_MATCHES}: needle`)
    expect(text).not.toContain(`${types.MAX_GREP_MATCHES + 1}: needle`)
    expect(text).toContain(`Results truncated to ${types.MAX_GREP_MATCHES} matches`)
  })

  it('returns partial matches with a notice when the search times out', async () => {
    const workspaceRoot = await createTempDir('grep-timeout-root-')
    const matchedFile = path.join(workspaceRoot, 'match.txt')
    await fs.writeFile(matchedFile, 'needle')
    mockRipgrep([matchRecord(matchedFile, 3, 'needle')], { exitCode: null, timedOut: true })

    const text = getTextContent(await grepTool({ pattern: 'needle', path: workspaceRoot }, workspaceRoot))

    expect(text).toContain('3: needle')
    expect(text).toContain('Search stopped after')
  })

  it('parses structured match output for a single-file search', async () => {
    const workspaceRoot = await createTempDir('grep-output-root-')
    const matchedFile = path.join(workspaceRoot, 'match.txt')
    const matchContent = 'needle:34:https://example.com'
    await fs.writeFile(matchedFile, matchContent)

    const { spy: streamRipgrepSpy } = mockRipgrep([
      JSON.stringify({ type: 'begin', data: { path: { text: matchedFile } } }),
      JSON.stringify({
        type: 'match',
        data: {
          path: { text: matchedFile },
          lines: { bytes: Buffer.from(`${matchContent}\n`).toString('base64') },
          line_number: 12,
          absolute_offset: 0,
          submatches: []
        }
      }),
      summaryRecord
    ])

    const result = await grepTool({ pattern: 'needle', path: matchedFile }, workspaceRoot)
    const rgArgs = streamRipgrepSpy.mock.calls[0][0]

    expect(rgArgs).toContain('--no-config')
    expect(rgArgs).toContain('--json')
    expect(rgArgs).not.toContain('--debug')
    expect(streamRipgrepSpy.mock.calls[0][1].onStderrLine).toBeUndefined()

    expect(getTextContent(result)).toContain(matchedFile)
    expect(getTextContent(result)).toContain(`12: ${matchContent}`)
  })

  it('fails instead of searching in-process when ripgrep output is malformed', async () => {
    const workspaceRoot = await createTempDir('grep-malformed-root-')
    const matchedFile = path.join(workspaceRoot, 'match.txt')
    await fs.writeFile(matchedFile, 'needle')
    mockRipgrep([matchRecord(matchedFile, 99, 'stale'), 'malformed output'])

    await expect(grepTool({ pattern: 'needle', path: matchedFile }, workspaceRoot)).rejects.toThrow(
      'Unexpected ripgrep output format'
    )
  })

  it('attributes matches to colon-bearing paths and decodes plain `lines.text` payloads', async () => {
    const workspaceRoot = await createTempDir('grep-colon-root-')
    // Stands in for a Windows drive-letter path, which colon-splitting the old text
    // output truncated to `C`. POSIX allows the colon, so this runs on every CI OS.
    const matchedFile = path.join(workspaceRoot, 'C:notes.txt')
    await fs.writeFile(matchedFile, 'needle here')

    mockRipgrep([matchRecord(matchedFile, 7, 'needle here')])

    const result = await grepTool({ pattern: 'needle', path: matchedFile }, workspaceRoot)

    expect(getTextContent(result)).toContain(`${matchedFile}:`)
    expect(getTextContent(result)).toContain('7: needle here')
  })

  it('skips a binary file that ripgrep searched because it was named explicitly', async () => {
    const workspaceRoot = await createTempDir('grep-binary-root-')
    const binaryFile = path.join(workspaceRoot, 'blob.bin')
    // Real binaries carry mixed low control bytes, not a run of pure NULs.
    const binaryTail = Buffer.alloc(512)
    binaryTail.forEach((_, index) => (binaryTail[index] = index % 8))
    await fs.writeFile(binaryFile, Buffer.concat([Buffer.from('needle in the head\n'), binaryTail]))

    mockRipgrep([
      JSON.stringify({ type: 'begin', data: { path: { text: binaryFile } } }),
      matchRecord(binaryFile, 1, 'needle in the head'),
      // ripgrep reports the match, then flags the file as binary once it reaches the NULs.
      JSON.stringify({ type: 'end', data: { path: { text: binaryFile }, binary_offset: 19 } })
    ])

    const result = await grepTool({ pattern: 'needle', path: binaryFile }, workspaceRoot)

    expect(getTextContent(result)).not.toContain('needle in the head')
  })
})

describe('grep MCP oversized skips', () => {
  let root: string

  beforeEach(async () => {
    const tempRoot = path.join(process.cwd(), '.context', 'vitest-temp')
    await fs.mkdir(tempRoot, { recursive: true })
    root = await fs.realpath(await fs.mkdtemp(path.join(tempRoot, 'grep-oversize-')))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  it('reports a skipped oversized file when the default directory search has no matches', async () => {
    const big = path.join(root, 'big.txt')
    const { spy } = mockRipgrep([summaryRecord], { exitCode: 1 }, [oversizeRecord(big)])

    expect(toolText(await grepTool({ pattern: 'needle' }, root))).toBe(`No matches found\n\n${skipNotice(1, [big])}`)
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0][0].slice(-4)).toEqual(['--debug', '--', 'needle', root])
  })

  it('returns a grouped match followed by the size notice', async () => {
    const big = path.join(root, 'big.txt')
    const small = path.join(root, 'small.txt')
    await fs.writeFile(small, 'first\nneedle\n')
    mockRipgrep([matchRecord(small, 2, 'needle'), summaryRecord], {}, [oversizeRecord(big)])

    expect(toolText(await grepTool({ pattern: 'needle', path: root }, root))).toBe(
      `\n${small}:\n  2: needle\n\n${skipNotice(1, [big])}`
    )
  })

  it('counts all seven skipped files but names only the first five', async () => {
    const files = Array.from({ length: 7 }, (_, index) => path.join(root, `f${index + 1}.txt`))
    mockRipgrep(
      [summaryRecord],
      { exitCode: 1 },
      files.map((file) => oversizeRecord(file))
    )

    expect(toolText(await grepTool({ pattern: 'needle' }, root))).toBe(
      `No matches found\n\n${skipNotice(7, files.slice(0, 5))}`
    )
  })

  it('reports only the count when the sampled path is outside the workspace', async () => {
    const outside = path.join(path.dirname(root), 'outside.txt')
    mockRipgrep([summaryRecord], { exitCode: 1 }, [oversizeRecord(outside)])

    expect(toolText(await grepTool({ pattern: 'needle' }, root))).toBe(`No matches found\n\n${skipNotice(1)}`)
  })

  it('counts only files strictly over the byte limit', async () => {
    const big = path.join(root, 'big.txt')
    mockRipgrep([summaryRecord], { exitCode: 1 }, [
      oversizeRecord(path.join(root, 'exact.txt'), 52_428_800),
      oversizeRecord(big)
    ])

    expect(toolText(await grepTool({ pattern: 'needle' }, root))).toBe(`No matches found\n\n${skipNotice(1, [big])}`)
  })

  it('parses Windows CRLF debug records and preserves spaces, colons and Unicode in sample paths', async () => {
    const filename = '大型 notes: 123 bytes.txt'
    mockRipgrep([summaryRecord], { exitCode: 1 }, [
      `rg: DEBUG|ignore::walk|C:\\a\\rg\\crates\\ignore\\src\\walk.rs:1998: ignoring ${filename}: 53477395 bytes\r\n`
    ])

    expect(toolText(await grepTool({ pattern: 'needle' }, root))).toBe(
      `No matches found\n\n${skipNotice(1, [path.join(root, filename)])}`
    )
  })

  it('preserves only the actual error and its continuation lines', async () => {
    const errorLines = ['rg: regex could not be compiled', '', 'default regex engine error:', 'error: unclosed group']
    mockRipgrep([], { exitCode: 2 }, [
      'rg: DEBUG|rg::flags::hiargs|crates/core/flags/hiargs.rs:380: error building Rust regex in hybrid mode:',
      'regex parse error:',
      '    (',
      '    ^',
      ...errorLines
    ])

    await expect(grepTool({ pattern: '(' }, root)).rejects.toThrow(new Error(`grep failed: ${errorLines.join('\n')}`))
  })

  it.each([
    {
      condition: 'truncation',
      matches: 101,
      result: { exitCode: null },
      notice: '(Results truncated to 100 matches. Consider using a more specific pattern or path.)'
    },
    {
      condition: 'timeout',
      matches: 1,
      result: { exitCode: null, timedOut: true },
      notice: '(Search stopped after 30s; results may be incomplete. Narrow the path or include pattern.)'
    },
    {
      condition: 'partial exit 2',
      matches: 1,
      result: { exitCode: 2 },
      notice: '(Some paths could not be searched; results may be incomplete.)'
    }
  ])('keeps the $condition notice before any size notice', async ({ matches, result, notice }) => {
    const small = path.join(root, 'small.txt')
    const big = path.join(root, 'big.txt')
    await fs.writeFile(small, 'needle')
    const records = Array.from({ length: matches }, (_, index) => matchRecord(small, index + 1, 'needle'))
    const expectedMatches = records.slice(0, 100).map((_, index) => `  ${index + 1}: needle`)
    const expected = `\n${small}:\n${expectedMatches.join('\n')}\n\n${notice}`

    const { spy } = mockRipgrep(records, result)
    expect(toolText(await grepTool({ pattern: 'needle' }, root))).toBe(expected)
    spy.mockRestore()
    mockRipgrep(records, result, [oversizeRecord(big)])
    expect(toolText(await grepTool({ pattern: 'needle' }, root))).toBe(`${expected}\n\n${skipNotice(1, [big])}`)
  })
})

describe.skipIf(!realRipgrepPath)('grep MCP real ripgrep integration', () => {
  const marker = 'MARKER_LINE_UNIQUE'
  const oversizedBytes = 52_428_801
  const tempDirs: string[] = []
  let root: string

  async function createTempDir() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grep-real-rg-'))
    tempDirs.push(tempDir)
    return fs.realpath(tempDir)
  }

  async function writeTextFixture(file: string, firstLine: string, size: number) {
    const head = `${firstLine}\n`
    const chunk = `${'x'.repeat(1023)}\n`.repeat(1024)
    const handle = await fs.open(file, 'w')
    try {
      await handle.writeFile(head)
      for (let remaining = size - head.length; remaining > 0; remaining -= chunk.length) {
        await handle.writeFile(chunk.slice(0, remaining))
      }
    } finally {
      await handle.close()
    }
    const bytes = (await fs.stat(file)).size
    console.info(JSON.stringify({ fixture: file, bytes }))
    expect(bytes).toBe(size)
  }

  beforeAll(() => {
    console.info(`RG_PATH: ${realRipgrepPath}`)
    console.info(execFileSync(realRipgrepPath!, ['--version'], { encoding: 'utf-8' }).trim())
  })

  beforeEach(async () => {
    root = await createTempDir()
  })

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((tempDir) => fs.rm(tempDir, { recursive: true, force: true })))
  })

  it('reports the skip twice and finds line 1 when searching the same file directly (issue #26757)', async () => {
    const big = path.join(root, 'big.txt')
    await writeTextFixture(big, marker, oversizedBytes)
    const expected = `No matches found\n\n${skipNotice(1, [big])}`

    for (const [target, text] of [
      [root, expected],
      [root, expected],
      [big, `\n${big}:\n  1: ${marker}`]
    ]) {
      const args = { pattern: marker, path: target }
      const result = await callBuiltinTool(() => createFileSystemServer(root), 'grep', args)
      console.info(JSON.stringify({ tool: 'grep', args, result }))
      expect(result.isError).toBeFalsy()
      expect(toolText(result)).toBe(text)
    }
  })

  it('searches a file exactly at the size limit during directory traversal', async () => {
    const exact = path.join(root, 'exact.txt')
    await writeTextFixture(exact, 'BOUNDARY_MARKER', 52_428_800)

    expect(toolText(await grepTool({ pattern: 'BOUNDARY_MARKER', path: root }, root))).toBe(
      `\n${exact}:\n  1: BOUNDARY_MARKER`
    )
  })

  it('returns a small-file match alongside the oversized-file skip notice', async () => {
    const big = path.join(root, 'big.txt')
    const small = path.join(root, 'small.txt')
    await writeTextFixture(big, marker, oversizedBytes)
    await fs.writeFile(small, `first line\n${marker}\n`)

    expect(toolText(await grepTool({ pattern: marker, path: root }, root))).toBe(
      `\n${small}:\n  2: ${marker}\n\n${skipNotice(1, [big])}`
    )
  })

  it('respects gitignore, include precedence, and unfollowed symlinks for oversized skips', async () => {
    execFileSync('git', ['init', '-q', root])
    await fs.writeFile(path.join(root, '.gitignore'), 'ignored-big.txt\n')
    const ignoredBig = path.join(root, 'ignored-big.txt')
    await writeTextFixture(ignoredBig, marker, oversizedBytes)
    const outside = path.join(await createTempDir(), 'outside.txt')
    await writeTextFixture(outside, marker, oversizedBytes)
    await fs.symlink(outside, path.join(root, 'outside.md'), 'file')

    const args = { pattern: marker, path: root }
    expect(toolText(await grepTool(args, root))).toBe('No matches found')
    expect(toolText(await grepTool({ ...args, include: '*.md' }, root))).toBe('No matches found')
    expect(toolText(await grepTool({ ...args, include: '*.txt' }, root))).toBe(
      `No matches found\n\n${skipNotice(1, [ignoredBig])}`
    )

    const excluded = path.join(root, 'excluded.txt')
    await writeTextFixture(excluded, marker, oversizedBytes)
    expect(toolText(await grepTool(args, root))).toBe(`No matches found\n\n${skipNotice(1, [excluded])}`)
    expect(toolText(await grepTool({ ...args, include: '*.md' }, root))).toBe('No matches found')
  })

  it.each([
    { name: 'regex', args: { pattern: '(' }, diagnostic: /unclosed group|missing closing parenthesis/ },
    { name: 'glob', args: { pattern: 'foo', include: '[unclosed' }, diagnostic: /unclosed character class/ }
  ])('preserves the real $name error without debug lines', async ({ args, diagnostic }) => {
    const result = await callBuiltinTool(() => createFileSystemServer(root), 'grep', { ...args, path: root })
    expect(result.isError).toBe(true)
    const text = toolText(result)
    expect(text).toMatch(/^grep failed: rg: /)
    expect(text).toMatch(diagnostic)
    expect(text).not.toMatch(/rg: DEBUG\||hybrid mode/)
  })
})
