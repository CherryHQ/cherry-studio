import { describe, expect, it } from 'vitest'

import { extractShellCommandProgram } from '../shellCommandProgram'

describe('extractShellCommandProgram', () => {
  it('extracts executable and subcommand for common CLIs', () => {
    expect(extractShellCommandProgram('git status')).toEqual({ program: 'git', detail: 'status' })
    expect(extractShellCommandProgram('git -C /repo diff --stat')).toEqual({ program: 'git', detail: 'diff' })
    expect(extractShellCommandProgram('pnpm test:renderer ToolBlockGroup.test.tsx')).toEqual({
      program: 'pnpm',
      detail: 'test:renderer'
    })
    expect(extractShellCommandProgram('pnpm exec vitest run foo.test.ts')).toEqual({
      program: 'pnpm',
      detail: 'vitest'
    })
    expect(extractShellCommandProgram('gh pr view 29844 -R CherryHQ/cherry-studio')).toEqual({
      program: 'gh',
      detail: 'pr'
    })
  })

  it('strips leading cd, env assignments, and transparent wrappers', () => {
    expect(extractShellCommandProgram('cd /repo/path && git log -n 5 --oneline')).toEqual({
      program: 'git',
      detail: 'log'
    })
    expect(extractShellCommandProgram('NODE_ENV=test CI=1 pnpm lint')).toEqual({
      program: 'pnpm',
      detail: 'lint'
    })
    expect(extractShellCommandProgram('mise exec node@26.15.1 -- pnpm typecheck:web')).toEqual({
      program: 'pnpm',
      detail: 'typecheck:web'
    })
    expect(extractShellCommandProgram('env -u FOO BAR=1 timeout -k 5 30s npx -y vitest run')).toEqual({
      program: 'vitest',
      detail: 'run'
    })
  })

  it('keeps leftmost program for pipelines and merges chains of the same program', () => {
    expect(extractShellCommandProgram('git log --oneline | head -n 20')).toEqual({
      program: 'git',
      detail: 'log'
    })
    expect(extractShellCommandProgram('rg -n "ToolBlockGroup" src/renderer/ | wc -l')).toEqual({
      program: 'rg',
      detail: 'ToolBlockGroup'
    })
    expect(extractShellCommandProgram('git add . && git commit -m "a && b" && git push')).toEqual({
      program: 'git',
      detail: 'add'
    })
  })

  it('extracts file basenames for file-oriented CLIs and normalizes Windows paths', () => {
    expect(extractShellCommandProgram("sed -n '1,240p' .claude/skills/foo/ui-capture.md")).toEqual({
      program: 'sed',
      detail: 'ui-capture.md'
    })
    expect(extractShellCommandProgram('"C:\\Program Files\\Git\\cmd\\git.exe" status')).toEqual({
      program: 'git',
      detail: 'status'
    })
    expect(extractShellCommandProgram('./node_modules/.bin/oxlint --deny-warnings src/a.ts')).toEqual({
      program: 'oxlint',
      detail: 'a.ts'
    })
  })

  it('strips redirections without confusing them for the executable or detail', () => {
    expect(extractShellCommandProgram('git status 2>&1')).toEqual({ program: 'git', detail: 'status' })
    expect(extractShellCommandProgram('rg foo src/ 2>/dev/null')).toEqual({ program: 'rg', detail: 'foo' })
  })

  it('returns undefined conservatively for mixed executables, control flow, multiline, heredocs, and opaque shells', () => {
    expect(extractShellCommandProgram('pnpm lint && git status')).toBeUndefined()
    expect(extractShellCommandProgram('for p in 1 2; do echo $p; done')).toBeUndefined()
    expect(extractShellCommandProgram('if true; then git status; fi')).toBeUndefined()
    expect(extractShellCommandProgram('bash -c "git status"')).toBeUndefined()
    expect(extractShellCommandProgram('sh -c "echo hi"')).toBeUndefined()
    expect(extractShellCommandProgram('powershell -Command "Get-Process"')).toBeUndefined()
    expect(extractShellCommandProgram('git status\ngit diff')).toBeUndefined()
    expect(extractShellCommandProgram("cat <<'EOF'\nhello\nEOF")).toBeUndefined()
    expect(extractShellCommandProgram('(cd /tmp && git status)')).toBeUndefined()
    expect(extractShellCommandProgram('git status &')).toBeUndefined()
    expect(extractShellCommandProgram('$CMD status')).toBeUndefined()
    expect(extractShellCommandProgram('git commit -m "unterminated')).toBeUndefined()
    expect(extractShellCommandProgram('   ')).toBeUndefined()
    expect(extractShellCommandProgram(undefined)).toBeUndefined()
  })
})
