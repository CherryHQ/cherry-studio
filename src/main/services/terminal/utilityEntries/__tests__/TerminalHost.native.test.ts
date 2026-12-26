import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  terminalConversationId,
  terminalGeneration,
  terminalOperationId,
  terminalResourceId,
  type TerminalCommand,
  type TerminalContext,
  type TerminalLaunch,
  type TerminalMutation,
  type TerminalResourceId,
  type TerminalResourceState
} from '../../contracts'
import { GhosttyRuntime } from '../../ghostty/GhosttyRuntime'
import { TerminalHost } from '../TerminalHost'

const context: TerminalContext = { contextId: 'runtime', bindingId: 'connection', revision: 0 }
const root = process.cwd()
const launch = (script: string): Extract<TerminalLaunch, { kind: 'pipe' }> => ({
  kind: 'pipe',
  shell: 'bash',
  file: '/bin/bash',
  args: ['--noprofile', '--norc', '-c', script],
  cwd: root,
  env: { PATH: '/usr/bin:/bin' },
  stdin: ''
})
const logger = { debug() {}, info() {}, warn() {}, error() {} }

function createHost(
  outputDelayMs = 0,
  ghosttyDirectory = path.join(root, 'resources/terminal/ghostty'),
  helperFile = path.join(root, 'resources/binaries', `${process.platform}-${process.arch}`, 'terminal-scope')
) {
  const host = new TerminalHost(
    {
      host: {
        conversationId: terminalConversationId.parse(randomUUID()),
        generation: terminalGeneration.parse(randomUUID())
      },
      helperFile,
      ghosttyDirectory
    },
    logger
  )
  let sequence = 0
  const mutation = (command: TerminalCommand): TerminalMutation => {
    sequence++
    return {
      host: host.init.host,
      admissionRevision: 0,
      operation: { id: terminalOperationId.parse(`${host.init.host.generation}:${sequence}`), sequence },
      command
    }
  }
  const run = (command: TerminalCommand) => host.mutate(mutation(command))
  const states = new Map<string, TerminalResourceState>()
  const controller = new AbortController()
  const observing = host.observe(host.init.host, {
    signal: controller.signal,
    input: (async function* () {})(),
    logger,
    write: async (frame) => {
      if (frame.metadata.kind === 'output' && outputDelayMs)
        await new Promise((resolve) => setTimeout(resolve, outputDelayMs))
      if (frame.metadata.kind === 'state' && frame.payload) {
        const state = JSON.parse(Buffer.from(frame.payload).toString()) as TerminalResourceState
        states.set(state.id, state)
      }
    }
  })
  const dispose = async () => {
    await host.seal(host.init.host, 1)
    controller.abort()
    await observing
  }
  return { host, mutation, run, states, dispose }
}

describe.skipIf(process.platform === 'win32')('TerminalHost real executions', { tags: ['native/macos'] }, () => {
  beforeAll(() => execFileSync('node', ['native/terminal-scope/build.cjs'], { cwd: root }))

  it.each([false, true])(
    'invalidates detached history after a sticky VT failure without losing the sibling PTY (stopping: %s)',
    async (stopping) => {
      const item = createHost()
      const host = item.host.init.host
      const start = async (script: string, id = terminalResourceId.parse(randomUUID())) => {
        await item.run({
          kind: 'start',
          id,
          context,
          retention: { kind: 'session' },
          launch: {
            kind: 'pty',
            shell: 'bash',
            file: '/bin/bash',
            args: ['--noprofile', '--norc', '-c', script],
            cwd: root,
            env: { PATH: '/usr/bin:/bin' },
            cols: 80,
            rows: 24
          }
        })
        return { host, id, viewId: randomUUID(), rowStart: 0, offset: 0, revision: null }
      }
      const call = GhosttyRuntime.prototype.call
      const brokenId = terminalResourceId.parse(randomUUID())
      let failed: number | bigint | undefined
      const fault = vi.spyOn(GhosttyRuntime.prototype, 'call').mockImplementation(function (
        this: GhosttyRuntime,
        name,
        ...args
      ) {
        const result = call.call(this, name, ...args)
        if (
          name === 'ghostty_terminal_vt_write' &&
          Buffer.from(this.bytes(Number(args[1]), Number(args[2]))).includes('PRESSURE')
        ) {
          if (stopping)
            void item.run({
              kind: 'stop',
              id: brokenId,
              actor: { kind: 'agent', context },
              cancelRevision: 0,
              controlRevision: 0,
              reason: 'terminal_close'
            })
          failed = args[0]
        }
        // An allocation failure inside Ghostty leaves vt_write successful and sets only the sticky flag.
        if (name === 'ghostty_terminal_get' && args[0] === failed && args[1] === 33)
          this.bytes(Number(args[2]), 1)[0] = 1
        return result
      })
      try {
        await item.run({ kind: 'bind', context })
        const sibling = await start('printf HEALTHY; sleep 10')
        await expect.poll(() => item.host.view(sibling).snapshot.rowData[0].text).toContain('HEALTHY')
        const broken = await start('printf PRESSURE; sleep 10', brokenId)
        await expect.poll(() => item.states.get(broken.id)?.screenAvailable).toBe(false)
        expect(item.states.get(broken.id)?.stopReason).toBe('history_unavailable')
        expect(() => item.host.view(broken)).toThrow('unavailable')
        expect(() => item.host.listBlocks({ ...broken, cursor: null, expectedIndexRevision: null, limit: 32 })).toThrow(
          'unavailable'
        )
        expect(() =>
          item.host.setSearch({ ...broken, queryRevision: 1, scope: { kind: 'terminal' }, needle: 'PRESSURE' })
        ).toThrow('unavailable')
        // The PTY can need the three-second force escalation before it confirms cleanup.
        await expect.poll(() => item.states.get(broken.id)?.cleanup, { timeout: 5000 }).toBe('confirmed')
        expect(item.host.view(sibling).snapshot.rowData[0].text).toContain('HEALTHY')
        item.host.setSearch({ ...sibling, queryRevision: 1, scope: { kind: 'terminal' }, needle: 'HEALTHY' })
        await expect.poll(() => item.host.view(sibling).search?.count).toBe(1)
      } finally {
        fault.mockRestore()
        await item.dispose()
      }
    }
  )

  it.each(['ghostty-vt.wasm', 'ghostty-write-pty.wasm'])(
    'rejects a same-revision %s with different bytes before PTY launch',
    async (file) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'ghostty-assets-'))
      const item = createHost(0, directory)
      try {
        await cp(path.join(root, 'resources/terminal/ghostty'), directory, { recursive: true })
        // An empty custom section preserves the WASM exports and embedded revision.
        await appendFile(path.join(directory, file), Uint8Array.of(0, 1, 0))
        await item.run({ kind: 'bind', context })
        const receipt = await item.run({
          kind: 'start',
          id: terminalResourceId.parse(randomUUID()),
          context,
          retention: { kind: 'session' },
          launch: {
            kind: 'pty',
            shell: 'bash',
            file: '/bin/bash',
            args: ['--noprofile', '--norc', '-c', 'exit 0'],
            cwd: root,
            env: { PATH: '/usr/bin:/bin' },
            cols: 80,
            rows: 24
          }
        })
        expect(receipt).toMatchObject({
          kind: 'resource',
          resource: { process: { kind: 'lost', message: `${file} hash mismatch` } }
        })
      } finally {
        await item.dispose()
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  it('recovers PTY initialization after a transient Ghostty asset failure', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ghostty-assets-'))
    const item = createHost(0, directory)
    const host = item.host.init.host
    const start = (id: TerminalResourceId, script: string) =>
      item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: {
          kind: 'pty',
          shell: 'bash',
          file: '/bin/bash',
          args: ['--noprofile', '--norc', '-c', script],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
          cols: 80,
          rows: 24
        }
      })
    try {
      const source = path.join(root, 'resources/terminal/ghostty')
      await cp(source, directory, { recursive: true })
      const asset = path.join(directory, 'ghostty-vt.wasm')
      const original = await readFile(asset)
      await rm(asset)
      await item.run({ kind: 'bind', context })
      const failedId = terminalResourceId.parse(randomUUID())
      expect(await start(failedId, 'exit 0')).toMatchObject({
        kind: 'resource',
        resource: { process: { kind: 'lost' } }
      })
      await writeFile(asset, original)
      const recoveredId = terminalResourceId.parse(randomUUID())
      expect(await start(recoveredId, 'printf RECOVERED; sleep 10')).toMatchObject({
        kind: 'resource',
        resource: { process: { kind: 'running' } }
      })
      const view = { host, id: recoveredId, viewId: randomUUID(), rowStart: 0, offset: 0, revision: null }
      await expect.poll(() => item.host.view(view).snapshot.rowData[0].text).toContain('RECOVERED')
    } finally {
      await item.dispose()
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('preserves legacy mouse coordinates through PTY writes and wheel repetition', async () => {
    const item = createHost()
    const id = terminalResourceId.parse(randomUUID())
    try {
      await item.run({ kind: 'bind', context })
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: {
          kind: 'pty',
          shell: 'bash',
          file: '/bin/bash',
          args: [
            '--noprofile',
            '--norc',
            '-c',
            "stty raw -echo; printf '\\033[?1000hREADY'; dd bs=1 count=18 2>/dev/null | od -An -tx1 | tr -d '[:space:]'"
          ],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
          cols: 128,
          rows: 24
        }
      })
      const output = () => Buffer.from(item.host.read(item.host.init.host, id, 0, 1024).data).toString()
      await expect.poll(output).toContain('READY')
      await item.run({ kind: 'control', id, actor: { kind: 'user' }, controlRevision: 0, target: { kind: 'user' } })
      const control = { id, actor: { kind: 'user' }, controlRevision: 1, geometryEpoch: 0 } as const
      const event = {
        mods: 0,
        x: 761,
        y: 17,
        screenWidth: 1024,
        screenHeight: 384,
        cellWidth: 8,
        cellHeight: 16,
        paddingLeft: 0,
        paddingRight: 0,
        paddingTop: 0,
        paddingBottom: 0,
        anyButtonPressed: false
      }
      await item.run({ ...control, kind: 'mouse', event: { ...event, action: 'press', button: 1 } })
      await item.run({ ...control, kind: 'wheel', rows: -2, event: { ...event, x: 769, action: 'press', button: 4 } })
      await expect.poll(output).toContain('1b5b4d2080221b5b4d6081221b5b4d608122')
    } finally {
      await item.dispose()
    }
  })

  it('keeps long PTY output readable past five thousand rows through the ordinary view path', async () => {
    const item = createHost()
    const id = terminalResourceId.parse(randomUUID())
    try {
      await item.run({ kind: 'bind', context })
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: {
          kind: 'pty',
          shell: 'bash',
          file: '/bin/bash',
          args: ['--noprofile', '--norc', '-c', "printf 'LINE_%05d output\\n' {0..9999}"],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
          cols: 160,
          rows: 24
        }
      })
      await expect.poll(() => item.states.get(id)?.cleanup).toBe('confirmed')
      const input = { host: item.host.init.host, id, viewId: randomUUID(), rowStart: 0, revision: null }
      const first = item.host.view({ ...input, offset: 20000 })
      expect(first.sourceTotal).toBeGreaterThanOrEqual(10000)
      expect(first.scrollOffset).toBeGreaterThan(5000)
      expect(first.snapshot.rowData[0].text).toBe('LINE_00000 output')
      expect(first.scrollOffset).toBe(first.sourceTotal! - first.snapshot.rows)
      let bottom = item.host.view({ ...input, offset: 0 })
      const texts = bottom.snapshot.rowData.map((row) => row.text)
      let rowStart = bottom.rowIndices.length
      while (!bottom.complete) {
        bottom = item.host.view({ ...input, offset: 0, revision: bottom.revision, rowStart })
        texts.push(...bottom.snapshot.rowData.map((row) => row.text))
        rowStart += bottom.rowIndices.length
      }
      expect(texts).toContain('LINE_09999 output')
    } finally {
      await item.dispose()
    }
  })

  it('answers a burst of terminal queries without closing the PTY', async () => {
    const item = createHost()
    const id = terminalResourceId.parse(randomUUID())
    try {
      await item.run({ kind: 'bind', context })
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: {
          kind: 'pty',
          shell: 'bash',
          file: '/bin/bash',
          args: [
            '--noprofile',
            '--norc',
            '-c',
            "stty raw -echo; printf '\\033[6n%.0s' {1..50}; IFS= read -r -n 300 reply; [[ ${#reply} == 300 ]] && printf REPLIES_RECEIVED"
          ],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
          cols: 80,
          rows: 24
        }
      })
      await expect
        .poll(() => Buffer.from(item.host.read(item.host.init.host, id, 0, 4096).data).toString())
        .toContain('REPLIES_RECEIVED')
      await expect.poll(() => item.states.get(id)?.cleanup).toBe('confirmed')
      expect(item.states.get(id)?.process).toMatchObject({ kind: 'exited', exitCode: 0 })
    } finally {
      await item.dispose()
    }
  })

  it('deduplicates a lost acknowledgement and rejects changed payload under the same identity', async () => {
    const item = createHost()
    try {
      await item.run({ kind: 'bind', context })
      const id = terminalResourceId.parse(randomUUID())
      const request = item.mutation({
        kind: 'start',
        id,
        context,
        retention: { kind: 'turn', turnId: 'turn' },
        launch: launch('printf ONCE; exit 23')
      })
      const [first, retry] = await Promise.all([item.host.mutate(request), item.host.mutate(request)])
      expect(retry).toEqual(first)
      expect(
        await item.host.mutate({
          ...request,
          command: {
            ...request.command,
            kind: 'start',
            id,
            context,
            retention: { kind: 'session' },
            launch: launch('printf TWICE')
          }
        })
      ).toEqual({ kind: 'rejected', reason: 'identity_conflict' })
      await expect.poll(() => item.states.get(id)?.cleanup).toBe('confirmed')
      expect(item.states.get(id)?.process).toEqual({ kind: 'exited', exitCode: 23, signal: null })
      expect(await item.run({ kind: 'promote', id, context, cancelRevision: 0 })).toMatchObject({
        kind: 'resource',
        resource: { process: { kind: 'exited', exitCode: 23 }, retention: { kind: 'turn' }, cancelRevision: 0 }
      })
      expect(Buffer.from(item.host.read(item.host.init.host, id, 0, 1024).data).toString()).toBe('ONCE')
      expect(item.host.release(item.host.init.host, id)).toBe(true)
      for (let n = 0; n < 1024; n++) await item.run({ kind: 'bind', context })
      expect(await item.host.mutate(request)).toEqual({ kind: 'rejected', reason: 'outcome_unknown' })
    } finally {
      await item.dispose()
    }
  })

  it('commits background retention before a captured Agent Stop and preserves the deadline', async () => {
    const item = createHost()
    try {
      await item.run({ kind: 'bind', context })
      const id = terminalResourceId.parse(randomUUID())
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'turn', turnId: 'turn' },
        launch: { ...launch('sleep 60'), deadlineAt: Date.now() + 500 }
      })
      const promoted = await item.run({ kind: 'promote', id, context, cancelRevision: 0 })
      expect(promoted.kind === 'resource' && promoted.resource.retention).toEqual({ kind: 'session' })
      expect(
        await item.run({
          kind: 'stop',
          id,
          actor: { kind: 'agent', context },
          cancelRevision: 0,
          controlRevision: 0,
          reason: 'agent_stop'
        })
      ).toEqual({ kind: 'rejected', reason: 'stale_control' })
      await expect.poll(() => item.states.get(id)?.cleanup).toBe('confirmed')
      expect(item.states.get(id)?.stopReason).toBe('deadline')
      expect(await item.run({ kind: 'promote', id, context, cancelRevision: 1 })).toEqual({
        kind: 'rejected',
        reason: 'closing'
      })
      expect(item.states.get(id)?.process).toEqual({ kind: 'exited', exitCode: null, signal: 15 })
    } finally {
      await item.dispose()
    }
  })

  it('forwards focus changes byte-for-byte only from the current user controller', async () => {
    const item = createHost()
    const id = terminalResourceId.parse(randomUUID())
    try {
      await item.run({ kind: 'bind', context })
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: {
          kind: 'pty',
          shell: 'bash',
          file: '/bin/bash',
          args: [
            '--noprofile',
            '--norc',
            '-c',
            "stty raw -echo; printf '\\033[?1004hREADY'; dd bs=1 count=6 2>/dev/null | od -An -tx1"
          ],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
          cols: 80,
          rows: 24
        }
      })
      const output = () => Buffer.from(item.host.read(item.host.init.host, id, 0, 1024).data).toString()
      await expect.poll(output).toContain('READY')
      await item.run({ kind: 'control', id, actor: { kind: 'user' }, controlRevision: 0, target: { kind: 'user' } })
      const focus = { kind: 'focus', id, actor: { kind: 'user' }, controlRevision: 1 } as const
      expect(await item.run({ ...focus, controlRevision: 0, focused: true })).toMatchObject({
        kind: 'rejected',
        reason: 'stale_control'
      })
      await item.run({ ...focus, focused: false })
      await item.run({ ...focus, focused: true })
      await expect.poll(() => output().replace(/\s/g, '')).toContain('READY1b5b4f1b5b49')
    } finally {
      await item.dispose()
    }
  })

  it('preserves user-owned PTY input across runtime release and rejects stale Agent input', async () => {
    const item = createHost()
    try {
      await item.run({ kind: 'bind', context })
      const id = terminalResourceId.parse(randomUUID())
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: {
          kind: 'pty',
          shell: 'bash',
          file: '/bin/bash',
          args: ['--noprofile', '--norc', '-i'],
          cwd: root,
          env: { PATH: '/usr/bin:/bin', PS1: '' },
          cols: 80,
          rows: 24
        }
      })
      await item.run({ kind: 'control', id, actor: { kind: 'user' }, controlRevision: 0, target: { kind: 'user' } })
      await item.run({ kind: 'release-context', context, nextRevision: 1 })
      expect(
        await item.run({ kind: 'input', id, actor: { kind: 'agent', context }, controlRevision: 0, data: 'exit\n' })
      ).toEqual({ kind: 'rejected', reason: 'stale_control' })
      await item.run({
        kind: 'input',
        id,
        actor: { kind: 'user' },
        controlRevision: 1,
        data: 'printf "USER_%s\\n" "ALIVE"\n'
      })
      await expect
        .poll(() => Buffer.from(item.host.read(item.host.init.host, id, 0, 1024).data).toString())
        .toContain('USER_ALIVE')
      expect(item.states.get(id)?.control).toEqual({ kind: 'user' })
      const replacement = { ...context, bindingId: 'replacement', revision: 2 }
      await item.run({ kind: 'bind', context: replacement })
      await item.run({
        kind: 'control',
        id,
        actor: { kind: 'user' },
        controlRevision: 1,
        target: { kind: 'agent', context: replacement }
      })
      await item.run({ kind: 'release-context', context: replacement, nextRevision: 3 })
      await expect
        .poll(() => item.states.get(id))
        .toMatchObject({ control: { kind: 'unassigned' }, controlRevision: 3 })
    } finally {
      await item.dispose()
    }
  })

  it('distinguishes explicit background task Stop from stopping the Agent turn', async () => {
    const item = createHost()
    try {
      await item.run({ kind: 'bind', context })
      const id = terminalResourceId.parse(randomUUID())
      await item.run({ kind: 'start', id, context, retention: { kind: 'session' }, launch: launch('sleep 60') })
      expect(
        await item.run({
          kind: 'stop',
          id,
          actor: { kind: 'agent', context },
          cancelRevision: 0,
          controlRevision: 0,
          reason: 'agent_stop'
        })
      ).toEqual({ kind: 'rejected', reason: 'stale_control' })
      const receipt = await item.run({
        kind: 'stop',
        id,
        actor: { kind: 'agent', context },
        cancelRevision: 0,
        controlRevision: 0,
        reason: 'task_stop'
      })
      expect(receipt.kind === 'resource' && receipt.resource.cleanup).toBe('confirmed')
      expect(receipt.kind === 'resource' && receipt.resource.process).toEqual({
        kind: 'exited',
        exitCode: null,
        signal: 15
      })
    } finally {
      await item.dispose()
    }
  })

  it('seals pending and future admissions without launching another resource', async () => {
    const item = createHost()
    await item.run({ kind: 'bind', context })
    await item.host.seal(item.host.init.host, 1)
    expect(
      await item.run({
        kind: 'start',
        id: terminalResourceId.parse(randomUUID()),
        context,
        retention: { kind: 'session' },
        launch: launch('printf SHOULD_NOT_RUN')
      })
    ).toEqual({ kind: 'rejected', reason: 'closing' })
    expect(item.states.size).toBe(0)
    await item.dispose()
  })

  it('records an expired pre-launch deadline without fabricating a process exit', async () => {
    const item = createHost()
    try {
      await item.run({ kind: 'bind', context })
      const id = terminalResourceId.parse(randomUUID())
      const receipt = await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'turn', turnId: 'turn' },
        launch: { ...launch('printf MUST_NOT_RUN'), deadlineAt: Date.now() - 1 }
      })
      expect(receipt.kind === 'resource' && receipt.resource.process).toEqual({ kind: 'not_started' })
      expect(receipt.kind === 'resource' && receipt.resource.cleanup).toBe('confirmed')
      expect(item.host.read(item.host.init.host, id, 0, 1024).end).toBe(0)
    } finally {
      await item.dispose()
    }
  })

  it('delivers sibling completion while a noisy resource outruns a slow observer', async () => {
    const item = createHost(5)
    try {
      await item.run({ kind: 'bind', context })
      const noisy = terminalResourceId.parse(randomUUID())
      const sibling = terminalResourceId.parse(randomUUID())
      await item.run({ kind: 'start', id: noisy, context, retention: { kind: 'session' }, launch: launch('yes flood') })
      await item.run({
        kind: 'start',
        id: sibling,
        context,
        retention: { kind: 'turn', turnId: 'turn' },
        launch: launch('printf SIBLING_DONE; exit 12')
      })
      await expect.poll(() => item.states.get(sibling)?.cleanup, { timeout: 3000 }).toBe('confirmed')
      expect(item.states.get(sibling)?.process).toEqual({ kind: 'exited', exitCode: 12, signal: null })
    } finally {
      await item.dispose()
    }
  })

  it('upgrades pending root-exit cleanup when the Agent stops its task', async () => {
    const item = createHost()
    try {
      await item.run({ kind: 'bind', context })
      const id = terminalResourceId.parse(randomUUID())
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'session' },
        launch: launch('set -m; sleep 12 & exit 7')
      })
      await expect.poll(() => item.states.get(id)?.cleanup).toBe('pending')
      const result = await item.run({
        kind: 'stop',
        id,
        actor: { kind: 'agent', context },
        cancelRevision: 0,
        controlRevision: 0,
        reason: 'task_stop'
      })
      expect(result).toMatchObject({
        kind: 'resource',
        resource: { cleanup: 'confirmed', process: { kind: 'exited', exitCode: 7 } }
      })
    } finally {
      await item.dispose()
    }
  })

  it.each([false, true])(
    'only releases a stopped job-control scope after all jobs exit (deny identity: %s)',
    async (denyIdentity) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'scope-identity-'))
      try {
        const helper = path.join(dir, 'terminal-scope')
        if (denyIdentity) {
          // Disable identity lookup while keeping real process groups, signals and session scans.
          execFileSync('cc', ['-x', 'c', '-', '-o', helper], {
            cwd: root,
            input: `
#ifdef __APPLE__
#include <mach/mach.h>
#define task_name_for_pid(...) KERN_FAILURE
#else
#define _GNU_SOURCE
#include <sys/syscall.h>
#undef SYS_pidfd_open
#endif
#include "native/terminal-scope/terminalScope.c"
`
          })
        }
        const item = createHost(0, undefined, denyIdentity ? helper : undefined)
        try {
          await item.run({ kind: 'bind', context })
          const id = terminalResourceId.parse(randomUUID())
          await item.run({
            kind: 'start',
            id,
            context,
            retention: { kind: 'turn', turnId: 'turn' },
            launch: launch('set -m; sleep 7 & printf READY; wait')
          })
          await expect
            .poll(() => Buffer.from(item.host.read(item.host.init.host, id, 0, 1024).data).toString())
            .toContain('READY')
          const stopped = await item.run({
            kind: 'stop',
            id,
            actor: { kind: 'user' },
            cancelRevision: 0,
            controlRevision: 0,
            reason: 'user'
          })
          if (!denyIdentity) {
            expect(stopped).toMatchObject({ kind: 'resource', resource: { cleanup: 'confirmed' } })
            expect(item.host.release(item.host.init.host, id)).toBe(true)
            return
          }
          expect(stopped.kind === 'resource' && stopped.resource.cleanup).toBe('unconfirmed')
          expect(item.host.release(item.host.init.host, id)).toBe(false)
          await expect.poll(() => item.states.get(id)?.cleanup, { timeout: 4000 }).toBe('confirmed')
          expect(item.host.release(item.host.init.host, id)).toBe(true)
        } finally {
          await item.dispose()
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  )

  it('preserves a user-owned pipe when its old runtime is released', async () => {
    const item = createHost()
    try {
      await item.run({ kind: 'bind', context })
      const id = terminalResourceId.parse(randomUUID())
      await item.run({
        kind: 'start',
        id,
        context,
        retention: { kind: 'turn', turnId: 'turn' },
        launch: launch('sleep 60')
      })
      await item.run({ kind: 'control', id, actor: { kind: 'user' }, controlRevision: 0, target: { kind: 'user' } })
      await item.run({ kind: 'release-context', context, nextRevision: 1 })
      await expect.poll(() => item.states.get(id)?.control.kind).toBe('user')
      expect(item.states.get(id)?.process.kind).toBe('running')
      expect(item.states.get(id)?.cleanup).toBe('none')
    } finally {
      await item.dispose()
    }
  })
})
