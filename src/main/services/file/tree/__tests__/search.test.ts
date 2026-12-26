import type * as NodeChildProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import type * as NodeFs from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AbsoluteFilePath } from '@shared/types/file'

import { tryTestRipgrepPath } from './ripgrepTestUtils'

const ripgrepAvailable = tryTestRipgrepPath() !== null

// Hoisted mocks for the two `node:fs` surfaces `search.ts` consults:
//   - `existsSync` drives ripgrep binary discovery
//   - `promises.stat` and `promises.readdir` drive root-path error branches
// Every other export passes through to the real implementation via the
// `vi.mock` factory below, so the happy-path tests below keep exercising
// real fs / real ripgrep without per-test setup.
const mockExistsSync = vi.hoisted(() => vi.fn())
const mockPromisesStat = vi.hoisted(() => vi.fn())
const mockPromisesReaddir = vi.hoisted(() => vi.fn())
const mockSpawn = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>()
  return {
    ...actual,
    spawn: mockSpawn
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    existsSync: mockExistsSync,
    promises: {
      ...actual.promises,
      stat: mockPromisesStat,
      readdir: mockPromisesReaddir
    }
  }
})

// Production resolves ripgrep via BinaryManager (`getBinaryPath('rg')`), which
// reads cherry.bin / mise shims — neither is populated under vitest. Point it
// at the test ripgrep binary so scans spawn a real ripgrep; `existsSync` (mocked
// above) still governs the "binary not available" branch.
vi.mock('@main/utils/binaryResolver', async () => {
  const { tryTestRipgrepPath } = await import('./ripgrepTestUtils')
  // When ripgrep is unavailable, return a non-existent sentinel path so
  // `resolveRipgrepBinary`'s existsSync check (not testRipgrepPath) governs
  // binary availability — keeping the error-path test's assertion correct.
  const resolvedRgPath = tryTestRipgrepPath() ?? '/nonexistent/rg'
  return {
    getBinaryPath: async (name?: string) => (name === 'rg' ? resolvedRgPath : (name ?? ''))
  }
})

vi.mock('@main/utils/binaryEnv', () => ({
  getBinaryExecutionEnv: () => ({})
}))

const { listDirectory, listDirectoryEntries } = await import('../search')

beforeEach(async () => {
  // Default the spies to real-process / real-fs passthrough so the happy-path
  // suites below keep operating on actual tmp directories + the vendored
  // ripgrep binary. Individual error-path tests override per-call.
  const actual = await vi.importActual<typeof NodeFs>('node:fs')
  const actualChildProcess = await vi.importActual<typeof NodeChildProcess>('node:child_process')
  mockExistsSync.mockReset()
  mockPromisesStat.mockReset()
  mockPromisesReaddir.mockReset()
  mockSpawn.mockReset()
  mockExistsSync.mockImplementation((p: NodeFs.PathLike) => actual.existsSync(p))
  mockPromisesStat.mockImplementation((p: string) => actual.promises.stat(p))
  mockPromisesReaddir.mockImplementation(actual.promises.readdir)
  mockSpawn.mockImplementation(actualChildProcess.spawn)
})

const mockRipgrepResultOnce = ({
  exitCode,
  stdoutChunks = [],
  stderr = ''
}: {
  exitCode: number
  stdoutChunks?: (string | Buffer)[]
  stderr?: string
}) => {
  const child = new EventEmitter() as ReturnType<typeof NodeChildProcess.spawn>
  const stdoutStream = new PassThrough()
  const stderrStream = new PassThrough()
  child.stdout = stdoutStream
  child.stderr = stderrStream
  mockSpawn.mockImplementationOnce(() => {
    queueMicrotask(() => {
      for (const chunk of stdoutChunks) stdoutStream.write(chunk)
      stdoutStream.end()
      stderrStream.end(stderr)
      child.emit('close', exitCode, null)
    })
    return child
  })
}

const createMockRipgrepChild = (
  exitCode: number,
  { stdout = '', stderr = '' }: { stdout?: string; stderr?: string } = {}
): NodeChildProcess.ChildProcessWithoutNullStreams => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough()
  })

  queueMicrotask(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout))
    if (stderr) child.stderr.emit('data', Buffer.from(stderr))
    child.emit('close', exitCode, null)
  })

  return child as unknown as NodeChildProcess.ChildProcessWithoutNullStreams
}

/**
 * Builds `choiceLevels` nested levels where each level offers the real next
 * directory plus two symlinks to it, so `--follow` enumerates
 * `3 ** choiceLevels` lexical paths for the single `target.md` at the bottom.
 * Returns the real target path and every lexical row (relative, `./`-style).
 */
const createNestedAliasFixture = async (
  root: string,
  choiceLevels: number
): Promise<{ targetPath: string; rows: string[] }> => {
  const levelDirs: string[] = []
  let current = root
  for (let i = 0; i <= choiceLevels; i++) {
    current = path.join(current, `d${i}`)
    await mkdir(current)
    levelDirs.push(current)
  }
  for (let i = 1; i <= choiceLevels; i++) {
    await symlink(levelDirs[i], path.join(levelDirs[i - 1], `s${i}a`), 'junction')
    await symlink(levelDirs[i], path.join(levelDirs[i - 1], `s${i}b`), 'junction')
  }
  const targetPath = path.join(levelDirs[choiceLevels], 'target.md')
  await writeFile(targetPath, 'payload')

  let prefixes = ['d0']
  for (let i = 1; i <= choiceLevels; i++) {
    const next: string[] = []
    for (const prefix of prefixes) {
      next.push(`${prefix}/d${i}`, `${prefix}/s${i}a`, `${prefix}/s${i}b`)
    }
    prefixes = next
  }
  return {
    targetPath: targetPath.replace(/\\/g, '/'),
    rows: prefixes.map((prefix) => `./${prefix}/target.md`)
  }
}

const writeMany = async (root: string, count: number, prefix = 'file', ext = '.txt'): Promise<string[]> => {
  const created: string[] = []
  for (let i = 0; i < count; i++) {
    const name = `${prefix}-${String(i).padStart(3, '0')}${ext}`
    const p = path.join(root, name)
    await writeFile(p, `payload ${i}`)
    created.push(p.replace(/\\/g, '/'))
  }
  return created
}

describe.skipIf(!ripgrepAvailable)('listDirectory (list mode, no searchPattern)', () => {
  let tmp: string
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-search-list-'))
  })
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('returns every entry — no silent truncation at the legacy 20-cap default', async () => {
    // 75 files exercises the > 50 threshold called out in the PR plan and
    // would have been chopped to 20 under the old `maxEntries` default.
    await writeMany(tmp, 75)
    const results = await listDirectory(tmp)
    expect(results.length).toBe(75)
  })

  it.each(['.cache', 'build'])(
    'lists files below an excluded ancestor %s while excluding matching children',
    async (ancestor) => {
      const root = path.join(tmp, ancestor, 'notes')
      await mkdir(path.join(root, 'build'), { recursive: true })
      await writeFile(path.join(root, 'visible-note.md'), 'saved note')
      await writeFile(path.join(root, '.hidden.md'), 'hidden')
      await writeFile(path.join(root, 'build', 'generated.md'), 'generated')

      expect(await listDirectory(root, { includeDirectories: false })).toEqual([
        path.join(root, 'visible-note.md').replace(/\\/g, '/')
      ])
    }
  )

  it('lists nested directories and files alongside top-level entries', async () => {
    await writeFile(path.join(tmp, 'root.md'), 'root')
    await mkdir(path.join(tmp, 'sub'))
    await writeFile(path.join(tmp, 'sub', 'inner.md'), 'inner')

    const results = await listDirectory(tmp)
    const basenames = results.map((p) => path.basename(p))
    expect(basenames).toContain('root.md')
    expect(basenames).toContain('inner.md')
    expect(basenames).toContain('sub')
  })

  it('omits hidden files by default and surfaces them when includeHidden=true', async () => {
    await writeFile(path.join(tmp, 'visible.txt'), '1')
    await writeFile(path.join(tmp, '.hidden'), '2')

    const defaultRun = await listDirectory(tmp)
    expect(defaultRun.some((p) => p.endsWith('/.hidden'))).toBe(false)

    const withHidden = await listDirectory(tmp, { includeHidden: true })
    expect(withHidden.some((p) => p.endsWith('/.hidden'))).toBe(true)
  })

  it('honors maxDepth=1 by skipping nested-tree contents', async () => {
    await writeFile(path.join(tmp, 'top.md'), 'top')
    await mkdir(path.join(tmp, 'sub'))
    await writeFile(path.join(tmp, 'sub', 'nested.md'), 'nested')

    const results = await listDirectory(tmp, { maxDepth: 1 })
    const basenames = results.map((p) => path.basename(p))
    expect(basenames).toContain('top.md')
    expect(basenames).not.toContain('nested.md')
  })

  it('follows symlink-to-directory entries and their content by default', async () => {
    await writeFile(path.join(tmp, 'root.md'), 'root')
    const target = path.join(tmp, 'real')
    await mkdir(target)
    await writeFile(path.join(target, 'inner.md'), 'inner')
    // `junction` works on Windows without elevated privileges and behaves
    // like a directory symlink on POSIX for this test.
    await symlink(target, path.join(tmp, 'linked'), 'junction')

    const results = await listDirectory(tmp)
    const normalized = results.map((p) => p.replace(/\\/g, '/'))
    expect(normalized).toContain(path.join(tmp, 'linked').replace(/\\/g, '/'))
    expect(normalized).toContain(path.join(tmp, 'linked', 'inner.md').replace(/\\/g, '/'))
  })

  it('skips symlink entries when followSymlinks=false', async () => {
    const target = path.join(tmp, 'real')
    await mkdir(target)
    await writeFile(path.join(target, 'inner.md'), 'inner')
    await symlink(target, path.join(tmp, 'linked'), 'junction')

    const results = await listDirectory(tmp, { followSymlinks: false })
    const normalized = results.map((p) => p.replace(/\\/g, '/'))
    expect(normalized).not.toContain(path.join(tmp, 'linked').replace(/\\/g, '/'))
    expect(normalized).not.toContain(path.join(tmp, 'linked', 'inner.md').replace(/\\/g, '/'))
  })

  it('terminates on link cycles without hanging', async () => {
    const sub = path.join(tmp, 'sub')
    await mkdir(sub)
    await writeFile(path.join(sub, 'inner.md'), 'inner')
    await symlink(tmp, path.join(sub, 'loop'), 'junction')

    const results = await listDirectory(tmp, { maxDepth: 10 })
    const normalized = results.map((p) => p.replace(/\\/g, '/'))
    // The cycle link itself is listed, but recursion stops — no infinite
    // `sub/loop/sub/loop/...` expansion.
    expect(normalized).toContain(path.join(sub, 'loop').replace(/\\/g, '/'))
    expect(normalized.filter((p) => p.includes('loop/sub'))).toEqual([])
  })

  it('loads an empty tree for a dangling link with no regular files (depth 1)', async () => {
    // Workspace Files panel depth: base `rg --files` exits 1 (no matches),
    // head `--follow` exits 2 with empty stdout + ENOENT stderr. Must not
    // throw — the directory walk skips the dangling link.
    await symlink(path.join(tmp, 'missing-target'), path.join(tmp, 'dangling'), 'junction')

    const results = await listDirectory(tmp, { maxDepth: 1 })
    expect(results).toEqual([])
  })

  it('preserves a top-level cycle entry with no regular files (depth 1)', async () => {
    // Same zero-file shape as above but with a self-cycle: `rg --follow`
    // exits 2 (`File system loop found ... points to an ancestor`) with empty
    // stdout. The walk must still list the cycle entry without recursing.
    await symlink(tmp, path.join(tmp, 'loop'), 'junction')

    const results = await listDirectory(tmp, { maxDepth: 1 })
    const normalized = results.map((p) => p.replace(/\\/g, '/'))
    expect(normalized).toContain(path.join(tmp, 'loop').replace(/\\/g, '/'))
  })
})

describe.skipIf(!ripgrepAvailable)('listDirectory (search mode, fuzzy + maxEntries)', () => {
  let tmp: string
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-search-search-'))
  })
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it.each([
    { searchPattern: 'README', git: false },
    { searchPattern: 'README', git: true },
    { searchPattern: 'dR', git: false },
    { searchPattern: 'dR', git: true }
  ])('honors nested gitignore exceptions for $searchPattern (git=$git)', async ({ searchPattern, git }) => {
    if (git) await mkdir(path.join(tmp, '.git'))
    await mkdir(path.join(tmp, 'docs'))
    await writeFile(path.join(tmp, '.gitignore'), '*.md\n')
    await writeFile(path.join(tmp, 'docs', '.gitignore'), '!README.md\n')
    await writeFile(path.join(tmp, 'README.md'), 'ignored')
    await writeFile(path.join(tmp, 'docs', 'DRAFT.md'), 'ignored')
    await writeFile(path.join(tmp, 'docs', 'README.md'), 'included')

    expect(await listDirectory(tmp, { includeDirectories: false, searchPattern })).toEqual([
      path.join(tmp, 'docs', 'README.md').replace(/\\/g, '/')
    ])
  })

  it('finds files below an excluded ancestor during fuzzy search', async () => {
    const root = path.join(tmp, '.cache', 'notes')
    await mkdir(path.join(root, 'build'), { recursive: true })
    await writeFile(path.join(root, 'target-note.md'), 'saved note')
    await writeFile(path.join(root, '.hidden-target-note.md'), 'hidden note')
    await writeFile(path.join(root, 'build', 'target-generated.md'), 'generated')
    expect(await listDirectory(root, { includeDirectories: false, searchPattern: 'trgtn' })).toEqual([
      path.join(root, 'target-note.md').replace(/\\/g, '/')
    ])
  })

  it('allows hidden fuzzy candidates only when explicitly requested', async () => {
    const root = path.join(tmp, '.cache', 'notes')
    await mkdir(root, { recursive: true })
    await writeFile(path.join(root, '.hidden-target.md'), 'hidden note')

    expect(
      await listDirectory(root, { includeDirectories: false, includeHidden: true, searchPattern: 'trgt' })
    ).toEqual([path.join(root, '.hidden-target.md').replace(/\\/g, '/')])
  })

  it('caps results at the caller-supplied maxEntries', async () => {
    // 12 files share the "update" stem; caller asks for 5.
    for (let i = 0; i < 12; i++) {
      await writeFile(path.join(tmp, `updater-${i}.ts`), 'x')
    }
    const results = await listDirectory(tmp, {
      searchPattern: 'updater',
      maxEntries: 5
    })
    expect(results.length).toBe(5)
    for (const file of results) {
      expect(path.basename(file)).toMatch(/updater/)
    }
  })

  it('ranks filename-prefix matches above unrelated paths', async () => {
    await writeFile(path.join(tmp, 'updater.ts'), 'a')
    await writeFile(path.join(tmp, 'unrelated.ts'), 'b')
    await mkdir(path.join(tmp, 'misc'))
    await writeFile(path.join(tmp, 'misc', 'inner-updater.ts'), 'c')

    const results = await listDirectory(tmp, {
      searchPattern: 'updater',
      maxEntries: 10
    })

    expect(results[0]).toMatch(/updater\.ts$/)
    expect(results.some((p) => p.endsWith('unrelated.ts'))).toBe(false)
  })

  it('finds a file when a UTF-8 character spans two ripgrep chunks', async () => {
    const filename = '报表.md'
    await writeFile(path.join(tmp, filename), '')
    const bytes = Buffer.from(`${filename}\n`)
    mockRipgrepResultOnce({ exitCode: 0, stdoutChunks: [bytes.subarray(0, 1), bytes.subarray(1)] })

    expect(await listDirectoryEntries(tmp, { includeDirectories: false, searchPattern: '报表' })).toEqual([
      { path: path.join(tmp, filename).replace(/\\/g, '/'), isDirectory: false }
    ])
  })

  it('keeps valid files when ripgrep reports a non-fatal traversal error', async () => {
    const validFile = path.join(tmp, 'readable.md').replace(/\\/g, '/')
    await writeFile(validFile, 'readable')

    mockRipgrepResultOnce({
      exitCode: 2,
      stdoutChunks: [`${validFile}\n`],
      stderr: 'rg: locked-directory: Access is denied. (os error 5)\n'
    })

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeDirectories: false,
        searchPattern: 'readable'
      })
    ).resolves.toEqual([validFile])
  })

  it('rejects a ripgrep traversal error without usable files', async () => {
    mockRipgrepResultOnce({
      exitCode: 2,
      stderr: 'rg: locked-directory: Access is denied. (os error 5)\n'
    })

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeDirectories: false,
        searchPattern: 'readable'
      })
    ).rejects.toThrow(/Ripgrep failed with exit code 2:.*Access is denied/)
  })

  it('tolerates a dangling-link traversal error without usable files (list mode)', async () => {
    // Head `--follow` with a top-level dangling link and no regular files
    // exits 2 with empty stdout + ENOENT stderr. Must degrade to an empty
    // file list (directories still come from the walk) instead of throwing.
    mockRipgrepResultOnce({
      exitCode: 2,
      stdoutChunks: [],
      stderr: 'rg: ./dangling: The system cannot find the file specified. (os error 2)\n'
    })

    await expect(
      listDirectory(tmp, {
        includeDirectories: false,
        searchPattern: '.'
      })
    ).resolves.toEqual([])
  })

  it('tolerates a filesystem-loop traversal error without usable files (fuzzy mode)', async () => {
    // Same zero-file shape via the fuzzy path: `searchFuzzyFiles` shares the
    // `getUsableRipgrepOutput` error path and must not fail the search.
    mockRipgrepResultOnce({
      exitCode: 2,
      stdoutChunks: [],
      stderr: 'rg: File system loop found: ./loop points to an ancestor .\n'
    })

    await expect(
      listDirectory(tmp, {
        includeFiles: true,
        includeDirectories: false,
        searchPattern: 'loop'
      })
    ).resolves.toEqual([])
  })

  it('preserves exact matches beyond any enumeration window (no pre-ranking truncation)', async () => {
    // Regression for the 5,000-entry cap: an exact filename emitted after row
    // 5,000 must still match. Results honor the caller's maxEntries only.
    const total = 6000
    const targetIndex = 5999
    const lines =
      Array.from({ length: total }, (_, i) => `${tmp.replace(/\\/g, '/')}/alias-${String(i).padStart(4, '0')}.md`).join(
        '\n'
      ) + '\n'
    mockRipgrepResultOnce({ exitCode: 0, stdoutChunks: [lines], stderr: '' })

    const results = await listDirectory(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: `alias-${String(targetIndex).padStart(4, '0')}`,
      maxEntries: 6000
    })
    expect(results).toContain(`${tmp.replace(/\\/g, '/')}/alias-${String(targetIndex).padStart(4, '0')}.md`)
  })

  it('rejects permission errors even when the path contains a recoverable phrase', async () => {
    // `rg: ./logs from os error 2: Permission denied (os error 13)` must not
    // be misclassified as a dangling link just because the filename contains
    // `os error 2`. The trailing diagnostic code is authoritative.
    mockRipgrepResultOnce({
      exitCode: 2,
      stdoutChunks: [],
      stderr: 'rg: ./logs from os error 2: Permission denied (os error 13)\n'
    })

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeDirectories: false,
        searchPattern: 'logs'
      })
    ).rejects.toThrow(/Ripgrep failed with exit code 2/)
  })

  it('tolerates macOS ELOOP (os error 62) without usable files (fuzzy mode)', async () => {
    // Pinned ripgrep 14.1.1 emits `Too many levels of symbolic links
    // (os error 62)` on macOS for nested symlink loops with empty stdout.
    // Must degrade to an empty file list (directories still come from the
    // walk) instead of rejecting the default Files search.
    mockRipgrepResultOnce({
      exitCode: 2,
      stdoutChunks: [],
      stderr: 'rg: ./nested/loop-a: Too many levels of symbolic links (os error 62)\n'
    })

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeFiles: true,
        includeDirectories: false,
        searchPattern: 'query'
      })
    ).resolves.toEqual([])
  })

  it('rejects fatal errors even when the path contains a recoverable phrase', async () => {
    // A directory named `file system loop` must not turn
    // `File name too long (os error 63)` into a recoverable link error.
    // Only the diagnostic after the final `: ` is matched; the path prefix
    // is ignored. Same-length `file system tree` control restores the same
    // rejection, proving the pathname is not consulted.
    for (const dirname of ['file system loop', 'file system tree']) {
      mockRipgrepResultOnce({
        exitCode: 2,
        stdoutChunks: [],
        stderr: `rg: ./${dirname}/overlong-child: File name too long (os error 63)\n`
      })

      await expect(
        listDirectory(tmp as AbsoluteFilePath, {
          includeFiles: true,
          includeDirectories: false,
          searchPattern: 'query'
        })
      ).rejects.toThrow(/Ripgrep failed with exit code 2/)
    }
  })

  it('tolerates a loop diagnostic whose ancestor path contains ": " (macOS)', async () => {
    // Pinned ripgrep 14.1.1 reports `rg: File system loop found:
    // ./sub: x/loop points to an ancestor ./sub: x` when the ancestor path
    // itself contains `: `. Splitting on the last `: ` would truncate the
    // diagnostic to `x` and reject the default Files search; the anchored
    // `File system loop found:` prefix keeps the whole cycle diagnostic.
    mockRipgrepResultOnce({
      exitCode: 2,
      stdoutChunks: [],
      stderr: 'rg: File system loop found: ./sub: x/loop points to an ancestor ./sub: x\n'
    })

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeFiles: true,
        includeDirectories: false,
        searchPattern: 'query'
      })
    ).resolves.toEqual([])
  })

  it('tolerates an anchored loop diagnostic whose link name contains "Permission denied: "', async () => {
    // Pinned ripgrep 14.1.1 reports `rg: File system loop found:
    // ./sub/Permission denied: retry points to an ancestor ./sub` for a
    // cyclic symlink with that name and no eligible files. The anchored
    // cycle prefix must win over the permission text embedded in the link
    // name; a genuine permission diagnostic still rejects (covered above).
    mockRipgrepResultOnce({
      exitCode: 2,
      stdoutChunks: [],
      stderr: 'rg: File system loop found: ./sub/Permission denied: retry points to an ancestor ./sub\n'
    })

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeFiles: true,
        includeDirectories: false,
        searchPattern: 'query'
      })
    ).resolves.toEqual([])
  })

  it('collapses nested-alias rows for one file to a single fuzzy result (real ripgrep)', async () => {
    // 6 choice levels make `--follow` emit 729 lexical rows for one file.
    // Fuzzy search keeps only the best-scoring path per canonical target,
    // so the alias flood cannot fill the ranking with copies of one file.
    const { targetPath } = await createNestedAliasFixture(tmp, 6)

    const results = await listDirectory(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: 'target',
      maxEntries: 200
    })

    expect(results).toHaveLength(1)
    expect(results[0]).toContain('target.md')
    expect(targetPath).toContain('target.md')
  })

  it('continues consuming alias-amplified output and preserves distinct matches', async () => {
    // 6 choice levels produce 729 rows for one canonical file. Consumption
    // is streamed and duplicates are skipped, but consumption never stops
    // early: unrelated distinct matches emitted later must still be found
    // (no pre-ranking truncation — see the distinct-match contract). A
    // smaller fixture keeps the Windows run under the per-test timeout;
    // the 5,000-duplicate mocked test below covers the large-count case.
    const { rows, targetPath } = await createNestedAliasFixture(tmp, 6)
    expect(rows.length).toBe(729)

    const kill = vi.fn()
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill
    })
    mockSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.write(`${rows.join('\n')}\n`)
        child.stdout.end()
        child.stderr.end()
        child.emit('close', 0, null)
      })
      return child
    })

    const results = await listDirectory(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: 'target',
      maxEntries: 200
    })

    expect(kill).not.toHaveBeenCalled()
    expect(results).toEqual([targetPath])
  })

  it('preserves a distinct high-ranking match emitted after 5,000 alias duplicates', async () => {
    // Blocking regression: duplicate counting must not terminate the scan.
    // 5,001 alias duplicates for one target followed by one distinct
    // high-ranking file must still return the distinct file. Both rows match
    // `doc` so the duplicates count toward the alias tally. The 5,001 count
    // matters: the first row establishes the canonical target, leaving 5,000
    // duplicates — exactly the old 5,000-duplicate stop threshold — so this
    // fixture fails against the previous cutoff implementation.
    const duplicateRow = `${tmp.replace(/\\/g, '/')}/doc-dup.md`
    const distinctRow = `${tmp.replace(/\\/g, '/')}/doc-distinct.md`
    const lines = `${Array.from({ length: 5001 }, () => duplicateRow).join('\n')}\n${distinctRow}\n`
    mockRipgrepResultOnce({ exitCode: 0, stdoutChunks: [lines], stderr: '' })

    const results = await listDirectory(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: 'doc',
      maxEntries: 200
    })
    expect(results).toContain(distinctRow)
  })

  it('ranks a late high-scoring file first even after 50,000 distinct rows', async () => {
    // Blocking regression for the 50,000-distinct cap: with 51,000 ordinary
    // files plus `doc65` under `doc/`, every parent path matches `doc`.
    // The scan must examine all candidates and rank globally, so `doc65`
    // (emitted last) still ranks first instead of being truncated.
    const totalOrdinary = 51000
    const ordinary = Array.from(
      { length: totalOrdinary },
      (_, i) => `${tmp.replace(/\\/g, '/')}/doc/file-${String(i).padStart(5, '0')}.txt`
    )
    const late = `${tmp.replace(/\\/g, '/')}/doc/doc65.txt`
    const lines = [...ordinary, late].join('\n') + '\n'
    mockRipgrepResultOnce({ exitCode: 0, stdoutChunks: [lines], stderr: '' })

    const results = await listDirectory(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: 'doc',
      maxEntries: 200
    })
    // `doc65` filename-starts match must outrank parent-only matches.
    expect(results[0]).toBe(late)
  })

  it('prefers the exact filename over an alias path regardless of enumeration order', async () => {
    // Blocking regression for first-path dedup: `real/doc` (file) and
    // `doc/other.md -> ../real/doc` share one canonical target. The alias
    // path is emitted first by ripgrep in the wild; the exact filename must
    // still win in both orders because scoring precedes canonical selection.
    const realDir = path.join(tmp, 'real')
    const docDir = path.join(tmp, 'doc')
    await mkdir(realDir, { recursive: true })
    await mkdir(docDir, { recursive: true })
    const realFile = path.join(realDir, 'doc')
    await writeFile(realFile, 'payload')
    await symlink(realFile, path.join(docDir, 'other.md'), 'file')
    const realLexical = `${tmp.replace(/\\/g, '/')}/real/doc`
    const aliasLexical = `${tmp.replace(/\\/g, '/')}/doc/other.md`

    for (const orderedRows of [
      [aliasLexical, realLexical],
      [realLexical, aliasLexical]
    ]) {
      mockRipgrepResultOnce({
        exitCode: 0,
        stdoutChunks: [orderedRows.join('\n') + '\n'],
        stderr: ''
      })
      const results = await listDirectory(tmp, {
        includeFiles: true,
        includeDirectories: false,
        searchPattern: 'doc',
        maxEntries: 200
      })
      expect(results).toContain(realLexical)
      // The alias basename does not match `doc`, so the exact filename must
      // outrank it and appear first.
      expect(results[0]).toBe(realLexical)
    }
  })

  it('prefers the exact filename over a nested alias path that outscores it', async () => {
    // Blocking regression for segment-stacked scoring: `real/doc` (file) and
    // `doc/doc/doc/other.md -> ../../../real/doc` share one canonical target.
    // The alias has three `doc` parent segments (~232.82) outscoring the exact
    // filename (~216.21) for query `doc`, but the Files basename filter drops
    // `other.md`, so the exact filename must still win in both orders via the
    // basename-substring dedup preference.
    const realDir = path.join(tmp, 'real-nested')
    const nestedDir = path.join(tmp, 'doc-nested', 'doc', 'doc', 'doc')
    await mkdir(realDir, { recursive: true })
    await mkdir(nestedDir, { recursive: true })
    const realFile = path.join(realDir, 'doc')
    await writeFile(realFile, 'payload')
    await symlink(realFile, path.join(nestedDir, 'other.md'), 'file')
    const realLexical = `${tmp.replace(/\\/g, '/')}/real-nested/doc`
    const aliasLexical = `${tmp.replace(/\\/g, '/')}/doc-nested/doc/doc/doc/other.md`

    for (const orderedRows of [
      [aliasLexical, realLexical],
      [realLexical, aliasLexical]
    ]) {
      mockRipgrepResultOnce({
        exitCode: 0,
        stdoutChunks: [orderedRows.join('\n') + '\n'],
        stderr: ''
      })
      const results = await listDirectory(tmp, {
        includeFiles: true,
        includeDirectories: false,
        searchPattern: 'doc',
        maxEntries: 200
      })
      expect(results).toContain(realLexical)
      expect(results[0]).toBe(realLexical)
    }
  })

  it('preserves a trailing carriage-return filename via NUL-delimited output', async () => {
    // Non-blocking regression: a valid POSIX name ending in `\r`
    // (`sub/report.md\r`) must round-trip. Newline splitting would confuse
    // the trailing `\r` with a CRLF ending; NUL-delimited output preserves it.
    const crRow = `${tmp.replace(/\\/g, '/')}/sub/report.md\r`
    mockRipgrepResultOnce({ exitCode: 0, stdoutChunks: [`${crRow}\0`], stderr: '' })

    const results = await listDirectory(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: 'report',
      maxEntries: 200
    })
    expect(results).toContain(crRow)
  })

  it('does not fuzzy-match candidates through the absolute search-root prefix', async () => {
    const searchRoot = path.join(tmp, 'target-root')
    await mkdir(path.join(searchRoot, 'unrelated-dir'), { recursive: true })
    await mkdir(path.join(searchRoot, 'target-dir'))
    await writeFile(path.join(searchRoot, 'unrelated-file.md'), 'unrelated')

    const results = await listDirectoryEntries(searchRoot, {
      includeFiles: true,
      includeDirectories: true,
      searchPattern: 'target'
    })

    expect(results).toEqual([
      {
        path: path.join(searchRoot, 'target-dir').replace(/\\/g, '/'),
        isDirectory: true
      }
    ])
  })

  it('finds fuzzy matches across path segments', async () => {
    await mkdir(path.join(tmp, 'alpha'))
    await writeFile(path.join(tmp, 'alpha', 'beta.md'), 'match across path segments')

    const results = await listDirectoryEntries(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: 'ab'
    })

    expect(results).toEqual([
      {
        path: path.join(tmp, 'alpha', 'beta.md').replace(/\\/g, '/'),
        isDirectory: false
      }
    ])
  })

  it('returns empty directories from a directory-only fuzzy search', async () => {
    await mkdir(path.join(tmp, 'documentation'))
    await mkdir(path.join(tmp, 'other'))
    await writeFile(path.join(tmp, 'documentation-file.md'), 'docs')

    const results = await listDirectoryEntries(tmp, {
      recursive: true,
      includeFiles: false,
      includeDirectories: true,
      searchPattern: 'dcmnttn'
    })

    expect(results).toEqual([
      {
        path: path.join(tmp, 'documentation').replace(/\\/g, '/'),
        isDirectory: true
      }
    ])
  })

  it('excludes matching directories from a file-only fuzzy search', async () => {
    await mkdir(path.join(tmp, 'notes-folder'))
    await writeFile(path.join(tmp, 'notes-file.md'), 'notes')

    const results = await listDirectoryEntries(tmp, {
      includeFiles: true,
      includeDirectories: false,
      searchPattern: 'notes'
    })

    expect(results).toEqual([
      {
        path: path.join(tmp, 'notes-file.md').replace(/\\/g, '/'),
        isDirectory: false
      }
    ])
  })

  it('merges files and directories before maxEntries and ranks directories first on score ties', async () => {
    await mkdir(path.join(tmp, 'a', 'q'), { recursive: true })
    await mkdir(path.join(tmp, 'b'))
    await writeFile(path.join(tmp, 'b', 'q'), 'q')
    await mkdir(path.join(tmp, 'c'))
    await writeFile(path.join(tmp, 'c', 'q'), 'q')

    const results = await listDirectoryEntries(tmp, {
      searchPattern: 'q',
      maxEntries: 2
    })

    expect(results).toHaveLength(2)
    expect(results.map((entry) => entry.isDirectory)).toEqual([true, false])
    expect(results.map((entry) => entry.path)).toEqual([
      path.join(tmp, 'a', 'q').replace(/\\/g, '/'),
      path.join(tmp, 'b', 'q').replace(/\\/g, '/')
    ])
  })

  it('honors depth, hidden, and excluded-directory constraints for fuzzy directory candidates', async () => {
    await mkdir(path.join(tmp, 'visible', 'target'), { recursive: true })
    await mkdir(path.join(tmp, '.hidden', 'target'), { recursive: true })
    await mkdir(path.join(tmp, 'node_modules', 'target'), { recursive: true })
    await mkdir(path.join(tmp, 'deep', 'one', 'target'), { recursive: true })

    const results = await listDirectory(tmp, {
      recursive: true,
      maxDepth: 2,
      includeHidden: false,
      includeFiles: false,
      includeDirectories: true,
      searchPattern: 'target'
    })

    expect(results).toEqual([path.join(tmp, 'visible', 'target').replace(/\\/g, '/')])
  })

  it('treats maxDepth=0 as unlimited for fuzzy directory candidates', async () => {
    await mkdir(path.join(tmp, 'deep', 'one', 'target-empty'), { recursive: true })

    const results = await listDirectory(tmp, {
      recursive: true,
      maxDepth: 0,
      includeFiles: false,
      includeDirectories: true,
      searchPattern: 'target'
    })

    expect(results).toEqual([path.join(tmp, 'deep', 'one', 'target-empty').replace(/\\/g, '/')])
  })
})

describe('listDirectory (directory-only fuzzy options)', () => {
  let tmp: string
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-search-directory-options-'))
  })
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('does not return nested matches when recursive=false', async () => {
    await mkdir(path.join(tmp, 'target-root'))
    await mkdir(path.join(tmp, 'container', 'target-nested'), { recursive: true })

    const results = await listDirectoryEntries(tmp, {
      recursive: false,
      includeFiles: false,
      includeDirectories: true,
      searchPattern: 'target'
    })

    expect(results).toEqual([
      {
        path: path.join(tmp, 'target-root').replace(/\\/g, '/'),
        isDirectory: true
      }
    ])
  })

  it('returns matching hidden directories when includeHidden=true', async () => {
    await mkdir(path.join(tmp, '.target-hidden'))
    await mkdir(path.join(tmp, 'other'))

    const results = await listDirectoryEntries(tmp, {
      includeHidden: true,
      includeFiles: false,
      includeDirectories: true,
      searchPattern: 'target'
    })

    expect(results).toEqual([
      {
        path: path.join(tmp, '.target-hidden').replace(/\\/g, '/'),
        isDirectory: true
      }
    ])
  })

  it('ranks candidates by their root-relative paths', async () => {
    const searchRoot = path.join(tmp, 'abc-root')
    await mkdir(path.join(searchRoot, 'a-long-bc'), { recursive: true })
    await mkdir(path.join(searchRoot, 'a-b-c'))

    // Relative scoring rewards the consecutive "bc" in a-long-bc. Scoring
    // the absolute paths would instead satisfy "abc" in the shared root and
    // let the path-length penalty incorrectly prefer the shorter a-b-c.
    const results = await listDirectoryEntries(searchRoot, {
      includeFiles: false,
      includeDirectories: true,
      searchPattern: 'abc',
      maxEntries: 1
    })

    expect(results).toEqual([
      {
        path: path.join(searchRoot, 'a-long-bc').replace(/\\/g, '/'),
        isDirectory: true
      }
    ])
  })
})

describe('listDirectory (error paths)', () => {
  let tmp: string
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-search-errors-'))
  })
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('returns directory-only fuzzy results when ripgrep is unavailable', async () => {
    await mkdir(path.join(tmp, 'docs-empty'))
    mockExistsSync.mockReturnValue(false)

    const results = await listDirectory(tmp, {
      includeFiles: false,
      includeDirectories: true,
      searchPattern: 'docs'
    })

    expect(results).toEqual([path.join(tmp, 'docs-empty').replace(/\\/g, '/')])
  })

  it('throws "Ripgrep binary not available" when the test ripgrep binary cannot be located', async () => {
    // Force `resolveRipgrepBinary()` to treat the resolved path as missing:
    // `existsSync` returns false, so the binary check fails. `stat` keeps its
    // passthrough so the directory check still succeeds — the throw must come
    // from the binary-availability branch, not a stat failure masquerading as
    // a missing binary.
    mockExistsSync.mockReturnValue(false)

    await expect(listDirectory(tmp as AbsoluteFilePath)).rejects.toThrow(/Ripgrep binary not available/)
  })

  it('propagates a ripgrep failure during fuzzy search', async () => {
    mockExistsSync.mockReturnValue(true)
    mockSpawn.mockImplementationOnce(() => createMockRipgrepChild(2, { stderr: 'search failed' }))

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeFiles: true,
        includeDirectories: false,
        searchPattern: 'ab'
      })
    ).rejects.toThrow('Ripgrep failed with exit code 2: search failed')
  })

  it('throws when the root path is not readable (EACCES from fs.promises.stat)', async () => {
    // The stat call catch-logs + rethrows the original
    // error verbatim, so callers see the underlying EACCES — not a
    // synthesized "Path is not a directory" or "Ripgrep binary" message.
    const eaccesErr = Object.assign(new Error('permission denied'), {
      code: 'EACCES'
    }) as NodeJS.ErrnoException
    mockPromisesStat.mockRejectedValueOnce(eaccesErr)

    await expect(listDirectory('/some/locked/path')).rejects.toBe(eaccesErr)
  })

  it('propagates EACCES when the root directory cannot be enumerated', async () => {
    const eaccesErr = Object.assign(new Error('permission denied'), {
      code: 'EACCES'
    }) as NodeJS.ErrnoException
    mockPromisesReaddir.mockRejectedValueOnce(eaccesErr)

    await expect(
      listDirectory(tmp as AbsoluteFilePath, {
        includeFiles: false,
        includeDirectories: true
      })
    ).rejects.toBe(eaccesErr)
  })
})
