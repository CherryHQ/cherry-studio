import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  terminalConversationId,
  terminalGeneration,
  terminalOperationId,
  terminalResourceId,
  type TerminalCleanup,
  type TerminalCommand,
  type TerminalContext,
  type TerminalMutation
} from '../../contracts'
import { GhosttyRuntime } from '../../ghostty/GhosttyRuntime'
import type { ManagedProcessOptions } from '../ManagedProcess'

const { processes, FakeManagedProcess } = vi.hoisted(() => {
  const processes = new Map<string, FakeManagedProcess>()
  class FakeManagedProcess {
    constructor(readonly options: ManagedProcessOptions) {
      processes.set(options.id, this)
    }

    start = vi.fn(async () => {})
    write = vi.fn(async () => {})
    resize = vi.fn()
    close = vi.fn(async (): Promise<TerminalCleanup> => {
      this.options.onClosed('confirmed')
      return 'confirmed'
    })

    emitOutput(data: Uint8Array, source: 'stdout' | 'stderr' | 'terminal' = 'terminal') {
      this.options.onOutput(data, source)
    }
  }
  return { processes, FakeManagedProcess }
})

vi.mock('../ManagedProcess', () => ({ ManagedProcess: FakeManagedProcess }))

import { TerminalHost } from '../TerminalHost'

const root = process.cwd()
const context: TerminalContext = { contextId: 'runtime', bindingId: 'connection', revision: 0 }
const logger = { debug() {}, info() {}, warn() {}, error() {} }

async function createPtyHost() {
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

  const id = terminalResourceId.parse(randomUUID())
  await run({ kind: 'bind', context })
  await run({
    kind: 'start',
    id,
    context,
    retention: { kind: 'session' },
    launch: {
      kind: 'pty',
      shell: 'bash',
      file: '/bin/bash',
      args: ['--noprofile', '--norc'],
      cwd: root,
      env: { PATH: '/usr/bin:/bin' },
      cols: 80,
      rows: 24
    }
  })

  const proc = processes.get(id)
  if (!proc) throw new Error('Missing FakeManagedProcess')
  const ref = { host: host.init.host, id, viewId: 'view-1' }

  const dispose = async () => {
    await host.seal(host.init.host, 1)
    host.release(host.init.host, id)
    processes.delete(id)
  }

  return { host, id, ref, proc, dispose }
}

describe('TerminalHost search revision fencing', () => {
  const disposables: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (disposables.length) {
      await disposables.pop()!()
    }
    processes.clear()
  })

  it.each(['terminal', 'block'] as const)(
    'selects the first %s hit on settle, reopen and query change',
    async (kind) => {
      const item = await createPtyHost()
      disposables.push(item.dispose)
      const { host, ref, proc } = item
      const launch = proc.options.launch
      if (launch.kind !== 'pty') throw new Error('Expected PTY launch')
      const token = launch.env.CHERRY_TERMINAL_TOKEN
      const cwd = Buffer.from('/tmp').toString('base64')
      const cmd = Buffer.from('run').toString('base64')
      proc.emitOutput(
        Buffer.from(
          `\x1b]633;Cherry;${token};1;P;0;${cwd}\x07$ run\r\n` +
            `\x1b]633;Cherry;${token};2;B;${cmd}\x07` +
            'FINDTOK other FINDTOK\r\nFINDTOK other FINDTOK\r\n' +
            `\x1b]633;Cherry;${token};3;P;0;${cwd}\x07`
        )
      )
      const view = () => host.view({ ...ref, rowStart: 0, offset: 0, revision: null }).search
      view()
      const list = host.listBlocks({ ...ref, cursor: null, expectedIndexRevision: null, limit: 16 })
      if (list.kind !== 'blocks') throw new Error('Expected blocks list')
      const scope = kind === 'terminal' ? { kind } : { kind, blockId: list.blocks[0].id }
      const search = async (queryRevision: number, needle: string, count: number) => {
        host.setSearch({ ...ref, queryRevision, scope, needle })
        const result = await vi.waitFor(() => {
          const frame = view()
          expect(frame).toMatchObject({ queryRevision, status: 'caught-up', count })
          return frame!
        })
        expect(result.selected).toMatchObject({ index: 0 })
        return result
      }

      let result = await search(1, 'FINDTOK', 4)
      const navigate = (direction: 'next' | 'previous', index: number) => {
        const { queryRevision, resultRevision } = result
        const next = host.navigateSearch({ ...ref, queryRevision, resultRevision, direction })
        expect(next).toMatchObject({ count: 4, selected: { index } })
        result = next!
      }
      navigate('next', 1)
      navigate('previous', 0)
      navigate('previous', 3)
      navigate('next', 0)
      navigate('next', 1)
      host.closeSearch({ ...ref, queryRevision: 2 })
      result = await search(3, 'FINDTOK', 4)
      navigate('next', 1)
      await search(4, 'other', 2)
      host.setSearch({ ...ref, queryRevision: 5, scope, needle: 'absent' })
      await vi.waitFor(() => {
        expect(view()).toMatchObject({ queryRevision: 5, status: 'caught-up', count: 0, selected: null })
      })
    }
  )

  it('closes and clears a superseded terminal-wide search when closeSearch arrives with a higher queryRevision', async () => {
    const item = await createPtyHost()
    disposables.push(item.dispose)

    item.proc.emitOutput(Buffer.from('ALPHA beta\r\nALPHA gamma\r\n'))
    item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null })

    const initial = item.host.setSearch({
      ...item.ref,
      queryRevision: 1,
      scope: { kind: 'terminal' },
      needle: 'ALPHA'
    })
    expect(initial.queryRevision).toBe(1)

    await vi.waitFor(() => {
      const frame = item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null })
      expect(frame.search).toMatchObject({ queryRevision: 1, status: 'caught-up', count: 2 })
    })

    const caughtUp = item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search!
    const releaseBudget = vi.spyOn(GhosttyRuntime.prototype, 'releaseBudget')

    item.host.closeSearch({ ...item.ref, queryRevision: 2 })

    expect(releaseBudget).toHaveBeenCalledTimes(1)
    expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toBeUndefined()
    expect(
      item.host.navigateSearch({
        ...item.ref,
        queryRevision: 1,
        resultRevision: caughtUp.resultRevision,
        direction: 'next'
      })
    ).toBeNull()
    expect(() =>
      item.host.setSearch({ ...item.ref, queryRevision: 1, scope: { kind: 'terminal' }, needle: 'ALPHA' })
    ).toThrow('Stale terminal search')
    expect(() =>
      item.host.setSearch({ ...item.ref, queryRevision: 2, scope: { kind: 'terminal' }, needle: 'ALPHA' })
    ).toThrow('Stale terminal search')

    item.host.setSearch({ ...item.ref, queryRevision: 3, scope: { kind: 'terminal' }, needle: 'gamma' })
    await vi.waitFor(() => {
      expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toMatchObject({
        queryRevision: 3,
        status: 'caught-up',
        count: 1
      })
    })
  })

  it('closes and clears a superseded block search when closeSearch arrives with a higher queryRevision', async () => {
    const item = await createPtyHost()
    disposables.push(item.dispose)

    const launch = item.proc.options.launch
    if (launch.kind !== 'pty') throw new Error('Expected PTY launch')
    const token = launch.env.CHERRY_TERMINAL_TOKEN
    const cwd = Buffer.from('/tmp').toString('base64')
    const cmd = Buffer.from('echo BLOCK_HIT').toString('base64')
    item.proc.emitOutput(
      Buffer.from(
        `\x1b]633;Cherry;${token};1;P;0;${cwd}\x07$ echo BLOCK_HIT\r\n` +
          `\x1b]633;Cherry;${token};2;B;${cmd}\x07` +
          `BLOCK_HIT line\r\n` +
          `\x1b]633;Cherry;${token};3;P;0;${cwd}\x07`
      )
    )
    item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null })

    const list = item.host.listBlocks({ ...item.ref, cursor: null, expectedIndexRevision: null, limit: 16 })
    expect(list.kind).toBe('blocks')
    if (list.kind !== 'blocks') throw new Error('Expected blocks list')
    const block = list.blocks[0]
    expect(block).toBeDefined()

    item.host.setSearch({
      ...item.ref,
      queryRevision: 1,
      scope: { kind: 'block', blockId: block.id },
      needle: 'BLOCK_HIT'
    })
    await vi.waitFor(() => {
      expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toMatchObject({
        queryRevision: 1,
        status: 'caught-up',
        count: 1
      })
    })

    const caughtUp = item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search!
    const releaseBudget = vi.spyOn(GhosttyRuntime.prototype, 'releaseBudget')

    item.host.closeSearch({ ...item.ref, queryRevision: 2 })

    expect(releaseBudget).toHaveBeenCalledTimes(1)
    expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toBeUndefined()
    expect(
      item.host.navigateSearch({
        ...item.ref,
        queryRevision: 1,
        resultRevision: caughtUp.resultRevision,
        direction: 'next'
      })
    ).toBeNull()
  })

  it('retains same-revision close tombstones for idempotent retry and clears them on a later higher-revision close', async () => {
    const item = await createPtyHost()
    disposables.push(item.dispose)

    item.proc.emitOutput(Buffer.from('ALPHA beta\r\nALPHA gamma\r\n'))
    item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null })

    const query = { ...item.ref, queryRevision: 1, scope: { kind: 'terminal' as const }, needle: 'ALPHA' }
    item.host.setSearch(query)
    await vi.waitFor(() => {
      expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toMatchObject({
        queryRevision: 1,
        status: 'caught-up',
        count: 2
      })
    })
    const caughtUp = item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search!

    const releaseBudget = vi.spyOn(GhosttyRuntime.prototype, 'releaseBudget')
    const createBudget = vi.spyOn(GhosttyRuntime.prototype, 'createBudget')

    item.host.closeSearch({ ...item.ref, queryRevision: 1 })

    expect(releaseBudget).toHaveBeenCalledTimes(1)
    expect(item.host.setSearch(query)).toMatchObject({
      queryRevision: 1,
      status: 'unavailable',
      count: 0,
      selected: null,
      matches: []
    })
    expect(createBudget).not.toHaveBeenCalled()
    expect(() => item.host.setSearch({ ...query, needle: 'beta' })).toThrow('Stale terminal search')
    expect(
      item.host.navigateSearch({
        ...item.ref,
        queryRevision: 1,
        resultRevision: caughtUp.resultRevision,
        direction: 'next'
      })
    ).toBeNull()

    item.host.closeSearch({ ...item.ref, queryRevision: 2 })

    expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toBeUndefined()
    expect(() => item.host.setSearch(query)).toThrow('Stale terminal search')
  })

  it('ignores stale lower-revision closeSearch calls without disturbing an active newer query', async () => {
    const item = await createPtyHost()
    disposables.push(item.dispose)

    item.proc.emitOutput(Buffer.from('ALPHA beta\r\nALPHA gamma\r\n'))
    item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null })

    item.host.setSearch({ ...item.ref, queryRevision: 1, scope: { kind: 'terminal' }, needle: 'ALPHA' })
    item.host.setSearch({ ...item.ref, queryRevision: 2, scope: { kind: 'terminal' }, needle: 'gamma' })
    await vi.waitFor(() => {
      expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toMatchObject({
        queryRevision: 2,
        status: 'caught-up',
        count: 1
      })
    })

    const caughtUp = item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search!
    const releaseBudget = vi.spyOn(GhosttyRuntime.prototype, 'releaseBudget')

    item.host.closeSearch({ ...item.ref, queryRevision: 1 })

    expect(releaseBudget).not.toHaveBeenCalled()
    expect(item.host.view({ ...item.ref, rowStart: 0, offset: 0, revision: null }).search).toMatchObject({
      queryRevision: 2,
      status: 'caught-up',
      count: 1
    })
    expect(
      item.host.navigateSearch({
        ...item.ref,
        queryRevision: 2,
        resultRevision: caughtUp.resultRevision,
        direction: 'next'
      })
    ).toMatchObject({
      queryRevision: 2,
      selected: { index: 0 }
    })
  })
})
