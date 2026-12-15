import { describe, expect, it } from 'vitest'

import { parseCommand } from '../commandParser'
import { canonicalOption, interpretCommand, resolveCommandWords } from '../commandSemantics'
import { evaluateCommandPolicy, resolveInvocationCommands } from '../policyEvaluator'
import { isReadOnlyCommand } from '../readOnlyCommand'

describe('commandSemantics Object.prototype key safety', () => {
  it('treats Object.prototype property names as ordinary commands instead of wrappers or PowerShell aliases', () => {
    expect(resolveCommandWords(['toString'])).toEqual({
      command: 'toString',
      args: [],
      offset: 0,
      elevated: false,
      wrappers: []
    })
    expect(resolveCommandWords(['toString', '-v'])).toEqual({
      command: 'toString',
      args: ['-v'],
      offset: 0,
      elevated: false,
      wrappers: []
    })
    expect(resolveCommandWords(['constructor'], true, true)).toEqual({
      command: 'constructor',
      args: [],
      offset: 0,
      elevated: false,
      wrappers: []
    })
  })

  it('ignores inherited Object.prototype and Function.prototype keys in canonicalOption', async () => {
    const parsedToString = await parseCommand('cmd toString', 'bash')
    const cmdToString = interpretCommand(parsedToString.commands[0])!
    expect(canonicalOption(cmdToString, 'name')).toBe('name')

    const parsedPush = await parseCommand('git push origin main', 'bash')
    const cmdPush = interpretCommand(parsedPush.commands[0])!
    expect(canonicalOption(cmdPush, 'toString')).toBe('toString')
  })

  it('resolves commands whose executable or first subcommand matches Object.prototype keys', async () => {
    const rg = await resolveInvocationCommands('rg toString src', 'bash')
    expect(rg.complete).toBe(true)
    expect(rg.commands.map((c) => ({ executable: c.executable, subcommands: c.subcommands }))).toEqual([
      { executable: 'rg', subcommands: ['toString', 'src'] }
    ])

    const git = await resolveInvocationCommands('git toString -v', 'bash')
    expect(git.commands.map((c) => ({ executable: c.executable, subcommands: c.subcommands }))).toEqual([
      { executable: 'git', subcommands: ['toString'] }
    ])

    const hasOwn = await resolveInvocationCommands('hasOwnProperty foo', 'bash')
    expect(hasOwn.complete).toBe(true)
    expect(hasOwn.commands.map((c) => ({ executable: c.executable, subcommands: c.subcommands }))).toEqual([
      { executable: 'hasOwnProperty', subcommands: ['foo'] }
    ])
  })

  it('keeps read-only classification and policy evaluation accurate when arguments match Object.prototype keys', async () => {
    await expect(isReadOnlyCommand('rg toString src', 'bash')).resolves.toBe(true)
    await expect(isReadOnlyCommand('grep constructor src/index.ts', 'bash')).resolves.toBe(true)
    await expect(isReadOnlyCommand('echo valueOf', 'bash')).resolves.toBe(true)

    expect((await evaluateCommandPolicy({ command: 'rg toString src', dialect: 'bash' })).effect).toBe('allow')
    expect(
      (
        await evaluateCommandPolicy({
          command: 'echo toString && rm -rf build',
          builtinRole: 'assistant',
          dialect: 'bash'
        })
      ).effect
    ).toBe('deny')
  })
})

describe('git global version flags', () => {
  it('parses git --version and git -v as complete global-flag commands with no subcommand', async () => {
    const longVersion = await resolveInvocationCommands('git --version', 'bash')
    expect(longVersion.complete).toBe(true)
    expect(longVersion.commands).toHaveLength(1)
    expect(longVersion.commands[0].subcommands).toEqual([])
    expect(longVersion.commands[0].gitGlobalOptions.get('--version')).toBe(true)

    const shortVersion = await resolveInvocationCommands('git -v', 'bash')
    expect(shortVersion.complete).toBe(true)
    expect(shortVersion.commands).toHaveLength(1)
    expect(shortVersion.commands[0].subcommands).toEqual([])
    expect(shortVersion.commands[0].gitGlobalOptions.get('-v')).toBe(true)
  })

  it.each([
    ['git --version', 'bash'],
    ['git --version', 'powershell'],
    ['git -v', 'bash'],
    ['git -v', 'powershell'],
    ['git -C repo --version', 'bash'],
    ['git -C repo -v', 'bash'],
    ['rtk git --version', 'bash']
  ] as const)('classifies %s (%s) as read-only', async (command, dialect) => {
    await expect(isReadOnlyCommand(command, dialect)).resolves.toBe(true)
  })

  it.each([
    'git',
    'git --help',
    'git -h',
    'git --help --version',
    'git -h -v',
    'git --version=foo',
    'git -v=foo',
    'git -c core.pager=sh --version',
    'git --exec-path=/tmp/evil --version',
    'git --config-env=core.pager=PAGER --version'
  ])('keeps %s non-read-only', async (command) => {
    await expect(isReadOnlyCommand(command, 'bash')).resolves.toBe(false)
  })

  it('allows git --version and git -v in policy evaluation while still checking subcommands after -v', async () => {
    expect((await evaluateCommandPolicy({ command: 'git --version', dialect: 'bash' })).effect).toBe('allow')
    expect((await evaluateCommandPolicy({ command: 'git -v', dialect: 'bash' })).effect).toBe('allow')

    const forcePush = await evaluateCommandPolicy({ command: 'git -v push --force', dialect: 'bash' })
    expect(forcePush.effect).toBe('ask')
    expect(forcePush.hits.map(({ ruleId }) => ruleId)).toContain('git-force-push')
  })
})

describe('read-only git tag and remote commands', () => {
  it.each([
    'git tag',
    'git -C repo tag',
    'git tag --sort=-creatordate',
    'git remote -v',
    'git remote show -n origin',
    'git remote get-url --push origin'
  ])('classifies %s as read-only', async (command) => {
    await expect(isReadOnlyCommand(command, 'bash')).resolves.toBe(true)
  })

  it.each([
    'git tag -a "$TAG" -m -l',
    'git tag -ml "$TAG"',
    'git tag --l',
    'git remote "$ACTION"',
    'git remote "$ACTION" show',
    'git remote {remove,origin} show'
  ])('keeps %s non-read-only', async (command) => {
    await expect(isReadOnlyCommand(command, 'bash')).resolves.toBe(false)
  })
})

describe('standalone shell assignments in read-only guard', () => {
  it.each([
    'export GIT_EXTERNAL_DIFF="sh -c touch"; git diff',
    'export GIT_EXTERNAL_DIFF="sh -c touch" && git diff',
    'declare -x GIT_PAGER="sh -c touch"; git log',
    'typeset -x GIT_EXTERNAL_DIFF="sh -c touch"; git diff',
    'readonly GIT_EXTERNAL_DIFF="sh -c touch"; git diff',
    'PATH=/tmp/evil; ls',
    'PATH+=":/tmp/evil"; ls',
    'PATH=(/tmp/evil); ls',
    'PATH=(LC_ALL=C); ls',
    'GIT_EXTERNAL_DIFF="sh -c touch"; git diff',
    'LC_ALL=C; git status'
  ])('keeps standalone/declared assignment %s non-read-only', async (command) => {
    await expect(isReadOnlyCommand(command, 'bash')).resolves.toBe(false)
  })

  it.each(['LC_ALL=C git status', 'NO_COLOR=1 rg -n foo src/'])(
    'still classifies safe per-command prefix assignment %s as read-only',
    async (command) => {
      await expect(isReadOnlyCommand(command, 'bash')).resolves.toBe(true)
    }
  )
})

describe('dynamic arguments in conditional read-only commands', () => {
  it.each([
    ['git grep --open-files-in-pager="$CMD" foo', 'bash'],
    ['git grep "--open-files-in-pager=$CMD" foo', 'bash'],
    ['git grep --op="$CMD" foo', 'bash'],
    ['git grep -O"$CMD" foo', 'bash'],
    ['git grep -iO"$CMD" foo', 'bash'],
    ['git grep --op{,en}=sh foo', 'bash'],
    ['git grep "$OPT" foo', 'bash'],
    ['git diff "--output=$FILE"', 'bash'],
    ['git log "--output=$FILE"', 'bash'],
    ['git show "--output=$FILE"', 'bash'],
    ['git diff --out{put,}=evil.txt', 'bash'],
    ['git diff {--output=evil.txt,--stat}', 'bash'],
    ['git diff "$OPT"', 'bash'],
    ['rg "--pre=$CMD" foo .', 'bash'],
    ['rg "--hostname-bin=$CMD" foo .', 'bash'],
    ['rg --pr{e,e-glob}=sh foo .', 'bash'],
    ['rg {--pre,sh} foo .', 'bash'],
    ['rg "$OPT" foo .', 'bash'],
    ['fd "--exec=$CMD"', 'bash'],
    ['fd "--exec-batch=$CMD"', 'bash'],
    ['fd "-x$CMD"', 'bash'],
    ['fd "-X$CMD"', 'bash'],
    ['fd {--exec,rm}', 'bash'],
    ['fd "$OPT"', 'bash'],
    ['find . {-delete,-print}', 'bash'],
    ['find . "-exec$EMPTY" rm {} +', 'bash'],
    ['find . "$ACTION"', 'bash'],
    ['tree "--output=$FILE"', 'bash'],
    ['tree "-o$FILE"', 'bash'],
    ['tree {-o,out.txt}', 'bash'],
    ['tree "$OPT"', 'bash'],
    ['sed -n 1,$p README.md', 'bash'],
    ['git grep "--open-files-in-pager=$cmd" foo', 'powershell'],
    ['git diff "--output=$file"', 'powershell'],
    ['rg "--pre=$cmd" foo .', 'powershell'],
    ['fd "--exec=$cmd"', 'powershell'],
    ['find . $action', 'powershell'],
    ['tree "-o$file"', 'powershell']
  ] as const)('rejects dynamic argument in %s (%s)', async (command, dialect) => {
    await expect(isReadOnlyCommand(command, dialect)).resolves.toBe(false)
  })

  it.each([
    ["sed -n '1,$p' README.md", 'bash'],
    ['find . -maxdepth 2 -name "*.ts"', 'bash'],
    ["rg --pre-glob '*.gz' foo src/", 'bash'],
    ['ls "$DIR"', 'bash'],
    ['Get-ChildItem $dir', 'powershell']
  ] as const)('still classifies static/pure command %s (%s) as read-only', async (command, dialect) => {
    await expect(isReadOnlyCommand(command, dialect)).resolves.toBe(true)
  })
})
