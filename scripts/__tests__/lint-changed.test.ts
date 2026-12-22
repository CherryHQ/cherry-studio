import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { collectLintTargets, lintChangedMain, resolveTools, runLintChanged, splitBatches } from '../lint-changed.mjs'

vi.mock('node:fs', { spy: true })

const script = path.resolve(import.meta.dirname, '../lint-changed.mjs')
const NOTICE = 'No files found to lint. Please check your paths and ignore patterns.'

type Fake = { calls: Array<{ args: string[]; cwd: string }>; status: number }

let root: string
let oxlint: Fake
let caseCollisions: Fake

const tools = () => ({
  oxlint: (args: string[], cwd: string) => {
    oxlint.calls.push({ args, cwd })
    return { status: oxlint.status }
  },
  caseCollisions: (cwd: string) => {
    caseCollisions.calls.push({ args: [], cwd })
    return { status: caseCollisions.status }
  }
})

function write(file: string, content = 'export {}\n') {
  const target = path.join(root, file)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function git(...args: string[]) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout
}

function commit() {
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'fixture')
}

function changeEverySet() {
  write('a.ts')
  write('dup.ts')
  rmSync(path.join(root, 'deleted.ts'))
  commit()
  write('b.ts')
  git('add', 'b.ts')
  write('keep.ts', 'export const changed = true\n')
  write('d.mjs')
  write('notes.md', '# notes\n')
  write('img.png', 'png')
}

// The real oxlint and case-collision check of this repository, run against the temporary repository.
function realLintChanged() {
  return lintChangedMain(['--base', 'HEAD~1'], root, resolveTools())
}

// Git reports the repository root with forward slashes on Windows; both forms name the same directory.
const repoRoot = () => path.resolve(realpathSync(root))

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'lint-changed-'))
  oxlint = { calls: [], status: 0 }
  caseCollisions = { calls: [], status: 0 }
  git('init', '-q', '-b', 'main')
  write('keep.ts')
  write('deleted.ts')
  write('doc.md', '# doc\n')
  commit()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('collectLintTargets', () => {
  it('keeps existing lintable files only, once each', () => {
    write('src/x.ts')
    write('y.vue')
    const scope = {
      repositoryRoot: root,
      paths: {
        committed: ['src/x.ts', 'gone.ts'],
        staged: ['y.md'],
        unstaged: ['src/x.ts', 'y.vue'],
        untracked: ['img.png']
      }
    }
    expect(collectLintTargets(scope)).toEqual(['src/x.ts', 'y.vue'])
  })

  it('keeps the on-disk path when neither side of a staged case-only rename matches it', () => {
    write('src/Widget.ts')
    const scope = {
      repositoryRoot: root,
      paths: { committed: [], staged: ['SRC/Widget.ts', 'src/widget.ts'], unstaged: [], untracked: [] }
    }

    // Both Git spellings pass stat on a case-insensitive filesystem.
    const actualFile = statSync(path.join(root, 'src/Widget.ts'))
    const stat = vi.mocked(statSync).mockReturnValue(actualFile)
    try {
      expect(collectLintTargets(scope)).toEqual(['src/Widget.ts'])
    } finally {
      stat.mockReset()
    }
  })
})

describe('splitBatches', () => {
  it('starts a new batch before the byte budget is exceeded', () => {
    const files = Array.from({ length: 9 }, (_, index) => `${index}abcdefghi`)
    expect(splitBatches(files, 50)).toEqual([files.slice(0, 4), files.slice(4, 8), files.slice(8)])
  })

  it('keeps a single oversized path in its own batch and returns nothing for no files', () => {
    expect(splitBatches(['short.ts', 'x'.repeat(80)], 50)).toEqual([['short.ts'], ['x'.repeat(80)]])
    expect(splitBatches([])).toEqual([])
  })
})

describe('runLintChanged', () => {
  it('lints the existing files from every change set after `--`, then checks case collisions', () => {
    changeEverySet()
    const result = runLintChanged(['--base', 'HEAD~1'], root, tools())
    expect(result.oxlint).toBe(0)
    expect(result.summary).toBe('lint:changed: 5 file(s) against HEAD~1 in 1 oxlint batch(es)')
    expect(oxlint.calls).toEqual([
      {
        args: [
          '--deny-warnings',
          '--no-error-on-unmatched-pattern',
          '--',
          'a.ts',
          'b.ts',
          'd.mjs',
          'dup.ts',
          'keep.ts'
        ],
        cwd: repoRoot()
      }
    ])
    expect(caseCollisions.calls).toEqual([{ args: [], cwd: repoRoot() }])
  })

  it('matches extensions case-insensitively and keeps the original paths', () => {
    const files = ['src/Widget.TS', 'src/App.TSX', 'src/mod.Mjs', 'src/types.D.TS', 'src/main.JS', 'src/View.VUE']
    for (const file of [...files, 'README.MD', 'IMG.PNG']) write(file)
    commit()
    const result = runLintChanged(['--base', 'HEAD~1'], root, tools())
    expect(result.targets).toEqual([...files].sort())
    expect(result.oxlint).toBe(0)
  })

  it('keeps a path that starts with a dash behind `--` instead of letting oxlint read it as an option', () => {
    write('--config=evil.ts')
    write('-Afoo.ts')
    commit()
    runLintChanged(['--base', 'HEAD~1'], root, tools())
    expect(oxlint.calls[0].args).toEqual([
      '--deny-warnings',
      '--no-error-on-unmatched-pattern',
      '--',
      '--config=evil.ts',
      '-Afoo.ts'
    ])
  })

  it('runs both tools from the repository root when invoked from a subdirectory', () => {
    changeEverySet()
    mkdirSync(path.join(root, 'src'))
    const result = runLintChanged(['--base', 'HEAD~1'], path.join(root, 'src'), tools())
    expect(result.oxlint).toBe(0)
    expect(oxlint.calls[0].cwd).toBe(repoRoot())
    expect(caseCollisions.calls[0].cwd).toBe(repoRoot())
  })

  it('exits 0 without calling oxlint when no lintable file changed', () => {
    write('notes.md', '# notes\n')
    commit()
    const result = runLintChanged(['--base', 'HEAD~1'], root, tools())
    expect(result.summary).toBe('lint:changed: no lintable files changed against HEAD~1')
    expect(oxlint.calls).toEqual([])
    expect(caseCollisions.calls).toEqual([])
  })

  it('passes the oxlint exit code through and skips the case-collision check', () => {
    oxlint.status = 2
    write('a.ts')
    commit()
    const result = runLintChanged(['--base', 'HEAD~1'], root, tools())
    expect(result.oxlint).toBe(2)
    expect(caseCollisions.calls).toEqual([])
  })

  it('reports the case-collision exit code as the final status', () => {
    caseCollisions.status = 3
    write('a.ts')
    commit()
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      expect(lintChangedMain(['--base', 'HEAD~1'], root, tools())).toBe(3)
      expect(stdout.mock.calls.map(([chunk]) => String(chunk))).toContain(
        'lint:changed: 1 file(s) against HEAD~1 in 1 oxlint batch(es)\n'
      )
    } finally {
      stdout.mockRestore()
    }
  })

  it('rejects a missing --base and unknown arguments', () => {
    expect(() => runLintChanged([], root, tools())).toThrow('missing required --base <ref>')
    expect(() => runLintChanged(['--base', 'HEAD~1', '--bogus'], root, tools())).toThrow('--bogus')
    expect(oxlint.calls).toEqual([])
  })

  it('reports argument errors with exit code 1 from the command line', () => {
    const missing = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' })
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('lint:changed: missing required --base <ref>')
  })
})

describe('lint:changed against the real oxlint', () => {
  it('reports one diagnostic under the destination path after a staged case-only rename', () => {
    write('src/widget.ts', 'debugger\n')
    commit()
    git('mv', 'src/widget.ts', 'src/Widget.ts')
    expect(git('diff', '--cached', '--no-renames', '--name-status').trim().split(/\r?\n/u)).toEqual([
      'A\tsrc/Widget.ts',
      'D\tsrc/widget.ts'
    ])

    const result = spawnSync(process.execPath, [script, '--base', 'HEAD'], { cwd: root, encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('lint:changed: 1 file(s) against HEAD in 1 oxlint batch(es)')
    const diagnostics = result.stdout.split('\n').filter((line) => line.includes('eslint(no-debugger)'))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].replaceAll('\\', '/')).toContain('src/Widget.ts:1:1:')
  })

  it('exits 0 for a change set that the repository ignore patterns exclude entirely', () => {
    write('.oxlintrc.json', JSON.stringify({ ignorePatterns: ['ignored/**'] }))
    commit()
    write('ignored/x.ts')
    commit()
    expect(realLintChanged()).toBe(0)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Windows forbids control characters in file names, so this POSIX-only fixture cannot exist there.
  it.skipIf(process.platform === 'win32')(
    'reports a violation even when a file name starts with the no-files notice',
    () => {
      write(`${NOTICE}\nfoo.ts`, 'debugger\n')
      commit()
      expect(realLintChanged()).toBe(1)
    }
  )

  it('reports a staged case collision through the real checker and exits 1', () => {
    write('src/widget.tsx')
    commit()
    write('src/Widget.TS')
    git('add', 'src/Widget.TS')
    const result = spawnSync(process.execPath, [script, '--base', 'HEAD'], { cwd: root, encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('- src/Widget.TS')
    expect(result.stderr).toContain('- src/widget.tsx')
  })

  it('still reports the collision when oxlint ignores the changed file', () => {
    write('.oxlintrc.json', JSON.stringify({ ignorePatterns: ['src/**'] }))
    commit()
    write('src/widget.tsx')
    commit()
    write('src/Widget.TS')
    git('add', 'src/Widget.TS')
    const result = spawnSync(process.execPath, [script, '--base', 'HEAD'], { cwd: root, encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('- src/Widget.TS')
  })

  it('does not let a leading-dash path become an oxlint option', () => {
    // A hijacked `--config=x.ts` would load this config, which silences the violation below: exit 0, no diagnostic.
    write('x.ts', 'export default { rules: { "no-debugger": "off" } }\n')
    write('--config=x.ts', 'export default { rules: {} }\n')
    write('evil.ts', 'debugger\n')
    commit()
    expect(realLintChanged()).toBe(1)
  })
})
