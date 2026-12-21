import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { collectLintTargets, reportsNothingToLint, splitBatches } from '../lint-changed.mjs'

const script = path.resolve(import.meta.dirname, '../lint-changed.mjs')
let root: string
let bins: string
let oxlintLog: string
let pnpmLog: string

function write(file: string, content = 'export {}\n') {
  const target = path.join(root, file)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function git(...args: string[]) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
}

function commit() {
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'fixture')
}

function fakeBin(name: string, log: string, exitVariable: string, noticeVariable = '') {
  const notice = noticeVariable
    ? `if [ -n "\${${noticeVariable}:-}" ]; then echo 'No files found to lint. Please check your paths and ignore patterns.'\nexit 1\nfi\n`
    : ''
  // A real oxlint diagnostic echoes the offending source line, which may itself contain the notice text.
  const diagnostic =
    `if [ -n "\${FAKE_OXLINT_DIAG:-}" ]; then\n` +
    `echo "  x scripts/__tests__/lint-changed.test.ts:140:5"\n` +
    `echo "    > expect(result.stdout).toContain('No files found to lint')"\n` +
    `echo "Found 1 error and 0 warnings."\nexit 1\nfi\n`
  writeFileSync(
    path.join(bins, name),
    `#!/bin/sh\npwd > '${log}.cwd'\nprintf '%s\\n' "$@" > '${log}'\n` +
      notice +
      diagnostic +
      `exit "\${${exitVariable}:-0}"\n`
  )
  chmodSync(path.join(bins, name), 0o755)
}

function recordedCwd(log: string) {
  return realpathSync(readFileSync(`${log}.cwd`, 'utf8').trim())
}

function lintChanged(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...process.env, PATH: `${bins}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8'
  })
}

function recordedArgs(log: string) {
  return readFileSync(log, 'utf8').trim().split('\n')
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'lint-changed-'))
  bins = mkdtempSync(path.join(tmpdir(), 'lint-changed-bins-'))
  oxlintLog = path.join(bins, 'oxlint.log')
  pnpmLog = path.join(bins, 'pnpm.log')
  fakeBin('oxlint', oxlintLog, 'FAKE_OXLINT_EXIT', 'FAKE_OXLINT_NOTICE')
  fakeBin('pnpm', pnpmLog, 'FAKE_PNPM_EXIT')
  git('init', '-q', '-b', 'main')
  write('keep.ts')
  write('deleted.ts')
  write('doc.md', '# doc\n')
  commit()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(bins, { recursive: true, force: true })
})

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

describe('collectLintTargets', () => {
  it('matches extensions case-insensitively and preserves the original paths', () => {
    const files = ['src/Widget.TS', 'src/App.TSX', 'src/mod.Mjs', 'src/types.D.TS', 'src/main.JS']
    const staged = [...files, 'README.MD', 'IMG.PNG']
    for (const file of staged) write(file)
    const paths = { committed: [], staged, unstaged: [], untracked: [] }
    expect(collectLintTargets({ repositoryRoot: root, paths })).toEqual(files.sort())
  })

  it('keeps existing JS/TS files only, once each', () => {
    write('src/x.ts')
    write('y.md')
    const scope = {
      repositoryRoot: root,
      paths: { committed: ['src/x.ts', 'gone.ts'], staged: ['y.md'], unstaged: ['src/x.ts'], untracked: ['img.png'] }
    }
    expect(collectLintTargets(scope)).toEqual(['src/x.ts'])
  })
})

describe('reportsNothingToLint', () => {
  it('matches only the exact notice as the first non-empty line', () => {
    const notice = 'No files found to lint. Please check your paths and ignore patterns.'
    expect(reportsNothingToLint(`${notice}\nFinished in 395ms on 0 files with 226 rules using 10 threads.\n`)).toBe(
      true
    )
    expect(reportsNothingToLint(`\n${notice}\n`)).toBe(true)
    expect(reportsNothingToLint(`  x file.ts:1:1\n    > x('${notice}')\nFound 1 error.\n`)).toBe(false)
    expect(reportsNothingToLint('No files found to lint\n')).toBe(false)
    expect(reportsNothingToLint('')).toBe(false)
  })
})

describe('splitBatches', () => {
  it('starts a new batch before the byte budget is exceeded', () => {
    const files = Array.from({ length: 9 }, (_, index) => `${index}abcdefghi`)
    expect(splitBatches(files, 50)).toEqual([files.slice(0, 4), files.slice(4, 8), files.slice(8)])
  })

  it('keeps a single oversized path in its own batch', () => {
    expect(splitBatches(['short.ts', 'x'.repeat(80)], 50)).toEqual([['short.ts'], ['x'.repeat(80)]])
  })
})

// The fake oxlint and pnpm on PATH are POSIX shell scripts.
// oxlint-disable-next-line native-platform/explicit-tags -- The fake oxlint and pnpm shims are POSIX shell scripts.
describe.skipIf(process.platform === 'win32')('pnpm lint:changed', () => {
  it('lints the existing JS/TS files from every change set, then checks case collisions', () => {
    changeEverySet()
    const result = lintChanged('--base', 'HEAD~1')
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(recordedArgs(oxlintLog)).toEqual(['--deny-warnings', 'a.ts', 'b.ts', 'd.mjs', 'dup.ts', 'keep.ts'])
    expect(recordedArgs(pnpmLog)).toEqual(['run', 'check:case-collisions'])
    expect(result.stdout).toBe('lint:changed: 5 file(s) against HEAD~1 in 1 oxlint batch(es)\n')
  })

  it('runs oxlint and pnpm from the repository root when invoked from a subdirectory', () => {
    changeEverySet()
    mkdirSync(path.join(root, 'src'))
    const result = spawnSync(process.execPath, [script, '--base', 'HEAD~1'], {
      cwd: path.join(root, 'src'),
      env: { ...process.env, PATH: `${bins}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(recordedCwd(oxlintLog)).toBe(realpathSync(root))
    expect(recordedCwd(pnpmLog)).toBe(realpathSync(root))
    expect(recordedArgs(oxlintLog)).toEqual(['--deny-warnings', 'a.ts', 'b.ts', 'd.mjs', 'dup.ts', 'keep.ts'])
  })

  it.each([
    ['src/Widget.TS', false],
    ['src/Widget.TS', true],
    ['src/Widget.ts', false]
  ] as const)('reports a staged collision for %s (ignored by oxlint: %s)', (file, ignored) => {
    write('src/widget.tsx')
    commit()
    write(file)
    git('add', file)

    const checker = path.resolve(import.meta.dirname, '../check-case-sensitive-collisions.ts')
    writeFileSync(path.join(bins, 'pnpm'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$PNPM_LOG"\nexec node "$CHECKER"\n`)
    const result = spawnSync(process.execPath, [script, '--base', 'HEAD'], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bins}${path.delimiter}${process.env.PATH}`,
        PNPM_LOG: pnpmLog,
        CHECKER: checker,
        FAKE_OXLINT_NOTICE: ignored ? '1' : ''
      },
      encoding: 'utf8'
    })

    expect(result.stdout).not.toContain('no lintable files changed')
    expect(result.status).toBe(1)
    expect(recordedArgs(oxlintLog)).toEqual(['--deny-warnings', file])
    expect(recordedArgs(pnpmLog)).toEqual(['run', 'check:case-collisions'])
    if (ignored) expect(result.stdout).toContain('1 skipped as ignored')
    expect(result.stderr).toContain(`- ${file}`)
    expect(result.stderr).toContain('- src/widget.tsx')
  })

  it('treats a batch whose files oxlint all ignores as nothing to lint, not a failure', () => {
    write('a.ts')
    commit()
    const result = spawnSync(process.execPath, [script, '--base', 'HEAD~1'], {
      cwd: root,
      env: { ...process.env, FAKE_OXLINT_NOTICE: '1', PATH: `${bins}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('1 oxlint batch(es), 1 skipped as ignored')
    expect(recordedArgs(pnpmLog)).toEqual(['run', 'check:case-collisions'])
  })

  it('passes an oxlint diagnostic that merely echoes the notice text through as a failure', () => {
    write('a.ts')
    commit()
    const result = spawnSync(process.execPath, [script, '--base', 'HEAD~1'], {
      cwd: root,
      env: { ...process.env, FAKE_OXLINT_DIAG: '1', PATH: `${bins}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8'
    })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain("toContain('No files found to lint')")
    expect(result.stdout).not.toContain('skipped as ignored')
    expect(spawnSync('test', ['-e', pnpmLog]).status).toBe(1)
  })

  it('exits 0 without calling oxlint or pnpm when no lintable file changed', () => {
    write('notes.md', '# notes\n')
    write('README.MD')
    write('IMG.PNG')
    commit()
    const result = lintChanged('--base', 'HEAD~1')
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('lint:changed: no lintable files changed against HEAD~1\n')
    expect(spawnSync('test', ['-e', oxlintLog]).status).toBe(1)
    expect(spawnSync('test', ['-e', pnpmLog]).status).toBe(1)
  })

  it('passes the oxlint exit code through and skips the case-collision check', () => {
    write('a.ts')
    commit()
    const failing = spawnSync(process.execPath, [script, '--base', 'HEAD~1'], {
      cwd: root,
      env: { ...process.env, FAKE_OXLINT_EXIT: '2', PATH: `${bins}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8'
    })
    expect(failing.status).toBe(2)
    expect(failing.stdout).toBe('lint:changed: 1 file(s) against HEAD~1 in 1 oxlint batch(es)\n')
    expect(spawnSync('test', ['-e', pnpmLog]).status).toBe(1)
  })

  it('rejects a missing --base and unknown arguments', () => {
    const missing = lintChanged()
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('lint:changed: missing required --base <ref>')

    const unknown = lintChanged('--base', 'HEAD~1', '--bogus')
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toContain('--bogus')
    expect(spawnSync('test', ['-e', oxlintLog]).status).toBe(1)
  })
})
