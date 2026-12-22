import { describe, expect, it } from 'vitest'

import { parseCommand } from '../commandParser'

describe('structured shell syntax', () => {
  it('retains executable boundaries, quotes, source locations and redirection effects', async () => {
    const result = await parseCommand("echo 'git reset --hard'; git -C repo status > output.txt", 'bash')
    expect(result.diagnostics).toEqual([])
    expect(result.commands.map(({ words }) => words.map(({ value }) => value))).toEqual([
      ['echo', 'git reset --hard'],
      ['git', '-C', 'repo', 'status']
    ])
    expect(result.commands[0].words[1]).toMatchObject({ quoted: true, range: { start: 5, end: 23 } })
    expect(result.redirections).toMatchObject([{ operator: '>', target: { value: 'output.txt' } }])
  })

  it('separates pipelines and finds substitutions even without an outer executable', async () => {
    const result = await parseCommand('value=$(rm file); curl url | bash; echo ok | cat', 'bash')
    expect(result.commands.map(({ words }) => words[0].value)).toEqual(['rm', 'curl', 'bash', 'echo', 'cat'])
    expect(result.commands[1].pipeline).toBe(result.commands[2].pipeline)
    expect(result.commands[2].pipeline).not.toBe(result.commands[3].pipeline)
  })

  it('keeps assignments and conditional control context on executable nodes', async () => {
    const result = await parseCommand('FLAG=value git status && (echo ok || rm file)', 'bash')
    expect(result.commands[0].assignments?.map(({ raw }) => raw)).toEqual(['FLAG=value'])
    expect(result.commands.find(({ words }) => words[0].value === 'rm')?.controls).toEqual(
      expect.arrayContaining(['&&', '||', 'subshell'])
    )
  })

  it('decodes quoted assignment values', async () => {
    const result = await parseCommand(`DB="/a b/x.db" KEY='v' RAW=$HOME/x git status`, 'bash')
    expect(result.commands[0].assignments?.map(({ value }) => value)).toEqual(['DB=/a b/x.db', 'KEY=v', undefined])
    expect(result.assignments).toEqual([])
  })

  it('collects standalone Bash and PowerShell assignment values without duplicating command arguments', async () => {
    const bashResult = await parseCommand(`DB="/a b/x.db"; export EX='y'; ARR=("/a b/z.db")`, 'bash')
    expect(bashResult.assignments.map(({ value }) => value)).toEqual(['DB=/a b/x.db', 'EX=y', '/a b/z.db'])

    const psResult = await parseCommand(`$db = "/a b/x.sq\`lite"; $nested = "$(sqlite3 '/a b/y.db')"`, 'powershell')
    expect(psResult.hasPowerShellAssignment).toBe(true)
    expect(psResult.assignments.map(({ value }) => value)).toEqual(['/a b/x.sqlite', undefined])
  })

  it('records heredoc data independently from its consumer', async () => {
    const result = await parseCommand("cat <<'EOF'\nrm -rf build\nEOF", 'bash')
    expect(result.commands.map(({ words }) => words[0].value)).toEqual(['cat'])
    expect(result.heredocs).toMatchObject([{ delimiter: 'EOF', quoted: true, body: 'rm -rf build\n' }])
  })

  it('connects a heredoc pipeline to the interpreter that receives its body', async () => {
    const result = await parseCommand("cat <<'EOF' | bash\nrm -rf build\nEOF", 'bash')
    expect(result.commands.map(({ words }) => words[0].value)).toEqual(['cat', 'bash'])
    expect(result.commands[1].pipeline).toBe(result.heredocs[0].pipeline)
  })

  it('preserves valid commands when later syntax is incomplete', async () => {
    const result = await parseCommand('rm file; git status && (', 'bash')
    expect(result.commands[0].words[0].value).toBe('rm')
    expect(result.diagnostics).toMatchObject([{ reason: 'syntax-error' }])
  })

  it('uses PowerShell syntax for parameters, strings and executable subexpressions', async () => {
    const result = await parseCommand('Write-Output "$(Remove-Item file)"; git -C repo status', 'powershell')
    expect(result.commands.map(({ words }) => words[0].value)).toEqual(['Write-Output', 'Remove-Item', 'git'])
    expect(result.commands[0].words[1].value).toBeUndefined()
    expect(result.commands[2].words.map(({ value }) => value)).toEqual(['git', '-C', 'repo', 'status'])
  })

  it.each(['bash', 'powershell'] as const)('reports dynamic executables and bounded input in %s', async (dialect) => {
    const dynamic = await parseCommand(dialect === 'bash' ? '"$TOOL" status' : '& $TOOL status', dialect)
    expect(dynamic.diagnostics.some(({ reason }) => reason === 'dynamic-executable')).toBe(true)
    const oversized = await parseCommand('x'.repeat(65_537), dialect)
    expect(oversized.diagnostics).toMatchObject([{ reason: 'input-limit' }])
  })

  it('normalizes a bash herestring split after a file redirection without hiding real syntax errors', async () => {
    const valid = await parseCommand("sh >/dev/null <<< 'rm file'", 'bash')
    expect(valid.diagnostics).toEqual([])
    expect(valid.redirections).toMatchObject([
      { operator: '>', target: { value: '/dev/null' } },
      { operator: '<<<', raw: "<<< 'rm file'", target: { value: 'rm file' } }
    ])

    const invalid = await parseCommand('sh >/dev/null << < file', 'bash')
    expect(invalid.diagnostics).toMatchObject([{ reason: 'syntax-error' }])
  })

  it('leaves active Bash brace expansions unresolved while keeping quoted or literal braces static', async () => {
    const result = await parseCommand(
      "git -C 'repo'{,checkout} branch --format='{foo,bar}' --format='x'{a,b} {} {1..2}",
      'bash'
    )
    expect(result.commands[0].words.map(({ value, quoted }) => ({ value, quoted }))).toEqual([
      { value: 'git', quoted: false },
      { value: '-C', quoted: false },
      { value: undefined, quoted: false },
      { value: 'branch', quoted: false },
      { value: '--format={foo,bar}', quoted: false },
      { value: undefined, quoted: false },
      { value: '{}', quoted: false },
      { value: undefined, quoted: false }
    ])
  })
})
