import { describe, expect, it } from 'vitest'

import { classifyShellCommandPrograms } from '../shellProgramExtractor'

async function classify(command: string, dialect: 'bash' | 'powershell' = 'bash') {
  const [result] = await classifyShellCommandPrograms([{ command, dialect }])
  return result
}

describe('classifyShellCommandPrograms (tree-sitter Bash + PowerShell)', () => {
  it('extracts executable and subcommand for common CLIs', async () => {
    expect(await classify('git status')).toEqual({ program: 'git', detail: 'status' })
    expect(await classify('git -C /repo diff --stat')).toEqual({ program: 'git', detail: 'diff' })
    expect(await classify('pnpm test:renderer ToolBlockGroup.test.tsx')).toEqual({
      program: 'pnpm',
      detail: 'test:renderer'
    })
    expect(await classify('pnpm exec vitest run foo.test.ts')).toEqual({
      program: 'pnpm',
      detail: 'vitest'
    })
    expect(await classify('gh pr view 29844 -R CherryHQ/cherry-studio')).toEqual({
      program: 'gh',
      detail: 'pr'
    })
  })

  it('strips leading cd, env assignments, and transparent wrappers', async () => {
    expect(await classify('cd /repo/path && git log -n 5 --oneline')).toEqual({
      program: 'git',
      detail: 'log'
    })
    expect(await classify('NODE_ENV=test CI=1 pnpm lint')).toEqual({
      program: 'pnpm',
      detail: 'lint'
    })
    expect(await classify('mise exec node@26.15.1 -- pnpm typecheck:web')).toEqual({
      program: 'pnpm',
      detail: 'typecheck:web'
    })
    expect(await classify('env -u FOO BAR=1 timeout -k 5 30s npx -y vitest run')).toEqual({
      program: 'vitest',
      detail: 'run'
    })
  })

  it('unwraps single-program inline shells (`bash -lc`) while rejecting mixed or scripted inline shells', async () => {
    expect(await classify('bash -lc "git status"')).toEqual({ program: 'git', detail: 'status' })
    expect(await classify('sh -c "pnpm lint && git status"')).toBeNull()
    expect(await classify('bash -c "for i in 1 2; do echo $i; done"')).toBeNull()
  })

  it('keeps leftmost program for pipelines and merges chains of the same program', async () => {
    expect(await classify('git log --oneline | head -n 20')).toEqual({
      program: 'git',
      detail: 'log'
    })
    expect(await classify('rg -n "ToolBlockGroup" src/renderer/ | wc -l')).toEqual({
      program: 'rg',
      detail: 'ToolBlockGroup'
    })
    expect(await classify('git add . && git commit -m "a && b" && git push')).toEqual({
      program: 'git',
      detail: 'add'
    })
  })

  it('extracts file basenames for file-oriented CLIs and handles PowerShell commands', async () => {
    expect(await classify("sed -n '1,240p' .claude/skills/foo/ui-capture.md")).toEqual({
      program: 'sed',
      detail: 'ui-capture.md'
    })
    expect(await classify('./node_modules/.bin/oxlint --deny-warnings src/a.ts')).toEqual({
      program: 'oxlint',
      detail: 'a.ts'
    })
    expect(await classify('Set-Location C:\\repo; git status', 'powershell')).toEqual({
      program: 'git',
      detail: 'status'
    })
    expect(await classify('C:\\Tools\\git.exe diff --stat', 'powershell')).toEqual({
      program: 'git',
      detail: 'diff'
    })
  })

  it('returns null conservatively for mixed executables, elevated commands, control flow, multiline, heredocs, and subshells', async () => {
    expect(await classify('pnpm lint && git status')).toBeNull()
    expect(await classify('sudo git status')).toBeNull()
    expect(await classify('for p in 1 2; do echo $p; done')).toBeNull()
    expect(await classify('if true; then git status; fi')).toBeNull()
    expect(await classify('git status\ngit diff')).toBeNull()
    expect(await classify("cat <<'EOF'\nhello\nEOF")).toBeNull()
    expect(await classify('(cd /tmp && git status)')).toBeNull()
    expect(await classify('git status &')).toBeNull()
    expect(await classify('$CMD status')).toBeNull()
    expect(await classify('git commit -m "unterminated')).toBeNull()
    expect(await classify('   ')).toBeNull()
  })

  it('keeps surrogate pairs intact when truncating long command details', async () => {
    expect(await classify(`oxlint ${'a'.repeat(26)}😀tail`)).toEqual({
      program: 'oxlint',
      detail: `${'a'.repeat(26)}…`
    })
  })
})
