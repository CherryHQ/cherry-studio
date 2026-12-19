import fs from 'fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'os'
import path from 'path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { tryTestRipgrepPath } from '@main/services/file/tree/__tests__/ripgrepTestUtils'
import * as binaryResolver from '@main/utils/binaryResolver'

import { callBuiltinTool, toolText } from '../../__tests__/builtinMcpClient'
import { createFileSystemServer } from '../server'
import * as types from '../types'

const hasRealRipgrep = spawnSync('rg', ['--version'], { stdio: 'ignore' }).status === 0

function extractIncludeGlobs(rgArgs: string[]): string[] {
  const globs: string[] = []
  for (let i = 0; i < rgArgs.length - 1; i++) {
    if (rgArgs[i] === '--glob' && !rgArgs[i + 1].startsWith('!')) {
      globs.push(rgArgs[i + 1])
    }
  }
  return globs
}

async function grepTool(args: Record<string, unknown>, root: string) {
  const result = await callBuiltinTool(() => createFileSystemServer(root), 'grep', args)
  if (result.isError) throw new Error(toolText(result))
  return result
}

const getTextContent = toolText

function mockRipgrep(lines: string[], result: Partial<types.RipgrepStreamResult> = {}) {
  const progress = { yielded: 0 }
  const spy = vi.spyOn(types, 'streamRipgrep').mockImplementation(async () => ({
    lines: (async function* () {
      for (const line of lines) {
        progress.yielded++
        yield line
      }
    })(),
    result: Promise.resolve({ started: true, exitCode: 0, stderr: '', timedOut: false, ...result })
  }))
  return { spy, progress }
}

function matchRecord(file: string, line: number, text: string) {
  return JSON.stringify({
    type: 'match',
    data: { path: { text: file }, lines: { text: `${text}\n` }, line_number: line }
  })
}

const summaryRecord = JSON.stringify({ type: 'summary', data: {} })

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

  it('keeps brace alternations intact instead of splitting on commas inside braces', async () => {
    const workspaceRoot = await createTempDir('grep-include-braces-root-')
    const { spy: streamRipgrepSpy } = mockRipgrep([summaryRecord], { exitCode: 1 })

    await grepTool({ pattern: 'needle', path: workspaceRoot, include: '*.{ts,tsx}' }, workspaceRoot)

    expect(extractIncludeGlobs(streamRipgrepSpy.mock.calls[0][0])).toEqual(['*.{ts,tsx}'])
  })

  it('splits multiple include globs while preserving nested braces', async () => {
    const workspaceRoot = await createTempDir('grep-include-nested-braces-root-')
    const { spy: streamRipgrepSpy } = mockRipgrep([summaryRecord], { exitCode: 1 })

    await grepTool(
      { pattern: 'needle', path: workspaceRoot, include: '*.{ts,tsx}, *.{j{s,sx},md}, *.json' },
      workspaceRoot
    )

    expect(extractIncludeGlobs(streamRipgrepSpy.mock.calls[0][0])).toEqual(['*.{ts,tsx}', '*.{j{s,sx},md}', '*.json'])
  })

  it('preserves commas inside character classes including leading closing brackets and braces', async () => {
    const workspaceRoot = await createTempDir('grep-include-char-class-root-')
    const { spy: streamRipgrepSpy } = mockRipgrep([summaryRecord], { exitCode: 1 })

    await grepTool(
      { pattern: 'needle', path: workspaceRoot, include: '[a,b].ts, [],c].txt, [!],d].txt, [{]e.txt, *.js' },
      workspaceRoot
    )

    expect(extractIncludeGlobs(streamRipgrepSpy.mock.calls[0][0])).toEqual([
      '[a,b].ts',
      '[],c].txt',
      '[!],d].txt',
      '[{]e.txt',
      '*.js'
    ])
  })

  it('ignores empty segments around include commas', async () => {
    const workspaceRoot = await createTempDir('grep-include-empty-segments-root-')
    const { spy: streamRipgrepSpy } = mockRipgrep([summaryRecord], { exitCode: 1 })

    await grepTool({ pattern: 'needle', path: workspaceRoot, include: ' , *.ts , , *.js , ' }, workspaceRoot)

    expect(extractIncludeGlobs(streamRipgrepSpy.mock.calls[0][0])).toEqual(['*.ts', '*.js'])
  })

  it.runIf(hasRealRipgrep)('matches files with real ripgrep when include uses brace alternations', async () => {
    const workspaceRoot = await createTempDir('grep-include-real-rg-root-')
    await Promise.all([
      fs.writeFile(path.join(workspaceRoot, 'match.ts'), 'needle'),
      fs.writeFile(path.join(workspaceRoot, 'match.tsx'), 'needle'),
      fs.writeFile(path.join(workspaceRoot, 'match.js'), 'needle'),
      fs.writeFile(path.join(workspaceRoot, 'match.md'), 'needle')
    ])

    const text = getTextContent(
      await grepTool({ pattern: 'needle', path: workspaceRoot, include: '*.{ts,tsx}, *.md' }, workspaceRoot)
    )

    expect(text).toContain('match.ts')
    expect(text).toContain('match.tsx')
    expect(text).toContain('match.md')
    expect(text).not.toContain('match.js')
  })

  const rgPath = tryTestRipgrepPath()

  it('reports denied search-directory entry and finds the match once entry is restored', async ({ skip }) => {
    if (process.platform === 'win32') return skip('Windows does not enforce POSIX directory mode bits')
    if (!rgPath) return skip('A real ripgrep binary is required to verify recovery')
    vi.spyOn(binaryResolver, 'getBinaryPath').mockResolvedValue(rgPath)

    const root = await fs.realpath(await createTempDir('grep-directory-permission-'))
    const searchDir = path.join(root, 'search')
    const matchedFile = path.join(searchDir, 'match.txt')
    const matchText = 'unique permission fixture match'
    await fs.mkdir(searchDir, { mode: 0o700 })
    await fs.writeFile(matchedFile, `first line\n${matchText}\n`)
    const args = { pattern: matchText, path: searchDir }

    try {
      await fs.chmod(searchDir, 0o600)
      await fs.access(searchDir, fs.constants.X_OK).then(
        () => skip('Directory mode bits do not deny entry for this user'),
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error
        }
      )

      const denied = await callBuiltinTool(() => createFileSystemServer(root), 'grep', args)
      const deniedText = getTextContent(denied)
      expect(denied.isError).toBe(true)
      expect(deniedText).toContain('Permission denied entering search directory')
      expect(deniedText).toContain(searchDir)
      expect(deniedText).not.toContain('the bundled ripgrep binary could not be started')
      expect(deniedText).not.toContain('No matches found')

      await fs.chmod(searchDir, 0o700)
      const recoveredText = getTextContent(await grepTool(args, root))
      expect(recoveredText).toContain(matchedFile)
      expect(recoveredText).toContain(`2: ${matchText}`)
    } finally {
      await fs.chmod(searchDir, 0o700)
    }
  })

  it.for(['missing', 'non-executable'])(
    'reports a bundled ripgrep launch failure for a %s binary in an enterable directory',
    async (kind, { skip }) => {
      if (kind === 'non-executable' && process.platform === 'win32') {
        return skip('Windows does not enforce POSIX executable mode bits')
      }
      const root = await fs.realpath(await createTempDir('grep-binary-launch-'))
      const binary = path.join(root, 'rg')
      if (kind === 'non-executable') await fs.writeFile(binary, '', { mode: 0o600 })
      vi.spyOn(binaryResolver, 'getBinaryPath').mockResolvedValue(binary)

      const result = await callBuiltinTool(() => createFileSystemServer(root), 'grep', {
        pattern: 'needle',
        path: root
      })
      const errorText = getTextContent(result)
      expect(result.isError).toBe(true)
      expect(errorText).toContain('grep is unavailable: the bundled ripgrep binary could not be started')
      expect(errorText).not.toContain('Permission denied entering search directory')
    }
  )

  it.skipIf(!rgPath)('matches path-scoped include patterns relative to the searched directory', async () => {
    vi.spyOn(binaryResolver, 'getBinaryPath').mockResolvedValue(rgPath!)
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'grep-path-include-')))
    tempDirs.push(root)
    await Promise.all([
      fs.mkdir(path.join(root, 'src', 'nested'), { recursive: true }),
      fs.mkdir(path.join(root, 'other'), { recursive: true })
    ])
    const srcTop = path.join(root, 'src', 'a.ts')
    const srcNested = path.join(root, 'src', 'nested', 'b.ts')
    const otherFile = path.join(root, 'other', 'c.ts')
    const rootFile = path.join(root, 'root.ts')
    await Promise.all([
      fs.writeFile(srcTop, 'needle'),
      fs.writeFile(srcNested, 'needle'),
      fs.writeFile(otherFile, 'needle'),
      fs.writeFile(rootFile, 'needle')
    ])

    const rootText = getTextContent(await grepTool({ pattern: 'needle', path: root, include: 'src/*.ts' }, root))
    expect(rootText).toContain(srcTop)
    expect(rootText).not.toContain(srcNested)
    expect(rootText).not.toContain(otherFile)
    expect(rootText).not.toContain(rootFile)

    const subText = getTextContent(
      await grepTool({ pattern: 'needle', path: path.join(root, 'src'), include: 'nested/*.ts' }, root)
    )
    expect(subText).toContain(srcNested)
    expect(subText).not.toContain(srcTop)
  })

  it.skipIf(!rgPath)('excludes default ignored directories both with and without include globs', async () => {
    vi.spyOn(binaryResolver, 'getBinaryPath').mockResolvedValue(rgPath!)
    // Create temp workspaces outside the repo so `.gitignore` does not mask missing `--glob` exclusions.
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'grep-default-excludes-')))
    tempDirs.push(root)
    await Promise.all([
      fs.mkdir(path.join(root, 'src'), { recursive: true }),
      fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true }),
      fs.mkdir(path.join(root, '.git'), { recursive: true }),
      fs.mkdir(path.join(root, 'dist'), { recursive: true }),
      fs.mkdir(path.join(root, 'build'), { recursive: true }),
      fs.mkdir(path.join(root, '__pycache__'), { recursive: true })
    ])
    const kept = path.join(root, 'src', 'a.ts')
    const excluded = [
      path.join(root, 'node_modules', 'top.ts'),
      path.join(root, 'node_modules', 'pkg', 'deep.ts'),
      path.join(root, '.git', 'config.ts'),
      path.join(root, 'dist', 'bundle.ts'),
      path.join(root, 'build', 'out.ts'),
      path.join(root, '__pycache__', 'mod.ts')
    ]
    await Promise.all([fs.writeFile(kept, 'needle'), ...excluded.map((filePath) => fs.writeFile(filePath, 'needle'))])

    const noIncludeText = getTextContent(await grepTool({ pattern: 'needle', path: root }, root))
    expect(noIncludeText).toContain(kept)
    for (const filePath of excluded) {
      expect(noIncludeText).not.toContain(filePath)
    }

    const withIncludeText = getTextContent(await grepTool({ pattern: 'needle', path: root, include: '*.ts' }, root))
    expect(withIncludeText).toContain(kept)
    for (const filePath of excluded) {
      expect(withIncludeText).not.toContain(filePath)
    }
  })
})
