import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { decodeTerminalRows } from '@shared/utils/terminalFrame'

import {
  terminalConversationId,
  terminalGeneration,
  terminalOperationId,
  terminalResourceId,
  type TerminalCommand,
  type TerminalResourceState
} from '../../contracts'
import { ShellIntegration } from '../ShellIntegration'
import { TerminalHost } from '../TerminalHost'

const root = process.cwd()
const powershell = process.env.CHERRY_TEST_PWSH
const waitForHost = (check: () => unknown) => vi.waitFor(check, { timeout: 5000 })
const context = { contextId: 'native-root', bindingId: 'connection', revision: 0 }
function create() {
  const host = new TerminalHost(
    {
      host: {
        conversationId: terminalConversationId.parse(randomUUID()),
        generation: terminalGeneration.parse(randomUUID())
      },
      helperFile: path.join(root, 'resources/binaries', `${process.platform}-${process.arch}`, 'terminal-scope'),
      ghosttyDirectory: path.join(root, 'resources/terminal/ghostty'),
      integrationDirectory: path.join(root, 'resources/terminal/shellIntegration')
    },
    { debug() {}, info() {}, warn() {}, error() {} }
  )
  const states = new Map<string, TerminalResourceState>()
  const abort = new AbortController()
  const observing = host.observe(host.init.host, {
    signal: abort.signal,
    input: (async function* () {})(),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    write: async (frame) => {
      if (frame.metadata.kind === 'state' && frame.payload) {
        const state = JSON.parse(Buffer.from(frame.payload).toString()) as TerminalResourceState
        states.set(state.id, state)
      }
    }
  })
  let sequence = 0
  const mutation = (command: TerminalCommand) => {
    sequence++
    return {
      host: host.init.host,
      admissionRevision: 0,
      operation: { id: terminalOperationId.parse(`${host.init.host.generation}:${sequence}`), sequence },
      command
    }
  }
  const run = (command: TerminalCommand) => host.mutate(mutation(command))
  const dispose = async () => {
    await host.seal(host.init.host, 1)
    abort.abort()
    await observing
  }
  return { host, states, mutation, run, dispose }
}

it.skipIf(process.platform === 'win32')(
  'redraws a full-width zsh prompt and draft on resize without duplicating them or erasing output',
  { tags: ['native/macos'] },
  async () => {
    execFileSync('node', ['native/terminal-scope/build.cjs'], { cwd: root })
    const home = await mkdtemp(path.join(tmpdir(), 'cherry-terminal-resize-'))
    await writeFile(
      path.join(home, '.zshrc'),
      "setopt PROMPT_SUBST\nPROMPT='RESIZE_PROMPT ${(l:$((COLUMNS - 14))::.:)}\n> '\nprintf 'SAVED_OUTPUT\\n'\n"
    )
    const item = create()
    const id = terminalResourceId.parse(randomUUID())
    const draft = `echo RESIZE_DRAFT ${'中文🙂'.repeat(30)}`
    try {
      await item.run({ kind: 'bind', context })
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: {
          kind: 'pty',
          shell: 'zsh',
          file: '/bin/zsh',
          args: [],
          cwd: root,
          env: {
            HOME: home,
            PATH: '/usr/bin:/bin',
            LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
            skip_global_compinit: '1'
          },
          cols: 80,
          rows: 24
        }
      })
      const state = () => item.states.get(id)!
      const text = () => {
        const frame = item.host.view({
          host: item.host.init.host,
          id,
          viewId: 'resize',
          rowStart: 0,
          offset: 0,
          revision: null
        })
        return decodeTerminalRows(frame.snapshot.rowData, frame.styles)
          .map((row) => row.text)
          .join('\n')
      }
      await waitForHost(() => expect(text()).toContain('RESIZE_PROMPT'))
      expect(
        await item.run({
          kind: 'control',
          id,
          actor: { kind: 'user' },
          controlRevision: state().controlRevision,
          target: { kind: 'user' }
        })
      ).toMatchObject({ kind: 'resource' })
      expect(
        await item.run({
          kind: 'paste',
          id,
          actor: { kind: 'user' },
          controlRevision: state().controlRevision,
          geometryEpoch: state().geometryEpoch!,
          data: draft
        })
      ).toMatchObject({ kind: 'resource' })
      await waitForHost(() => expect(text().replaceAll('\n', '')).toContain(draft))
      for (const cols of [100, 80, 100, 80]) {
        const previous = state().outputCursor
        expect(
          await item.run({
            kind: 'resize',
            id,
            actor: { kind: 'user' },
            controlRevision: state().controlRevision,
            geometryEpoch: state().geometryEpoch!,
            cols,
            rows: 24,
            cellWidth: 8,
            cellHeight: 16
          })
        ).toMatchObject({ kind: 'resource' })
        await waitForHost(() => expect(state().outputCursor).toBeGreaterThan(previous))
        await waitForHost(() => {
          const visible = text().replaceAll('\n', '')
          expect(visible).toContain(`RESIZE_PROMPT ${'.'.repeat(cols - 14)}`)
          expect(visible.split('RESIZE_PROMPT')).toHaveLength(2)
          expect(visible.split('RESIZE_DRAFT')).toHaveLength(2)
          expect(visible).toContain(draft)
          expect(visible).toContain('SAVED_OUTPUT')
          expect(state().editor?.kind).toBe('dirty')
        })
      }
    } finally {
      await item.dispose()
      await rm(home, { recursive: true, force: true })
    }
  }
)

describe.skipIf(process.platform === 'win32').each([
  { shell: 'bash', customZdotdir: false },
  { shell: 'zsh', customZdotdir: false },
  { shell: 'zsh', customZdotdir: true },
  { shell: 'powershell', customZdotdir: false }
] as const)('$shell (custom ZDOTDIR: $customZdotdir)', { tags: ['native/macos'] }, ({ shell, customZdotdir }) => {
  let home: string
  let profiles: string
  beforeAll(async () => {
    execFileSync('node', ['native/terminal-scope/build.cjs'], { cwd: root })
    home = await mkdtemp(path.join(tmpdir(), 'cherry-terminal-home-'))
    profiles = customZdotdir ? await mkdtemp(path.join(tmpdir(), 'cherry-terminal-zdotdir-')) : home
    for (const name of ['.zshenv', '.zprofile', '.zshrc', '.zlogin']) {
      await writeFile(path.join(profiles, name), `export CHERRY_PROFILE_ORDER="\${CHERRY_PROFILE_ORDER}${name},"\n`)
    }
  })
  afterAll(async () => {
    await rm(home, { recursive: true, force: true })
    if (customZdotdir) await rm(profiles, { recursive: true, force: true })
  })
  it.skipIf((shell === 'powershell' && !powershell) || customZdotdir)(
    'protects a background job at a prompt until the user reaps it',
    async () => {
      const item = create()
      const id = terminalResourceId.parse(randomUUID())
      const actor = { kind: 'user' } as const
      const state = () => item.states.get(id)!
      const close = () =>
        item.run({
          kind: 'stop',
          id,
          actor,
          reason: 'user',
          onlyIfIdle: true,
          controlRevision: state().controlRevision,
          cancelRevision: state().cancelRevision
        })
      const enter = async (data: string, ready = true) => {
        const revision = state().editor!.revision
        await item.run({ kind: 'input', id, actor, controlRevision: state().controlRevision, data: data + '\r' })
        await waitForHost(() => {
          expect(state().editor?.revision).toBeGreaterThan(revision)
          expect(state().shellFacts?.kind).toBe('prompt')
          if (ready) expect(state().editor?.kind).toBe('empty')
        })
      }
      try {
        await item.run({ kind: 'bind', context })
        await item.run({
          kind: 'start',
          id,
          context,
          retention: { kind: 'session' },
          launch: {
            kind: 'pty',
            shell,
            file: shell === 'powershell' ? powershell! : `/bin/${shell}`,
            args: [],
            cwd: root,
            env: { HOME: home, PATH: '/usr/bin:/bin', LC_ALL: 'C', skip_global_compinit: '1' },
            cols: 80,
            rows: 24
          }
        })
        await waitForHost(() => expect(state()?.editor?.kind).toBe('empty'))
        expect(state().shellFacts).toMatchObject({ kind: 'prompt', noJobs: true })
        expect(await close()).toMatchObject({ kind: 'rejected', reason: 'busy' })
        await item.run({ kind: 'control', id, actor, controlRevision: state().controlRevision, target: actor })
        await waitForHost(() => expect(state().control.kind).toBe('user'))
        await enter(shell === 'powershell' ? '$job = Start-Job { Start-Sleep 10 }' : 'sleep 10 & :')
        expect(await close()).toMatchObject({ kind: 'rejected', reason: 'busy' })
        await enter(shell === 'powershell' ? 'Stop-Job $job' : 'kill %1; wait', false)
        await enter('echo done')
        expect(await close()).toMatchObject({ kind: 'resource', resource: { cleanup: 'confirmed' } })
      } finally {
        await item.dispose()
      }
    }
  )

  if (shell === 'bash') {
    const profile = `trap 'printf "[PROFILE-DEBUG:%s]\\n" "$BASH_COMMAND"' DEBUG\n`

    it('chains the profile DEBUG trap and restores the empty user prompt after one command', async () => {
      const userContext = { contextId: 'user-terminal', bindingId: 'user-terminal', revision: 0 }
      const item = create()
      const id = terminalResourceId.parse(randomUUID())
      const actor = { kind: 'user' } as const
      const state = () => item.states.get(id)!
      const rc = path.join(home, '.bashrc')
      try {
        await writeFile(rc, profile)
        await item.run({ kind: 'bind', context: userContext })
        await item.run({
          kind: 'start',
          id,
          context: userContext,
          retention: { kind: 'session' },
          launch: {
            kind: 'pty',
            shell,
            file: '/bin/bash',
            args: [],
            cwd: root,
            env: { HOME: home, PATH: '/usr/bin:/bin' },
            cols: 80,
            rows: 24
          }
        })
        await waitForHost(() =>
          expect(state()).toMatchObject({ shellFacts: { kind: 'prompt' }, editor: { kind: 'empty' } })
        )
        const prompt = state().shellFacts
        if (prompt?.kind !== 'prompt') throw new Error('Missing Bash prompt')
        await item.run({ kind: 'control', id, actor, controlRevision: state().controlRevision, target: actor })
        await item.run({ kind: 'input', id, actor, controlRevision: state().controlRevision, data: 'printf SUCCESS\r' })
        await waitForHost(() =>
          expect(state()).toMatchObject({
            shellFacts: { kind: 'prompt', revision: prompt.revision + 2 },
            editor: { kind: 'empty' }
          })
        )
        const output = Buffer.from(item.host.read(item.host.init.host, id, 0, 60 * 1024).data).toString()
        expect(output).toContain('[PROFILE-DEBUG:printf SUCCESS]\r\nSUCCESS')
        expect(output).not.toContain('[PROFILE-DEBUG:__cherry_prompt]')
        expect(output).not.toContain(']633;Cherry;')
      } finally {
        await item.dispose()
        await rm(rc, { force: true })
      }
    })

    async function runBash(rc: string | undefined, input: string, userShell: string | undefined) {
      const file = path.join(home, '.bashrc')
      if (rc !== undefined) await writeFile(file, rc)
      try {
        return execFileSync(
          '/bin/bash',
          ['--noprofile', '--rcfile', path.join(root, 'resources/terminal/shellIntegration/bash.bash'), '-i'],
          {
            input,
            encoding: 'utf8',
            timeout: 5000,
            env: {
              PATH: '/usr/bin:/bin',
              HOME: home,
              CHERRY_TERMINAL_USER_SHELL: userShell,
              CHERRY_TERMINAL_TOKEN: 'check'
            }
          }
        )
      } finally {
        if (rc !== undefined) await rm(file)
      }
    }

    it('runs a multiline DEBUG trap for each simple command with the previous status and last argument', async () => {
      const output = await runBash(
        `log_command() { printf '[%s:%s:%s]' "$1" "$2" "$3"; }
trap "log_command \\"\\$BASH_COMMAND\\" \\"\\$?\\" \\"\\$_\\" # quoted arguments
printf '!' " DEBUG
`,
        `printf A; printf B; false; printf 'body:%s:%s' "$?" "$_"\n`,
        '1'
      )
      expect(output).toContain('2;B\x07[printf A:')
      expect(output).toContain(']!A[printf B:0:A]!B[false:0:B]!')
      expect(output).toContain(':1:false]!body:1:false')
      expect(output.split(';B\x07')).toHaveLength(2)
      expect(output).toContain('3;P;0;')
    })

    it('keeps running under set -euT when a conditional DEBUG trap returns nonzero', async () => {
      const output = await runBash(
        `set -euT
trap 'printf "[%s]" "$BASH_COMMAND"; test "$BASH_COMMAND" != "printf DONE"; [[ $BASH_COMMAND != "printf DONE2" ]]' DEBUG
`,
        'if false; then :; else printf TARGET; fi\nprintf DONE\nfalse || printf DONE\nprintf DONE2\n',
        '1'
      )
      const commands = output.slice(output.indexOf('1;P;'))
      expect(commands).toContain('[false][printf TARGET]TARGET')
      expect(commands).toContain('4;B\x07[printf DONE]DONE')
      expect(commands).toContain('5;P;0;')
      expect(commands).toContain('6;B\x07[false][printf DONE]DONE')
      expect(commands).toContain('7;P;0;')
      expect(commands).toContain('8;B\x07[printf DONE2]DONE2')
      expect(commands).toContain('9;P;0;')
      expect(commands).not.toContain('__cherry')
      expect(commands).not.toContain('bind')
      expect(commands).not.toContain('jobs ')
    })

    it.each([
      { rc: undefined, userShell: '1' },
      { rc: '', userShell: '1' },
      { rc: "trap '' DEBUG\n", userShell: '1' },
      { rc: profile, userShell: '0' },
      { rc: profile, userShell: undefined }
    ])(
      'emits only command output and expected frames for rc=$rc and userShell=$userShell',
      async ({ rc, userShell }) => {
        const output = await runBash(rc, 'printf SUCCESS\n', userShell)
        const marker = '\x1b]633;Cherry;check;'
        const prompt = `;P;0;${Buffer.from(root).toString('base64')};accept-line;no-jobs\x07`
        expect(output).toBe(`${marker}1${prompt}${marker}2;B\x07SUCCESS${marker}3${prompt}`)
      }
    )
  }

  it.skipIf(shell !== 'bash')('keeps an interactive prompt when accept-line is unbound under errexit', async () => {
    const rc = path.join(home, '.bashrc')
    await writeFile(rc, `bind -u accept-line\nbind '"\\C-m": operate-and-get-next'\nset -e\n`)
    try {
      const output = execFileSync(
        '/bin/bash',
        ['--noprofile', '--rcfile', path.join(root, 'resources/terminal/shellIntegration/bash.bash'), '-i'],
        {
          input: 'exit\r',
          encoding: 'utf8',
          timeout: 5000,
          env: { ...process.env, HOME: home, CHERRY_TERMINAL_USER_SHELL: '1', CHERRY_TERMINAL_TOKEN: 'check' }
        }
      )
      expect(output).toContain('633;Cherry;check;1;P;')
      expect(output).not.toContain(';accept-line')
    } finally {
      await rm(rc)
    }
  })
  it.skipIf(shell === 'powershell' && !powershell)(
    'preserves shell state, records real command failure, refuses busy commands and rejects stale REPL stdin after takeover',
    async () => {
      const item = create()
      const id = terminalResourceId.parse(randomUUID())
      const actor = { kind: 'agent' as const, context }
      try {
        await item.run({ kind: 'bind', context })
        await item.run({
          kind: 'start',
          id,
          context,
          retention: { kind: 'session' },
          launch: {
            kind: 'pty',
            shell,
            file: shell === 'powershell' ? powershell! : `/bin/${shell}`,
            args: [],
            cwd: root,
            env: {
              PATH: '/usr/bin:/bin',
              HOME: home,
              ...(shell === 'bash' ? { LC_ALL: 'C' } : {}),
              ...(shell === 'zsh' ? { skip_global_compinit: '1' } : {}),
              ...(customZdotdir ? { ZDOTDIR: profiles } : {})
            },
            cols: 80,
            rows: 24
          }
        })
        const state = () => item.states.get(id)!
        const output = () => Buffer.from(item.host.read(item.host.init.host, id, 0, 60 * 1024).data).toString()
        await vi.waitFor(() => expect(state()?.shellFacts?.kind).toBe('prompt'), { timeout: 10_000 })
        const initial = item.host.view({
          host: item.host.init.host,
          id,
          viewId: 'initial',
          rowStart: 0,
          offset: 0,
          revision: null
        })
        expect(initial.sourceContentEnd).toBeLessThan(initial.sourceTotal!)
        item.host.detachView(item.host.init.host, id, 'initial')
        const command = async (data: string, commandId: string) => {
          await waitForHost(() => expect(state().editor?.kind).toBe('empty'))
          const facts = state().shellFacts
          if (facts?.kind !== 'prompt') throw new Error('Shell did not reach its prompt')
          return item.run({
            kind: 'shell-command',
            id,
            actor,
            controlRevision: state().controlRevision,
            promptRevision: facts.revision,
            draftRevision: state().editor!.revision,
            commandId,
            data
          })
        }
        await command(
          shell === 'powershell'
            ? "$env:CHERRY_TERMINAL_TEST='persisted'; Set-Location /; & /usr/bin/false"
            : 'export CHERRY_TERMINAL_TEST=persisted; cd /; false',
          'first'
        )
        await waitForHost(() =>
          expect(state().command, output()).toMatchObject({ id: 'first', status: 'completed', exitCode: 1 })
        )
        expect(state().shellFacts).toMatchObject({ kind: 'prompt', cwd: '/' })
        await command(
          shell === 'powershell'
            ? '[Console]::WriteLine("STATE:$env:CHERRY_TERMINAL_TEST")'
            : 'printf "STATE:%s\\n" "$CHERRY_TERMINAL_TEST"',
          'second'
        )
        await waitForHost(() =>
          expect(state().command).toMatchObject({ id: 'second', status: 'completed', exitCode: 0 })
        )
        if (shell === 'powershell') {
          await command('& /usr/bin/true; Write-Error failed', 'cmdlet-failure')
          await waitForHost(() =>
            expect(state().command).toMatchObject({ id: 'cmdlet-failure', status: 'completed', exitCode: 1 })
          )
        }
        expect(output()).toContain('STATE:persisted')
        if (shell === 'bash' || shell === 'powershell') {
          const send = (data: string) => {
            const facts = state().shellFacts
            if (facts?.kind !== 'program') throw new Error('No running block')
            return item.run({
              kind: 'input',
              id,
              actor,
              controlRevision: state().controlRevision,
              commandId: facts.commandId,
              programRevision: facts.programRevision,
              data
            })
          }
          if (shell === 'powershell') {
            await command(
              '[Console]::Write("ready:reader"); $answer = [Console]::ReadLine(); [Console]::WriteLine("answer:$answer")',
              'single'
            )
            await waitForHost(() => expect(output()).toContain('ready:reader'))
            expect(await send("yes\r$env:CHERRY_LEFTOVER='unexpected'\r")).toMatchObject({ kind: 'resource' })
            await waitForHost(() => expect(state().command?.status).toBe('completed'))
            expect(output()).toContain('answer:yes')
            await command('[Console]::WriteLine("leftover:" + [bool]$env:CHERRY_LEFTOVER)', 'check')
            await waitForHost(() => expect(state().command?.status).toBe('completed'))
            expect(output()).toContain('leftover:False')
          } else {
            if (shell === 'bash') {
              // Deliver the query and the shell's drain challenge in one PTY read.
              const push = ShellIntegration.prototype.push
              let pending = Buffer.alloc(0)
              const grouped = vi
                .spyOn(ShellIntegration.prototype, 'push')
                .mockImplementation(function (this: ShellIntegration, data, output) {
                  pending = Buffer.concat([pending, data])
                  if (!pending.includes(';D;') || pending.at(-1) !== 7) return
                  grouped.mockRestore()
                  push.call(this, pending, output)
                })
              try {
                await command("printf '\\033[5n'", 'grouped-query')
                await waitForHost(() =>
                  expect(state().command).toMatchObject({ id: 'grouped-query', status: 'completed' })
                )
                expect(state().editor?.kind).toBe('empty')
              } finally {
                grouped.mockRestore()
              }
            }
            await command("printf '\\033[5n'; sleep 0.4", 'status-query')
            await waitForHost(() => expect(state().command).toMatchObject({ id: 'status-query', status: 'completed' }))
            expect(state().editor?.kind).toBe('empty')
            await command('printf "ready:%s" reader; read -r answer', 'single')
            await waitForHost(() => expect(output()).toContain('ready:reader'))
            await send('yes\nexport CHERRY_LEFTOVER=unexpected\n')
            await waitForHost(() => expect(state().command?.status).toBe('completed'))
            await command('printf "leftover:%s" "${CHERRY_LEFTOVER-none}"', 'check')
            await waitForHost(() => expect(state().command?.status).toBe('completed'))
            expect(output()).toContain('leftover:none')
            await command(
              'printf "ready:%s" cat; cat; printf "ready:%s" second; read -r second; printf "got:%s" "$second"',
              'compound'
            )
            await waitForHost(() => expect(output()).toContain('ready:cat'))
            await send('\x04')
            await waitForHost(() => expect(output()).toContain('ready:second'))
            await send('still-active\n')
            await waitForHost(() => expect(output()).toContain('got:still-active'))
            await waitForHost(() => expect(state().command?.status).toBe('completed'))
          }
        }
        if (shell === 'bash' || shell === 'zsh') {
          const probe = `${JSON.stringify(process.execPath)} -e 'console.log("ARG_BYTES=" + Buffer.from(process.argv[1]).toString("hex"))'`
          const samples = [
            ['literal-tab', 'A\tB'],
            ['control-bytes', "\t0\ta\tF\n\r\x15\x1b'; echo INJ''ECTED; '\\end"]
          ] as const
          for (const [commandId, argument] of samples) {
            const submitted = `${probe} "${argument}"`
            await command(submitted, commandId)
            await waitForHost(() =>
              expect(state().command).toMatchObject({ id: commandId, status: 'completed', exitCode: 0 })
            )
            expect(output()).toContain(`ARG_BYTES=${Buffer.from(argument).toString('hex')}\r\n`)
            expect(output()).not.toContain('INJECTED')
            const view = item.host.view({
              host: item.host.init.host,
              id,
              viewId: 'bytes',
              rowStart: 0,
              offset: 0,
              revision: null
            })
            expect(view.blocks?.at(-1)).toMatchObject({ command: submitted, status: 'completed', exitCode: 0 })
            item.host.detachView(item.host.init.host, id, 'bytes')
          }
          const multiline = ["printf '%s\\n' '中文🙂' \"quote'kept\" 'back\\slash'", 'false', '', ''].join('\n')
          await command(multiline, 'multiline-unicode')
          await waitForHost(() =>
            expect(state().command, output()).toMatchObject({
              id: 'multiline-unicode',
              status: 'completed',
              exitCode: 1
            })
          )
          expect(output()).toContain("中文🙂\r\nquote'kept\r\nback\\slash\r\n")
          expect(await command(`printf '%s' '${'🙂'.repeat(5000)}'`, 'encoded-capacity')).toEqual({
            kind: 'rejected',
            reason: 'capacity_exceeded'
          })
          expect(state().editor?.kind).toBe('empty')
          expect(state().command?.id).toBe('multiline-unicode')
        }
        if (shell === 'zsh') {
          await command('printf "PROFILE:%s:%s\\n" "$CHERRY_PROFILE_ORDER" "${ZDOTDIR-unset}"', 'profile')
          await waitForHost(() =>
            expect(state().command).toMatchObject({ id: 'profile', status: 'completed', exitCode: 0 })
          )
          expect(output()).toContain(
            `PROFILE:.zshenv,.zprofile,.zshrc,.zlogin,:${customZdotdir ? profiles : 'unset'}\r\n`
          )
        }
        expect(output()).not.toContain(']633;Cherry;')
        const replCommand = `${shell === 'powershell' ? '& ' : ''}${JSON.stringify(process.execPath)} -e 'process.stdout.write("REPL_READY"); process.stdin.once("data",d=>{process.stdout.write("RECEIVED:"+d);process.exit(0)})'`
        await command(replCommand, 'repl')
        await waitForHost(() => expect(state().shellFacts?.kind).toBe('program'))
        await waitForHost(() => expect(output()).toContain('REPL_READY'))
        const facts = state().shellFacts
        expect(facts?.kind).toBe('program')
        if (facts?.kind !== 'program') throw new Error('No program identity')
        expect(facts.command).toBe(replCommand)
        expect(
          await item.run({
            kind: 'shell-command',
            id,
            actor,
            controlRevision: state().controlRevision,
            promptRevision: 0,
            draftRevision: 0,
            commandId: 'busy',
            data: 'echo WRONG'
          })
        ).toEqual({ kind: 'rejected', reason: 'busy' })
        expect(
          await item.run({
            kind: 'input',
            id,
            actor,
            controlRevision: state().controlRevision,
            commandId: 'repl',
            programRevision: facts.programRevision - 1,
            data: 'WRONG\n'
          })
        ).toEqual({ kind: 'rejected', reason: 'stale_control' })
        const request = item.mutation({
          kind: 'input',
          id,
          actor,
          controlRevision: state().controlRevision,
          commandId: 'repl',
          programRevision: facts.programRevision,
          data: '你'
        })
        expect(
          await item.host.mutate({
            ...request,
            host: { ...request.host, generation: terminalGeneration.parse(randomUUID()) }
          })
        ).toEqual({ kind: 'rejected', reason: 'stale_generation' })
        expect(await item.host.mutate(request)).toMatchObject({ kind: 'resource' })
        const control = (target: typeof actor | { kind: 'user' }) =>
          item.run({ kind: 'control', target, id, actor: { kind: 'user' }, controlRevision: state().controlRevision })
        await control({ kind: 'user' })
        expect(await item.run(request.command)).toEqual({ kind: 'rejected', reason: 'stale_control' })
        const userInput = item.mutation({
          kind: 'input',
          id,
          actor: { kind: 'user' },
          controlRevision: state().controlRevision,
          data: '好\n'
        })
        await Promise.all([item.host.mutate(userInput), item.host.mutate(userInput)])

        await waitForHost(() => expect(state().command).toMatchObject({ id: 'repl', status: 'completed', exitCode: 0 }))
        expect(output()).toContain('RECEIVED:你好')
        expect(output()).not.toContain('RECEIVED:WRONG')
        const frame = item.host.view({
          host: item.host.init.host,
          id,
          viewId: 'viewer',
          rowStart: 0,
          offset: 0,
          revision: null
        })
        expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(64 * 1024)
        expect(
          decodeTerminalRows(frame.snapshot.rowData, frame.styles).some((row) => row.text.includes('RECEIVED:你好'))
        ).toBe(true)
        item.host.detachView(item.host.init.host, id, 'viewer')
        if (shell === 'bash') {
          // A fresh submission can establish readiness again, even when typed one key at a time.
          expect(state().editor?.kind).toBe('unknown')
          for (const data of [':', '\r'])
            await item.run({
              kind: 'input',
              id,
              actor: { kind: 'user' },
              controlRevision: state().controlRevision,
              data
            })
          await waitForHost(() => expect(state().editor?.kind).toBe('empty'))
        }
        await control(actor)
        const lastCommand =
          shell === 'powershell'
            ? "[Console]::WriteLine('REOPENED 中文🙂')\n[Console]::WriteLine('SECOND')"
            : 'printf REOPENED'
        const ref = { host: item.host.init.host, id, viewId: 'new-view' }
        if (shell === 'bash') {
          await command("printf 'https://%s\\n' example.org", 'link')
          await waitForHost(() => expect(state().command).toMatchObject({ id: 'link', status: 'completed' }))
          const current = item.host.view({ ...ref, rowStart: 0, offset: 0, revision: null })
          const y = decodeTerminalRows(current.snapshot.rowData, current.styles).findIndex((row) =>
            row.text.startsWith('https://example.org')
          )
          expect(y).toBeGreaterThanOrEqual(0)
          const layout = {
            revision: 1,
            sourceRevision: current.nativeRevision!,
            geometryEpoch: current.geometryEpoch,
            spans: [{ sourceStart: current.sourceTotal! - current.snapshot.rows + y, targetStart: 0, count: 1 }]
          }
          const painted = item.host.view({ ...ref, rowStart: 0, offset: 0, revision: current.revision, layout })
          item.host.view({
            ...ref,
            rowStart: 0,
            offset: 0,
            revision: painted.revision,
            layout: { ...layout, revision: 2 }
          })
          expect(
            item.host.link({ ...ref, revision: painted.revision, geometryEpoch: painted.geometryEpoch, x: 2, y: 0 })
          ).toBe('https://example.org')
        }
        await command(lastCommand, 'last')
        await waitForHost(() =>
          expect(state().command, output()).toMatchObject({ id: 'last', status: 'completed', exitCode: 0 })
        )
        expect(
          item.host.view({ host: item.host.init.host, id, viewId: 'new-view', rowStart: 0, offset: 0, revision: null })
            .resource.id
        ).toBe(id)
        const list = item.host.listBlocks({ ...ref, cursor: null, expectedIndexRevision: null, limit: 32 })
        expect(list.kind).toBe('blocks')
        if (list.kind !== 'blocks') throw new Error('No blocks')
        const previous = list.blocks.at(-1)!
        expect(
          item.host.readBlock({ ...ref, blockId: previous.id, part: 'command', consistency: { kind: 'latest' } })
        ).toMatchObject({ kind: 'content', text: lastCommand })
        const firstQuery = item.host.setSearch({
          ...ref,
          queryRevision: 1,
          scope: { kind: 'terminal' },
          needle: 'REOPENED'
        })
        await waitForHost(() => {
          const frame = item.host.view({ ...ref, rowStart: 0, offset: 0, revision: null })
          expect(frame.search?.count).toBeGreaterThan(0)
        })
        item.host.setSearch({
          ...ref,
          queryRevision: 2,
          scope: { kind: 'block', blockId: previous.id },
          needle: 'printf'
        })
        item.host.closeSearch({ ...ref, queryRevision: firstQuery.queryRevision })
        await waitForHost(() =>
          expect(item.host.view({ ...ref, rowStart: 0, offset: 0, revision: null }).search?.queryRevision).toBe(2)
        )
        const emptyQuery = { ...ref, queryRevision: 3, scope: { kind: 'terminal' as const }, needle: '' }
        expect(item.host.setSearch(emptyQuery).status).toBe('unavailable')
        expect(item.host.setSearch(emptyQuery).status).toBe('unavailable')
        item.host.closeSearch({ ...ref, queryRevision: 4 })
        expect(() => item.host.setSearch({ ...emptyQuery, queryRevision: 4, needle: 'REOPENED' })).toThrow(
          'Stale terminal search'
        )
        const currentQuery = { ...emptyQuery, queryRevision: 5, needle: 'REOPENED' }
        item.host.setSearch(currentQuery)
        item.host.closeSearch({ ...ref, queryRevision: 5 })
        expect(item.host.setSearch(currentQuery)).toMatchObject({
          status: 'unavailable',
          count: 0,
          selected: null,
          matches: []
        })
        await item.run({
          kind: 'control',
          id,
          actor: { kind: 'user' },
          controlRevision: state().controlRevision,
          target: { kind: 'user' }
        })
        await waitForHost(() => expect(state().editor?.kind).toBe('empty'))
        const prompt = state().shellFacts
        if (prompt?.kind !== 'prompt' || !state().editor) throw new Error('No empty prompt')
        const repeat = item.mutation({
          kind: 'rerun',
          id,
          actor: { kind: 'user' },
          controlRevision: state().controlRevision,
          blockId: previous.id,
          contentRevision: previous.contentRevision,
          promptRevision: prompt.revision,
          draftRevision: state().editor!.revision
        })
        await Promise.all([item.host.mutate(repeat), item.host.mutate(repeat)])
        await waitForHost(() =>
          expect(state().command).toMatchObject({ id: `repeat:${repeat.operation.id}`, status: 'completed' })
        )
        const after = item.host.listBlocks({ ...ref, cursor: null, expectedIndexRevision: null, limit: 32 })
        expect(after.kind === 'blocks' && after.blocks.length).toBe(list.blocks.length + 1)
        if (shell === 'bash') {
          await item.run({
            kind: 'input',
            id,
            actor: { kind: 'user' },
            controlRevision: state().controlRevision,
            data: "printf '\\033[5n'; sleep 0.4\r"
          })
          await waitForHost(() => expect(state().shellFacts?.kind).toBe('program'))
          await waitForHost(() => expect(state().shellFacts?.kind).toBe('prompt'))
          expect(state().editor?.kind).toBe('unknown')
          await item.run({
            kind: 'input',
            id,
            actor: { kind: 'user' },
            controlRevision: state().controlRevision,
            data: '\x15sleep 1\nx'
          })
          await waitForHost(() => expect(state().shellFacts?.kind).toBe('program'))
          await waitForHost(() => expect(state().shellFacts?.kind).toBe('prompt'))
          const facts = state().shellFacts
          if (facts?.kind !== 'prompt' || repeat.command.kind !== 'rerun') throw new Error('Missing prompt')
          expect(
            await item.run({
              ...repeat.command,
              promptRevision: facts.revision,
              draftRevision: state().editor!.revision
            })
          ).toEqual({ kind: 'rejected', reason: 'busy' })
          const typeLine = async (data: string) => {
            const before = state().shellFacts
            if (before?.kind !== 'prompt') throw new Error('Missing Bash prompt')
            await item.run({
              kind: 'input',
              id,
              actor: { kind: 'user' },
              controlRevision: state().controlRevision,
              data
            })
            await waitForHost(() => {
              const next = state().shellFacts
              expect(next?.kind === 'prompt' && next.revision > before.revision).toBe(true)
            })
          }
          const expectRecallBlocked = async (expected: string) => {
            const recalled = state().shellFacts
            if (recalled?.kind !== 'prompt' || repeat.command.kind !== 'rerun')
              throw new Error('Missing recalled prompt')
            expect(output()).toContain(expected + '\r\n')
            expect(
              await item.run({
                ...repeat.command,
                promptRevision: recalled.revision,
                draftRevision: state().editor!.revision
              })
            ).toEqual({ kind: 'rejected', reason: 'busy' })
          }
          await typeLine(
            "\x15bind '\"Z\": previous-history'; bind '\"X\\C-m\": operate-and-get-next'; history -s 'echo BOUND'; history -s 'echo SECOND'\r"
          )
          await typeLine('ZZX\r')
          await expectRecallBlocked('BOUND')
          await typeLine("\x15bind -r '\\130\\C-m'; bind '\"\\132\": self-insert'; bind '\"\\130\": self-insert'\r")
          await typeLine(':\r')
          expect(state().editor?.kind).toBe('empty')
          await typeLine(
            "bind '\"XX\": previous-history'; bind '\"Y\\C-m\": operate-and-get-next'; history -s 'echo PREFIX'; history -s 'echo SECOND'\r"
          )
          await typeLine('XXXXY\r')
          await expectRecallBlocked('PREFIX')
          await typeLine(
            "\x15bind -r '\\130\\130'; bind -r '\\131\\C-m'; bind '\"\\131\": self-insert'; bind '\"\\130\": self-insert'\r"
          )
          await typeLine(':\r')
          expect(state().editor?.kind).toBe('empty')
          await typeLine(
            "\x15bind '\"q\\C-m\":\"\\C-p\\C-p\\C-o\"'; history -s 'echo FIRST'; history -s 'echo SECOND'\r"
          )
          await typeLine('q\r')
          await expectRecallBlocked('FIRST')
        }
        if (shell === 'zsh') {
          await waitForHost(() => expect(state().editor?.kind).toBe('empty'))
          const type = (data: string) =>
            item.run({ kind: 'input', id, actor: { kind: 'user' }, controlRevision: state().controlRevision, data })
          await type("printf 'first\\nsecond'; sleep 1\r")
          await waitForHost(() => expect(output()).toContain('first\r\nsecond'))
          const running = item.host.listBlocks({ ...ref, cursor: null, expectedIndexRevision: null, limit: 32 })
          if (running.kind !== 'blocks') throw new Error('No running block')
          const blockId = running.blocks.at(-1)!.id
          const content = item.host.readBlock({ ...ref, blockId, part: 'output', consistency: { kind: 'latest' } })
          expect(content).toMatchObject({ kind: 'content', text: 'first\nsecond' })
          if (content.kind === 'content') expect(content.mapping.length).toBeGreaterThan(0)
          await type('x')
          await waitForHost(() => expect(state().shellFacts?.kind).toBe('prompt'))
          const facts = state().shellFacts
          if (facts?.kind !== 'prompt' || repeat.command.kind !== 'rerun') throw new Error('Missing prompt')
          expect(
            await item.run({
              ...repeat.command,
              promptRevision: facts.revision,
              draftRevision: state().editor!.revision
            })
          ).toEqual({ kind: 'rejected', reason: 'busy' })
        }
        if (shell === 'powershell') {
          const interactive = "[Console]::WriteLine('INTERACTIVE 中文🙂')"
          await item.run({
            kind: 'input',
            id,
            actor: { kind: 'user' },
            controlRevision: state().controlRevision,
            data: `${interactive}\r`
          })
          await waitForHost(() => {
            const blocks = item.host.listBlocks({ ...ref, cursor: null, expectedIndexRevision: null, limit: 32 })
            expect(blocks.kind === 'blocks' && blocks.blocks.at(-1)).toMatchObject({
              command: interactive,
              status: 'completed',
              exitCode: 0
            })
          })
        }
        await item.run({
          kind: 'paste',
          id,
          actor: { kind: 'user' },
          controlRevision: state().controlRevision,
          geometryEpoch: state().geometryEpoch!,
          data: 'unfinished'
        })
        expect(state().editor?.kind).toBe('dirty')
        if (repeat.command.kind !== 'rerun') throw new Error('No repeat command')
        expect(await item.run({ ...repeat.command, controlRevision: state().controlRevision })).toEqual({
          kind: 'rejected',
          reason: 'busy'
        })
      } finally {
        await item.dispose()
      }
    }
  )
})
