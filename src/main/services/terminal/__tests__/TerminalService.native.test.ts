import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { BaseService } from '@main/core/lifecycle'
import * as commandResolver from '@main/utils/commandResolver'
import * as shellEnv from '@main/utils/shellEnv'

import type {
  UtilityProcessDefinition,
  UtilityProcessInstanceOptions,
  UtilityProcessStreamFrame,
  UtilityProcessStreamOptions
} from '../../../core/utilityProcess/types'
import {
  terminalConversationId,
  type TerminalHostContract,
  type TerminalHostInit,
  type TerminalLaunch
} from '../contracts'
import { ManagedProcess } from '../utilityEntries/ManagedProcess'
import { TerminalHost } from '../utilityEntries/TerminalHost'

const { TerminalService } = await import('../TerminalService')
const root = process.cwd()
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const realSetTimeout = setTimeout
const launch = (script: string): TerminalLaunch => ({
  kind: 'pipe',
  shell: 'bash',
  file: '/bin/bash',
  args: ['--noprofile', '--norc', '-c', script],
  cwd: root,
  env: { PATH: '/usr/bin:/bin' },
  stdin: ''
})
let service: InstanceType<typeof TerminalService>
let home: string
let storage: AgentWorkspaceStorageService
let created: TerminalHost[]
let starting: Promise<void> | undefined
let stopping: Promise<void> | undefined
let rejectNextAdmissionBarrier: boolean
let advancingAdmission: (() => Promise<void>) | undefined
let binding: Promise<void> | undefined
let withholdFrames = false
let loseStart = false
let sealSignals: (AbortSignal | undefined)[]
let sealFault: 'unavailable' | 'stale' | 'foreign' | 'partial' | 'unconfirmed' | 'timeout' | undefined
let stopRequests: number
let releasedCount: number
let faults: Map<string, () => void>

beforeAll(() => {
  if (process.platform !== 'win32') execFileSync('node', ['native/terminal-scope/build.cjs'], { cwd: root })
})
beforeEach(async () => {
  BaseService.resetInstances()
  MockApplicationUtils.resetServices()
  home = await mkdtemp(path.join(tmpdir(), 'terminal-home-'))
  storage = new AgentWorkspaceStorageService()
  MockApplicationUtils.setService('AgentWorkspaceStorageService', storage)
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  MockApplicationUtils.setService('WindowManager', { getWindow: () => window })
  created = []
  starting = undefined
  stopping = undefined
  rejectNextAdmissionBarrier = false
  advancingAdmission = undefined
  binding = undefined
  withholdFrames = false
  loseStart = false
  sealFault = undefined
  sealSignals = []
  stopRequests = 0
  releasedCount = 0
  faults = new Map()
  vi.mocked(application.getPath).mockImplementation((key) =>
    key.endsWith('ghostty')
      ? path.join(root, 'resources/terminal/ghostty')
      : key.endsWith('integration')
        ? path.join(root, 'resources/terminal/shellIntegration')
        : path.join(root, 'resources/binaries', `${process.platform}-${process.arch}`, 'terminal-scope')
  )
  MockApplicationUtils.setService('UtilityProcessManager', {
    register() {},
    createInstance(
      _definition: UtilityProcessDefinition<TerminalHostContract, TerminalHostInit>,
      options: UtilityProcessInstanceOptions<TerminalHostInit>
    ) {
      const disposed = Promise.withResolvers<void>()
      const initialized = Promise.resolve(options.createInitData!()).then((init) => {
        const host = new TerminalHost(init, logger)
        created.push(host)
        return host
      })
      return {
        async request(method: string, input: never, requestOptions?: { signal?: AbortSignal }) {
          const host = await initialized
          switch (method) {
            case 'view':
              return host.view(input)
            case 'detachView': {
              const value = input as TerminalHostContract['methods']['detachView']['input']
              return host.detachView(value.host, value.id, value.viewId)
            }
            case 'identity':
              await starting
              return host.init.host
            case 'mutate': {
              const command = (input as TerminalHostContract['methods']['mutate']['input']).command
              if (command.kind === 'bind') await binding
              const receipt = await host.mutate(input)
              if (loseStart && command.kind === 'start') {
                throw new Error('Lost acknowledgement')
              }
              return receipt
            }
            case 'operation': {
              if (loseStart) {
                faults.get(host.init.host.conversationId)!()
                await disposed.promise
                await new Promise((resolve) => setImmediate(resolve))
                throw new Error('Lookup lost')
              }
              const value = input as TerminalHostContract['methods']['operation']['input']
              return host.operation(value.host, value.id)
            }
            case 'release': {
              const value = input as TerminalHostContract['methods']['release']['input']
              const released = host.release(value.host, value.id)
              if (released) releasedCount++
              return released
            }
            case 'advanceAdmission': {
              if (rejectNextAdmissionBarrier) {
                rejectNextAdmissionBarrier = false
                throw new Error('Injected admission transport failure')
              }
              if (advancingAdmission) {
                const hook = advancingAdmission
                advancingAdmission = undefined
                await hook()
              }
              const value = input as TerminalHostContract['methods']['advanceAdmission']['input']
              return host.advanceAdmission(value.host, value.admissionRevision)
            }
            case 'seal': {
              const value = input as TerminalHostContract['methods']['seal']['input']
              sealSignals.push(requestOptions?.signal)
              if (sealFault === 'unavailable') throw new Error('Host unavailable')
              if (sealFault === 'timeout') {
                const signal = requestOptions?.signal
                if (!signal) throw new Error('Missing seal deadline')
                return new Promise((_, reject) =>
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
                )
              }
              const states = await host.seal(value.host, value.admissionRevision)
              if (sealFault === 'stale') return states.map((s) => ({ ...s, host: { ...s.host, generation: 'other' } }))
              if (sealFault === 'foreign')
                return states.map((s) => ({ ...s, host: { ...s.host, conversationId: 'other' } }))
              if (sealFault === 'partial') return states.slice(0, 1)
              if (sealFault === 'unconfirmed') return states.map((s) => ({ ...s, cleanup: 'unconfirmed' }))
              return states
            }
            default:
              throw new Error(`Unexpected method ${method}`)
          }
        },
        async openStream(_method: string, _input: unknown, options: UtilityProcessStreamOptions) {
          const host = await initialized
          const fault = Promise.withResolvers<never>()
          void fault.promise.catch(() => {})
          faults.set(host.init.host.conversationId, () => fault.reject(new Error('Injected Host disconnect')))
          const queue: UtilityProcessStreamFrame[] = []
          let changed = Promise.withResolvers<void>()
          let ended = false
          const completed = host
            .observe(host.init.host, {
              signal: options.signal!,
              logger,
              input: (async function* () {})(),
              write: async (frame) => {
                if (withholdFrames) return
                queue.push(frame)
                changed.resolve()
              }
            })
            .finally(() => {
              ended = true
              changed.resolve()
            })
          const output = (async function* () {
            while (!ended || queue.length) {
              const frame = queue.shift()
              if (frame) yield frame
              else {
                changed = Promise.withResolvers<void>()
                await Promise.race([changed.promise, fault.promise])
              }
            }
          })()
          return {
            output,
            completed,
            closed: completed,
            finishInput: async () => {},
            cancel: async () => {},
            write: async () => {}
          }
        },
        async stop() {
          stopRequests++
          await stopping
          const host = await initialized
          await host.seal(host.init.host, 1)
        },
        async dispose() {
          disposed.resolve()
        }
      }
    }
  })
  service = new TerminalService({ hostIdleGraceMs: 0 })
  await service._doInit()
})
afterEach(async () => {
  await service._doStop()
  await storage._doStop()
  await rm(home, { force: true, recursive: true })
})

describe('TerminalService start dispatch', () => {
  it.each(['barrier', 'disconnect'])('releases only the unused reservation after a %s failure', async (failure) => {
    const lease = await service.attachRuntime({ conversationId: 'pending', contextId: 'agent', bindingId: 'binding' })
    const acquire = storage.acquireUsage.bind(storage)
    const acquireSpy = vi.spyOn(storage, 'acquireUsage')
    const release = vi.spyOn(storage, 'releaseUsage')
    const ids: string[] = []
    const mutations = vi.spyOn(TerminalHost.prototype, 'mutate')
    try {
      for (let i = 0; i < 5; i++) {
        const entered = Promise.withResolvers<void>()
        const proceed = Promise.withResolvers<void>()
        acquireSpy.mockImplementationOnce(async (input) => {
          const id = await acquire(input)
          ids.push(id)
          entered.resolve()
          await proceed.promise
          return id
        })
        const input = { lease, replayKey: String(i), turnId: 'turn', launch: launch('exit 0') }
        const receipt = service.start(input)
        try {
          await entered.promise
          if (failure === 'barrier') {
            rejectNextAdmissionBarrier = true
            await expect(service.changeWorkspace(lease.conversationId, () => {})).rejects.toThrow('transport failure')
            rejectNextAdmissionBarrier = true
          } else {
            faults.get(lease.conversationId)!()
            await expect.poll(() => stopRequests).toBe(i + 1)
          }
        } finally {
          proceed.resolve()
        }
        const rejected = { kind: 'rejected', reason: 'admission_unavailable' }
        expect(await receipt).toEqual(rejected)
        expect(await service.start(input)).toEqual(rejected)
        expect(service.list(lease.conversationId)).toEqual([])
        expect(storage.cleanupStatus().count).toBe(0)
      }
      expect(release.mock.calls.map(([id]) => id)).toEqual(ids)
      expect(mutations.mock.calls.some(([request]) => request.command.kind === 'start')).toBe(false)
    } finally {
      mutations.mockRestore()
      acquireSpy.mockRestore()
      release.mockRestore()
    }
  })

  it('keeps the lease and does not replay when the start mutation may have reached the Host', async () => {
    const lease = await service.attachRuntime({ conversationId: 'sent', contextId: 'agent', bindingId: 'binding' })
    const input = { lease, replayKey: 'sent', turnId: 'turn', launch: launch('exit 0') }
    const mutate = TerminalHost.prototype.mutate
    const release = vi.spyOn(storage, 'releaseUsage')
    let starts = 0
    const mutations = vi
      .spyOn(TerminalHost.prototype, 'mutate')
      .mockImplementation(function (this: TerminalHost, request) {
        if (request.command.kind !== 'start') return mutate.call(this, request)
        starts++
        return Promise.reject(new Error('Start transport failed'))
      })
    try {
      const result = await service.start(input)
      expect(result).toEqual({ kind: 'rejected', reason: 'outcome_unknown' })
      expect(await service.start(input)).toEqual(result)
      expect(starts).toBe(1)
      expect(release).not.toHaveBeenCalled()
      expect(service.hasActiveResources(lease.conversationId)).toBe(true)
    } finally {
      release.mockRestore()
      mutations.mockRestore()
    }
  })
})

describe.skipIf(process.platform === 'win32')('TerminalService native Host', { tags: ['native/macos'] }, () => {
  it('does not consume terminal capacity for workspace-only conversations', async () => {
    for (let i = 0; i <= 1024; i++) {
      expect(await service.changeWorkspace('unused-' + i, () => i)).toBe(i)
    }
  })

  it('fences an old launch after a workspace change without stopping retained work', async () => {
    const lease = await service.attachRuntime({ conversationId: 'workspace', contextId: 'agent', bindingId: 'binding' })
    const running = await service.start({
      lease,
      replayKey: 'retained',
      turnId: 'turn',
      background: true,
      launch: launch('sleep 60')
    })
    if (running.kind !== 'resource') throw new Error('No retained execution')
    const host = running.resource.host
    await service.changeWorkspace('workspace', () => 'new-workspace')
    expect(service.list(terminalConversationId.parse('workspace'))[0]).toMatchObject({
      id: running.resource.id,
      host,
      retention: { kind: 'session' },
      process: { kind: 'running' }
    })
    await expect(
      service.start({ lease, replayKey: 'stale', turnId: 'turn', launch: launch('printf STALE') })
    ).resolves.toEqual({ kind: 'rejected', reason: 'stale_context' })
    const fresh = await service.attachRuntime({
      conversationId: 'workspace',
      contextId: 'fresh',
      bindingId: 'new-binding'
    })
    const next = await service.start({
      lease: fresh,
      replayKey: 'fresh',
      turnId: 'next',
      launch: launch('printf FRESH')
    })
    if (next.kind !== 'resource') throw new Error('No new execution')
    expect(next.resource.host).toEqual(host)
    await service.wait({ host, id: next.resource.id }, {})
    expect(service.readText({ host, id: next.resource.id }).output).toBe('FRESH')
    expect(
      service.list(terminalConversationId.parse('workspace')).find((item) => item.id === running.resource.id)?.process
        .kind
    ).toBe('running')
  })

  it('keeps the original workspace admission usable after a failed binding transaction', async () => {
    const lease = await service.attachRuntime({ conversationId: 'rollback', contextId: 'agent', bindingId: 'binding' })
    const first = await service.start({ lease, replayKey: 'before', turnId: 'turn', launch: launch('printf BEFORE') })
    if (first.kind !== 'resource') throw new Error('No execution')
    await expect(
      service.changeWorkspace('rollback', () => {
        throw new Error('database rollback')
      })
    ).rejects.toThrow('database rollback')
    const next = await service.start({ lease, replayKey: 'after', turnId: 'turn', launch: launch('printf AFTER') })
    if (next.kind !== 'resource') throw new Error('Original admission was lost')
    await service.wait({ host: next.resource.host, id: next.resource.id }, {})
    expect(service.readText({ host: next.resource.host, id: next.resource.id }).output).toBe('AFTER')
  })

  it('resynchronizes admission after a workspace barrier transport failure', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'barrier-failure',
      contextId: 'agent',
      bindingId: 'binding'
    })
    const retained = await service.start({
      lease,
      replayKey: 'retained',
      turnId: 'turn',
      background: true,
      launch: launch('sleep 60')
    })
    if (retained.kind !== 'resource') throw new Error('No retained execution')
    rejectNextAdmissionBarrier = true
    await expect(service.changeWorkspace('barrier-failure', () => 'B')).rejects.toThrow('transport failure')
    const next = await service.start({
      lease,
      replayKey: 'after-failure',
      turnId: 'turn',
      launch: launch('printf ORIGINAL')
    })
    if (next.kind !== 'resource') throw new Error('Original admission was not restored')
    await service.wait({ host: next.resource.host, id: next.resource.id }, {})
    expect(service.readText({ host: next.resource.host, id: next.resource.id }).output).toBe('ORIGINAL')
    expect(service.list(lease.conversationId).find((item) => item.id === retained.resource.id)?.process.kind).toBe(
      'running'
    )
  })

  it('preserves monotonic mutation sequence when another mutation runs during admission resync', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'admission-order',
      contextId: 'agent',
      bindingId: 'binding'
    })
    const retained = await service.start({
      lease,
      replayKey: 'retained',
      turnId: 'turn',
      background: true,
      launch: launch('sleep 60')
    })
    if (retained.kind !== 'resource') throw new Error('No retained execution')
    rejectNextAdmissionBarrier = true
    await expect(service.changeWorkspace('admission-order', () => 'B')).rejects.toThrow('transport failure')
    const barrierEntered = Promise.withResolvers<void>()
    const releaseBarrier = Promise.withResolvers<void>()
    advancingAdmission = async () => {
      barrierEntered.resolve()
      await releaseBarrier.promise
    }
    const nextPromise = service.start({
      lease,
      replayKey: 'after-failure',
      turnId: 'turn',
      launch: launch('printf ORDERED')
    })
    await barrierEntered.promise
    const taken = await service.mutate(
      { host: retained.resource.host, id: retained.resource.id },
      {
        kind: 'control',
        id: retained.resource.id,
        actor: { kind: 'user' },
        controlRevision: retained.resource.controlRevision,
        target: { kind: 'user' }
      }
    )
    expect(taken.kind).toBe('resource')
    releaseBarrier.resolve()
    const next = await nextPromise
    expect(next).toMatchObject({ kind: 'resource' })
    if (next.kind !== 'resource') throw new Error('Expected start to succeed after concurrent mutation')
    await service.wait({ host: next.resource.host, id: next.resource.id }, {})
    expect(service.readText({ host: next.resource.host, id: next.resource.id }).output).toBe('ORDERED')
    expect(service.list(lease.conversationId).find((item) => item.id === retained.resource.id)?.process.kind).toBe(
      'running'
    )
  })

  it('does not recycle an idle Host while attachRuntime awaits admission resync', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'admission-recycle',
      contextId: 'agent',
      bindingId: 'binding'
    })
    const retained = await service.start({
      lease,
      replayKey: 'retained',
      turnId: 'turn',
      background: true,
      launch: launch('sleep 60')
    })
    if (retained.kind !== 'resource') throw new Error('No retained execution')
    rejectNextAdmissionBarrier = true
    await expect(service.changeWorkspace('admission-recycle', () => 'B')).rejects.toThrow('transport failure')
    const barrierEntered = Promise.withResolvers<void>()
    const releaseBarrier = Promise.withResolvers<void>()
    advancingAdmission = async () => {
      barrierEntered.resolve()
      await releaseBarrier.promise
    }
    const attachPromise = service.attachRuntime({
      conversationId: 'admission-recycle',
      contextId: 'second',
      bindingId: 'binding-2'
    })
    await barrierEntered.promise
    const stopped = await service.mutate(
      { host: retained.resource.host, id: retained.resource.id },
      {
        kind: 'stop',
        id: retained.resource.id,
        actor: { kind: 'agent', context: lease.context },
        cancelRevision: retained.resource.cancelRevision,
        controlRevision: retained.resource.controlRevision,
        reason: 'task_stop'
      }
    )
    expect(stopped.kind).toBe('resource')
    await expect.poll(() => releasedCount).toBe(1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(stopRequests).toBe(0)
    releaseBarrier.resolve()
    await expect(attachPromise).resolves.toMatchObject({
      conversationId: 'admission-recycle',
      context: { contextId: 'second', bindingId: 'binding-2' }
    })
    await expect.poll(() => stopRequests).toBe(1)
  })

  it('rejects an unavailable shell and releases workspace preparation', async () => {
    using lookup = vi.spyOn(commandResolver, 'findExecutableInEnv')
    lookup.mockResolvedValue(null)
    const receipt = await service.createUserTerminal('missing', root, 'powershell', 'missing', 0, async () => {})
    expect(receipt).toEqual({ kind: 'rejected', reason: 'shell_unavailable' })
    expect(storage.listUnconfirmedUsage('missing')).toEqual([])
    expect(service.hasActiveResources('missing')).toBe(false)
  })

  it('waits for admitted filesystem preparation before confirming conversation cleanup', async () => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const pending = service.createUserTerminal('preparing', root, 'bash', 'preparing', 0, async () => {
      entered.resolve()
      await finish.promise
    })
    await entered.promise
    let closed = false
    const closing = service.closeConversation(terminalConversationId.parse('preparing')).then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)
    finish.resolve()
    await expect(pending).resolves.toEqual({ kind: 'rejected', reason: 'closing' })
    await closing
    expect(service.hasActiveResources('preparing')).toBe(false)
    expect(created).toEqual([])
  })

  it('returns the launch receipt without leaving preparation cleanup pending', async () => {
    const receipt = await service.createUserTerminal('receipt', root, 'bash', 'launch', 0, async () => {})
    expect(receipt).toMatchObject({ kind: 'resource', resource: { control: { kind: 'user' } } })
    expect(storage.listUnconfirmedUsage('receipt')).toEqual([])
    expect(service.list(terminalConversationId.parse('receipt'))).toHaveLength(1)
  })

  it('preserves the configured user shell and toolchain environment', async () => {
    const userEnv = {
      PATH: '/usr/bin:/bin',
      HOME: path.join(root, '.context/terminal-test-home'),
      skip_global_compinit: '1',
      SHELL: '/bin/zsh',
      MISE_DATA_DIR: '/user/toolchain'
    }
    const environment = vi.spyOn(shellEnv, 'getRawShellEnv').mockResolvedValue(userEnv)
    const managedEnvironment = vi
      .spyOn(shellEnv, 'getShellEnv')
      .mockResolvedValue({ ...userEnv, MISE_DATA_DIR: '/managed/toolchain' })
    try {
      const receipt = await service.createUserTerminal(
        'user-default',
        root,
        'default',
        'user-default-shell',
        0,
        async () => {}
      )
      if (receipt.kind !== 'resource') throw new Error('No user terminal')
      expect(receipt.resource.shell).toBe('zsh')
      const ref = { host: receipt.resource.host, id: receipt.resource.id }
      await expect.poll(() => service.list(ref.host.conversationId)[0]?.shellFacts?.kind).toBe('prompt')
      await service.mutate(ref, {
        kind: 'input',
        id: ref.id,
        actor: { kind: 'user' },
        controlRevision: receipt.resource.controlRevision,
        data: 'printf "USER_ZSH:%s USER_TOOLCHAIN:%s\\n" "$ZSH_VERSION" "$MISE_DATA_DIR"\n'
      })
      await expect
        .poll(() => Buffer.from(service.read(ref).data).toString())
        .toMatch(/USER_ZSH:[0-9]+\.[0-9.]+ USER_TOOLCHAIN:\/user\/toolchain\r\n/)
    } finally {
      environment.mockRestore()
      managedEnvironment.mockRestore()
    }
  })

  it('reconnects user input without handing an ordinary terminal to a nonexistent Agent or stealing another view', async () => {
    const receipt = await service.createUserTerminal('user-view', root, 'bash', 'user-view', 0, async () => {})
    if (receipt.kind !== 'resource') throw new Error('No user terminal')
    const ref = { host: receipt.resource.host, id: receipt.resource.id }
    const first = service.openView(ref, 'window')
    expect(await service.viewFrame(first, 'window', 0, 0, null)).toMatchObject({
      controlling: true,
      agentConnected: false
    })
    expect(
      await service.userAction(first, 'window', 1, receipt.resource.controlRevision, {
        kind: 'return-control'
      })
    ).toEqual({ kind: 'rejected', reason: 'stale_context' })
    const observer = service.openView(ref, 'window')
    expect((await service.viewFrame(observer, 'window', 0, 0, null)).controlling).toBe(false)
    await service.closeView(first, 'window')
    expect((await service.viewFrame(observer, 'window', 0, 0, null)).controlling).toBe(true)
    await service.closeView(observer, 'window')
    const reopened = service.openView(ref, 'window')
    const frame = await service.viewFrame(reopened, 'window', 0, 0, null)
    expect(frame).toMatchObject({ controlling: true, agentConnected: false })
    expect(frame.resource.controlRevision).toBe(receipt.resource.controlRevision)
    const sent = await service.userAction(reopened, 'window', 1, frame.resource.controlRevision, {
      kind: 'key',
      geometryEpoch: frame.geometryEpoch,
      event: {
        key: 0,
        mods: 0,
        consumedMods: 0,
        composing: false,
        unshiftedCodepoint: 0,
        text: "printf 'RECONNECTED_%s\\n' INPUT\r",
        repeat: false
      }
    })
    expect(sent.kind).toBe('resource')
    await expect.poll(() => service.readText(ref).output).toContain('RECONNECTED_INPUT\r\n')
    await service.closeView(reopened, 'window')
  })

  it.each([false, true])('restores user input after Agent release (previous takeover: %s)', async (takeover) => {
    const lease = await service.attachRuntime({ conversationId: 'agent-view', contextId: 'native', bindingId: 'one' })
    const receipt = await service.start({
      lease,
      replayKey: 'agent-shell',
      turnId: 'turn',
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
    if (receipt.kind !== 'resource') throw new Error('No Agent terminal')
    const ref = { host: receipt.resource.host, id: receipt.resource.id }
    const view = service.openView(ref, 'window')
    expect(await service.viewFrame(view, 'window', 0, 0, null)).toMatchObject({
      controlling: false,
      agentConnected: true
    })
    if (takeover) {
      const taken = await service.userAction(view, 'window', 1, receipt.resource.controlRevision, {
        kind: 'take-control'
      })
      if (taken.kind !== 'resource') throw new Error('Takeover failed')
    }
    await service.releaseRuntime(lease)
    const frame = await service.viewFrame(view, 'window', 0, 0, null)
    expect(frame).toMatchObject({
      controlling: true,
      agentConnected: false,
      resource: { control: { kind: 'user' }, process: { kind: 'running' } }
    })
    expect(
      await service.userAction(view, 'window', 2, frame.resource.controlRevision, {
        kind: 'return-control'
      })
    ).toEqual({ kind: 'rejected', reason: 'stale_context' })
    await service.closeView(view, 'window')
  })
  it('returns a reclaimed PTY only to its last explicitly associated binding', async () => {
    const input = { conversationId: 'reclaim', contextId: 'agent' }
    const lease = await service.attachRuntime({ ...input, bindingId: 'one' })
    const receipt = await service.start({
      lease,
      replayKey: 'shell',
      turnId: 'one',
      launch: {
        kind: 'pty',
        shell: 'bash',
        file: '/bin/bash',
        args: [],
        cwd: root,
        env: { PATH: '/usr/bin:/bin', HOME: home },
        cols: 80,
        rows: 24
      }
    })
    if (receipt.kind !== 'resource') throw new Error('No PTY')
    const ref = { id: receipt.resource.id, host: receipt.resource.host }
    const replacement = await service.attachRuntime({ ...input, bindingId: 'two' })
    const current = () => service.list(lease.conversationId)[0]
    await expect.poll(() => current().shellFacts?.kind).toBe('prompt')
    const facts = current().shellFacts
    if (facts?.kind !== 'prompt') throw new Error('No prompt')
    const editor = current().editor
    if (editor?.kind !== 'empty') throw new Error('Expected an empty prompt')
    const claimed = await service.mutate(ref, {
      id: ref.id,
      actor: { kind: 'agent', context: replacement.context },
      kind: 'shell-command',
      commandId: 'reclaimed',
      data: 'true',
      promptRevision: facts.revision,
      draftRevision: editor.revision,
      controlRevision: current().controlRevision
    })
    expect(claimed).toMatchObject({
      kind: 'resource',
      resource: { control: { kind: 'agent', context: replacement.context } }
    })
    const view = service.openView(ref, 'window')
    const take = await service.userAction(view, 'window', 1, current().controlRevision, { kind: 'take-control' })
    expect(take.kind).toBe('resource')
    expect(await service.viewFrame(view, 'window', 0, 0, null)).toMatchObject({
      agentConnected: true,
      controlling: true
    })
    expect(
      await service.userAction(view, 'window', 2, current().controlRevision, { kind: 'return-control' })
    ).toMatchObject({ kind: 'resource', resource: { control: { kind: 'unassigned' } } })
    await service.attachRuntime({ ...input, bindingId: 'three' })
    expect(await service.viewFrame(view, 'window', 0, 0, null)).toMatchObject({ agentConnected: false })
    expect(
      await service.userAction(view, 'window', 3, current().controlRevision, { kind: 'return-control' })
    ).toMatchObject({ kind: 'rejected', reason: 'stale_context' })
    await service.closeView(view, 'window')
  })

  describe('screen change announcements', () => {
    const agent = { conversationId: 'announced', contextId: 'agent' }
    let send: ReturnType<typeof vi.fn>
    const announced = () => send.mock.calls.map(([owner, event, { viewId }]) => [owner, event, viewId])
    const read = (viewId: string, owner: string) => service.viewFrame(viewId, owner, 0, 0, null)
    const openEcho = async (replayKey: string, bindingId = 'one') => {
      const lease = await service.attachRuntime({ ...agent, bindingId })
      const receipt = await service.start({
        lease,
        replayKey,
        turnId: 'turn',
        launch: { kind: 'pty', shell: 'other', file: '/bin/cat', args: [], cwd: root, env: {}, cols: 80, rows: 24 }
      })
      if (receipt.kind !== 'resource') throw new Error('No terminal')
      const ref = { host: receipt.resource.host, id: receipt.resource.id }
      const taken = await service.mutate(ref, {
        kind: 'control',
        id: ref.id,
        actor: { kind: 'user' },
        controlRevision: receipt.resource.controlRevision,
        target: { kind: 'user' }
      })
      if (taken.kind !== 'resource') throw new Error('No control')
      const print = async (text: string) => {
        const { controlRevision } = taken.resource
        await service.mutate(ref, { kind: 'input', id: ref.id, actor: { kind: 'user' }, controlRevision, data: text })
        // The terminal echoes the line before cat repeats it.
        await expect.poll(() => service.readText(ref).output.split(text.trim()).length).toBe(3)
      }
      return { lease, ref, print }
    }
    beforeEach(() => {
      send = vi.fn()
      MockApplicationUtils.setService('IpcApiService', { send })
    })

    it('tells only the window of the changed terminal, once for each read', async () => {
      const first = await openEcho('first')
      const second = await openEcho('second')
      const view = service.openView(first.ref, 'window-one')
      const mirror = service.openView(first.ref, 'window-two')
      const other = service.openView(second.ref, 'window-one')
      await first.print('unread\n')
      expect(announced()).toEqual([])

      await read(view, 'window-one')
      await read(other, 'window-one')
      await first.print('seen\n')
      expect(announced()).toEqual([['window-one', 'terminal.view.changed', view]])

      send.mockClear()
      await read(view, 'window-one')
      await read(mirror, 'window-two')
      expect(announced()).toEqual([])
      await first.print('again\n')
      expect(announced()).toEqual([
        ['window-one', 'terminal.view.changed', view],
        ['window-two', 'terminal.view.changed', mirror]
      ])
    })

    it('tells the window about output that arrives after the Host took the snapshot of an unfinished read', async () => {
      const { ref, print } = await openEcho('unfinished')
      const view = service.openView(ref, 'window')
      const [host] = created
      const snapshot = host.view.bind(host)
      vi.spyOn(host, 'view').mockImplementationOnce((input) => {
        const frame = snapshot(input)
        return print('late\n').then(() => frame) as never
      })
      const frame = await read(view, 'window')
      expect(JSON.stringify(frame.snapshot.rowData)).not.toContain('late')
      expect(announced()).toEqual([['window', 'terminal.view.changed', view]])
      expect((await read(view, 'window')).snapshot.rowData[0].text).toContain('late')
    })

    it('tells the remaining view when the controlling view closes', async () => {
      const { ref } = await openEcho('handover')
      const controlling = service.openView(ref, 'window-one')
      const observing = service.openView(ref, 'window-two')
      expect((await read(controlling, 'window-one')).controlling).toBe(true)
      expect((await read(observing, 'window-two')).controlling).toBe(false)
      await service.closeView(controlling, 'window-one')
      expect(announced()).toEqual([['window-two', 'terminal.view.changed', observing]])
      expect((await read(observing, 'window-two')).controlling).toBe(true)
    })

    it('claims a released terminal on a later read when an unfinished reply blocked the first attempt', async () => {
      const replying = Promise.withResolvers<void>()
      const write = vi.spyOn(ManagedProcess.prototype, 'write').mockImplementation(() => replying.promise)
      onTestFinished(() => write.mockRestore())
      const lease = await service.attachRuntime({ ...agent, bindingId: 'one' })
      const receipt = await service.start({
        lease,
        replayKey: 'reply',
        turnId: 'turn',
        launch: {
          kind: 'pty',
          shell: 'other',
          file: '/bin/sh',
          args: ['-c', "printf '\\033[6n'; exec /bin/cat"],
          cwd: root,
          env: {},
          cols: 80,
          rows: 24
        }
      })
      if (receipt.kind !== 'resource') throw new Error('No terminal')
      await expect.poll(() => write.mock.calls.length).toBe(1)
      await service.releaseRuntime(lease)
      const view = service.openView({ host: receipt.resource.host, id: receipt.resource.id }, 'window')
      expect(await read(view, 'window')).toMatchObject({
        controlling: false,
        agentConnected: false,
        resource: { process: { kind: 'running' }, control: { kind: 'unassigned' } }
      })
      replying.resolve()
      await expect.poll(async () => (await read(view, 'window')).controlling).toBe(true)
    })

    it.each(['released', 'replaced'])(
      'tells the view that the Agent was %s while the user has control',
      async (how) => {
        const { lease, ref } = await openEcho('agent')
        const view = service.openView(ref, 'window')
        expect((await read(view, 'window')).agentConnected).toBe(true)
        await service.attachRuntime({ ...agent, bindingId: 'one' })
        expect(announced()).toEqual([])
        if (how === 'released') await service.releaseRuntime(lease)
        else await service.attachRuntime({ ...agent, bindingId: 'two' })
        expect(announced()).toEqual([['window', 'terminal.view.changed', view]])
        expect((await read(view, 'window')).agentConnected).toBe(false)
      }
    )
  })

  it('evicts old completed captures while keeping replay receipts and resource state', async () => {
    await service._doStop()
    BaseService.resetInstances()
    service = new TerminalService({
      maxRetainedCompletedOutputs: 2,
      maxRetainedCompletedOutputsPerConversation: 2,
      hostIdleGraceMs: 0
    })
    await service._doInit()
    const lease = await service.attachRuntime({ conversationId: 'bounded', contextId: 'agent', bindingId: 'binding' })
    const receipts: Array<{ receipt: Awaited<ReturnType<typeof service.start>>; ref: { host: any; id: any } }> = []
    for (let i = 0; i < 3; i++) {
      const receipt = await service.start({
        lease,
        replayKey: `key-${i}`,
        turnId: 'turn',
        background: true,
        launch: launch(`printf OUT${i}`)
      })
      if (receipt.kind !== 'resource') throw new Error('execution rejected')
      const ref = { host: receipt.resource.host, id: receipt.resource.id }
      await service.wait(ref, {})
      receipts.push({ receipt, ref })
    }
    expect(service.readText(receipts[0].ref)).toMatchObject({ output: '', truncated: true })
    expect(service.readText(receipts[1].ref).output).toBe('OUT1')
    expect(service.readText(receipts[2].ref).output).toBe('OUT2')
    expect(service.list(lease.conversationId).find((item) => item.id === receipts[0].ref.id)?.cleanup).toBe('confirmed')
    expect(
      await service.start({
        lease,
        replayKey: 'key-0',
        turnId: 'turn',
        background: true,
        launch: launch('printf OUT0')
      })
    ).toEqual(receipts[0].receipt)
  }, 30000)

  it('evicts completed captures by the global budget across conversations', async () => {
    await service._doStop()
    BaseService.resetInstances()
    service = new TerminalService({
      maxRetainedCompletedOutputs: 2,
      maxRetainedCompletedOutputsPerConversation: 10,
      hostIdleGraceMs: 0
    })
    await service._doInit()
    const run = async (conversationId: string, replayKey: string, output: string) => {
      const lease = await service.attachRuntime({ conversationId, contextId: 'agent', bindingId: 'binding' })
      const receipt = await service.start({
        lease,
        replayKey,
        turnId: 'turn',
        background: true,
        launch: launch(`printf ${output}`)
      })
      if (receipt.kind !== 'resource') throw new Error('execution rejected')
      const ref = { host: receipt.resource.host, id: receipt.resource.id }
      await service.wait(ref, {})
      return ref
    }
    const a1 = await run('a', 'one', 'A1')
    const b1 = await run('b', 'one', 'B1')
    const a2 = await run('a', 'two', 'A2')
    expect(service.readText(a1)).toMatchObject({ output: '', truncated: true })
    expect(service.readText(b1).output).toBe('B1')
    expect(service.readText(a2).output).toBe('A2')
  }, 30000)

  it('keeps captures protected by an open view while evicting other completed outputs', async () => {
    await service._doStop()
    BaseService.resetInstances()
    service = new TerminalService({
      maxRetainedCompletedOutputs: 2,
      maxRetainedCompletedOutputsPerConversation: 2,
      hostIdleGraceMs: 0
    })
    await service._doInit()
    const lease = await service.attachRuntime({ conversationId: 'viewed', contextId: 'agent', bindingId: 'binding' })
    const run = async (replayKey: string, output: string) => {
      const receipt = await service.start({
        lease,
        replayKey,
        turnId: 'turn',
        background: true,
        launch: launch(`printf ${output}`)
      })
      if (receipt.kind !== 'resource') throw new Error('execution rejected')
      const ref = { host: receipt.resource.host, id: receipt.resource.id }
      await service.wait(ref, {})
      return ref
    }
    const first = await run('one', 'ONE')
    const viewId = service.openView(first, 'window')
    const second = await run('two', 'TWO')
    const third = await run('three', 'THREE')
    expect(service.readText(first).output).toBe('ONE')
    expect(service.readText(second)).toMatchObject({ output: '', truncated: true })
    expect(service.readText(third).output).toBe('THREE')
    await service.closeView(viewId, 'window')
  }, 30000)

  it('finds retained output by task and by tab after 33 executions', async () => {
    const lease = await service.attachRuntime({ conversationId: 'history', contextId: 'agent', bindingId: 'binding' })
    for (let i = 0; i < 33; i++) {
      const receipt = await service.start({
        lease,
        replayKey: String(i),
        turnId: 'turn',
        background: true,
        toolCallId: 'same',
        toolTaskId: String(i),
        launch: launch('echo ok')
      })
      if (receipt.kind !== 'resource') throw new Error('execution rejected')
      await service.wait({ host: receipt.resource.host, id: receipt.resource.id }, {})
    }
    const first = service.list(lease.conversationId)[0]
    const page = service.listForView(lease.conversationId)
    expect(page.truncated).toBe(true)
    expect(page.resources.some((item) => item.id === first.id)).toBe(false)
    expect(service.listForView(lease.conversationId, first.id).resources[0].id).toBe(first.id)
    expect(
      service.listForView(lease.conversationId, undefined, { toolCallId: 'same', toolTaskId: '0' }).resources
    ).toMatchObject([{ id: first.id }])
  }, 30000)

  it('reclaims empty records without reviving a lease after a restart', async () => {
    const input = { conversationId: 'reuse', contextId: 'runtime', bindingId: 'connection' }
    const lease = await service.attachRuntime(input)
    await service.closeConversation(lease.conversationId)
    for (let i = 0; i < 1024; i++) {
      const next = await service.attachRuntime({ ...input, conversationId: 'empty-' + i })
      await service.closeConversation(next.conversationId)
    }
    await service._doStop()
    await service._doInit()
    await service.attachRuntime(input)
    expect(await service.start({ lease, replayKey: 'old', turnId: 'turn', launch: launch('exit 0') })).toEqual({
      kind: 'rejected',
      reason: 'stale_context'
    })
  })

  it.each(['identity', 'bind'])('bounds a stalled %s during startup and sealing', async (phase) => {
    vi.useFakeTimers()
    const gate = Promise.withResolvers<void>()
    try {
      if (phase === 'identity') starting = gate.promise
      else binding = gate.promise
      const lease = await service.attachRuntime({
        conversationId: 'stall',
        contextId: 'runtime',
        bindingId: 'connection'
      })
      const receipt = service.start({ lease, replayKey: 'one', turnId: 'turn', launch: launch('exit 0') })
      await vi.advanceTimersByTimeAsync(1)
      const closing = service.closeConversation(lease.conversationId)
      await vi.advanceTimersByTimeAsync(10000)
      expect(stopRequests).toBe(1)
      expect((await receipt).kind).toBe('rejected')
      expect(await closing).toEqual([])
    } finally {
      gate.resolve()
      vi.useRealTimers()
    }
  })

  it('retains an uncertain launch when the observer retires before lookup fails', async () => {
    loseStart = true
    sealFault = 'unavailable'
    const lease = await service.attachRuntime({ conversationId: 'lost', contextId: 'runtime', bindingId: 'connection' })
    const receipt = await service.start({ lease, replayKey: 'one', turnId: 'turn', launch: launch('sleep 30') })
    expect(receipt).toEqual({ kind: 'rejected', reason: 'outcome_unknown' })
    const [lost] = service.list(lease.conversationId)
    expect(storage.listUnconfirmedUsage(lease.conversationId)).toMatchObject([
      { owner: { kind: 'terminal', resourceId: lost.id, generation: lost.host.generation } }
    ])
    expect(service.list(lease.conversationId)).toMatchObject([{ cleanup: 'unconfirmed' }])
  })

  it('reclaims a late exit at capacity for an unrelated conversation', async () => {
    const attach = (conversationId: string) =>
      service.attachRuntime({ conversationId, contextId: 'runtime', bindingId: 'connection' })
    const gate = Promise.withResolvers<void>()
    stopping = gate.promise
    await service.start({ lease: await attach('late'), replayKey: 'one', turnId: 'turn', launch: launch('exit 0') })
    await expect.poll(() => stopRequests).toBe(1)
    gate.reject(new Error('timeout'))
    await new Promise((resolve) => setImmediate(resolve))
    stopping = undefined
    for (let i = 0; i < 8; i++) {
      const result = await service.start({
        lease: await attach('new-' + i),
        replayKey: 'one',
        turnId: 'turn',
        launch: launch('sleep 30')
      })
      expect(result.kind).toBe('resource')
    }
  })

  it('coalesces concurrent first launches and retains replay receipts after Host retirement', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'conversation',
      contextId: 'runtime',
      bindingId: 'connection'
    })
    const first = { lease, replayKey: 'one', turnId: 'turn', launch: launch('printf FIRST; sleep 60') }
    const [a, b] = await Promise.all([
      service.start(first),
      service.start({ ...first, replayKey: 'two', launch: launch('printf SECOND; sleep 60') })
    ])
    expect(a.kind).toBe('resource')
    expect(b.kind).toBe('resource')
    if (a.kind !== 'resource' || b.kind !== 'resource') throw new Error('Launch rejected')
    expect(a.resource.host).toEqual(b.resource.host)
    await expect
      .poll(() => Buffer.from(service.read({ host: a.resource.host, id: a.resource.id }).data).toString())
      .toBe('FIRST')
    await expect
      .poll(() => Buffer.from(service.read({ host: b.resource.host, id: b.resource.id }).data).toString())
      .toBe('SECOND')
    await service.stopTurn(lease, 'turn')
    await expect.poll(() => stopRequests).toBe(1)
    expect(await service.start(first)).toEqual(a)
    expect(created.length).toBe(1)
  })

  it('reports unavailable semantic reads after Host retirement without recreating execution or bypassing view ownership', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'retired-read',
      contextId: 'runtime',
      bindingId: 'one'
    })
    const receipt = await service.start({ lease, replayKey: 'one', turnId: 'turn', launch: launch('printf RETIRED') })
    if (receipt.kind !== 'resource') throw new Error('No terminal receipt')
    await expect.poll(() => service.list(lease.conversationId)[0]?.cleanup).toBe('confirmed')
    await expect.poll(() => stopRequests).toBe(1)
    const view = service.openView({ host: receipt.resource.host, id: receipt.resource.id }, 'window')
    expect(
      await service.listBlocks(view, 'window', { cursor: null, expectedIndexRevision: null, limit: 32 })
    ).toMatchObject({
      kind: 'blocks',
      blocks: [],
      cursor: null
    })
    expect(
      await service.readBlock(view, 'window', { blockId: 'old', part: 'output', consistency: { kind: 'latest' } })
    ).toEqual({ kind: 'unavailable' })
    expect(
      await service.setSearch(view, 'window', { queryRevision: 1, scope: { kind: 'terminal' }, needle: 'RETIRED' })
    ).toMatchObject({ status: 'unavailable', count: 0, matches: [] })
    expect(
      await service.navigateSearch(view, 'window', { queryRevision: 1, resultRevision: 0, direction: 'next' })
    ).toBeNull()
    await service.closeSearch(view, 'window', 1)
    await expect(
      service.readBlock(view, 'other-window', { blockId: 'old', part: 'output', consistency: { kind: 'latest' } })
    ).rejects.toThrow()
    expect(created.length).toBe(1)
    await service.closeView(view, 'window')
  })

  it('waits for confirmed old Host exit before admitting its replacement', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'conversation',
      contextId: 'runtime',
      bindingId: 'connection'
    })
    const gate = Promise.withResolvers<void>()
    stopping = gate.promise
    const first = await service.start({ lease, replayKey: 'one', turnId: 'turn', launch: launch('exit 0') })
    await expect.poll(() => stopRequests).toBe(1)
    const replacement = service.start({ lease, replayKey: 'two', turnId: 'turn', launch: launch('sleep 60') })
    const concurrent = service.start({ lease, replayKey: 'three', turnId: 'turn', launch: launch('sleep 60') })
    await new Promise((resolve) => setImmediate(resolve))
    expect(created.length).toBe(1)
    gate.resolve()
    const next = await replacement
    const sibling = await concurrent
    expect(next.kind).toBe('resource')
    if (first.kind !== 'resource' || next.kind !== 'resource') throw new Error('Launch rejected')
    expect(next.resource.host.generation).not.toBe(first.resource.host.generation)
    expect(sibling.kind === 'resource' && sibling.resource.host).toEqual(next.resource.host)
    expect(created.length).toBe(2)
  })

  it('cancels a turn reservation before the first Host acknowledges readiness', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'pending',
      contextId: 'runtime',
      bindingId: 'connection'
    })
    const gate = Promise.withResolvers<void>()
    starting = gate.promise
    const request = { lease, replayKey: 'one', turnId: 'turn', launch: launch('printf MUST_NOT_START') }
    const execution = service.start(request)
    await service.stopTurn(lease, 'turn')
    gate.resolve()
    expect(await execution).toMatchObject({ kind: 'rejected' })
    expect(await service.start(request)).toEqual(await execution)
    expect(service.list(lease.conversationId)).toEqual([])
  })

  it('rechecks exit after a timed out stop and shares one replacement', async () => {
    const lease = await service.attachRuntime({ conversationId: 'late', contextId: 'runtime', bindingId: 'connection' })
    const gate = Promise.withResolvers<void>()
    stopping = gate.promise
    await service.start({ lease, replayKey: 'one', turnId: 'turn', launch: launch('exit 0') })
    await expect.poll(() => stopRequests).toBe(1)
    gate.reject(new Error('stop timed out'))
    await new Promise((resolve) => setImmediate(resolve))
    stopping = undefined
    const receipts = await Promise.all(
      ['two', 'three'].map((replayKey) =>
        service.start({ lease, replayKey, turnId: 'next', launch: launch('sleep 5') })
      )
    )
    expect(receipts.map((r) => r.kind)).toEqual(['resource', 'resource'])
    expect(created).toHaveLength(2)
  })

  it('does not cap live Hosts across conversations', async () => {
    const kinds: string[] = []
    for (let i = 0; i < 9; i++) {
      const lease = await service.attachRuntime({
        conversationId: 'capacity-' + i,
        contextId: 'runtime',
        bindingId: 'connection'
      })
      const receipt = await service.start({
        lease,
        replayKey: 'one',
        turnId: 'turn',
        launch: launch('sleep 30')
      })
      kinds.push(receipt.kind)
    }
    expect(kinds.every((kind) => kind === 'resource')).toBe(true)
    expect(created).toHaveLength(9)
    expect(stopRequests).toBe(0)
  })

  const configureIdleService = async (hostIdleGraceMs: number) => {
    await service._doStop()
    BaseService.resetInstances()
    service = new TerminalService({ hostIdleGraceMs })
    await service._doInit()
  }

  const waitUntil = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (predicate()) return
      await new Promise<void>((resolve) => realSetTimeout(resolve, 5))
    }
    throw new Error('Terminal condition was not met')
  }

  const runPipe = async (
    lease: Awaited<ReturnType<typeof service.attachRuntime>>,
    replayKey: string,
    script: string
  ) => {
    const receipt = await service.start({ lease, replayKey, turnId: replayKey, launch: launch(script) })
    if (receipt.kind !== 'resource') throw new Error(`Pipe launch rejected: ${JSON.stringify(receipt)}`)
    const ref = { host: receipt.resource.host, id: receipt.resource.id }
    await service.wait(ref, {})
    return receipt.resource
  }

  it('reuses an idle ready Host for another command in the same conversation during the grace period', async () => {
    await configureIdleService(60_000)
    const lease = await service.attachRuntime({
      conversationId: 'reuse-host',
      contextId: 'agent',
      bindingId: 'binding'
    })
    const first = await runPipe(lease, 'first', 'printf FIRST')
    expect(created).toHaveLength(1)
    expect(stopRequests).toBe(0)

    const second = await runPipe(lease, 'second', 'printf SECOND')
    expect(second.host).toEqual(first.host)
    expect(created).toHaveLength(1)
    expect(stopRequests).toBe(0)
    expect(service.readText({ host: second.host, id: second.id }).output).toBe('SECOND')
  })

  it('retires an idle ready Host after the idle grace period expires', async () => {
    vi.useFakeTimers()
    try {
      await configureIdleService(1_000)
      const lease = await service.attachRuntime({
        conversationId: 'retire-grace',
        contextId: 'agent',
        bindingId: 'binding'
      })
      const receipts = await Promise.all([
        service.start({ lease, replayKey: 'first', turnId: 'first', launch: launch('printf FIRST') }),
        service.start({ lease, replayKey: 'second', turnId: 'second', launch: launch('printf SECOND') })
      ])
      for (const receipt of receipts) {
        if (receipt.kind !== 'resource') throw new Error(`Pipe launch rejected: ${JSON.stringify(receipt)}`)
        await service.wait({ host: receipt.resource.host, id: receipt.resource.id }, {})
      }
      await waitUntil(() => releasedCount === 2)
      expect(created).toHaveLength(1)
      expect(stopRequests).toBe(0)

      await vi.advanceTimersByTimeAsync(999)
      expect(stopRequests).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(stopRequests).toBe(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(stopRequests).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('resets the idle grace period when new work arrives before retirement', async () => {
    vi.useFakeTimers()
    try {
      await configureIdleService(1_000)
      const lease = await service.attachRuntime({
        conversationId: 'cancel-grace',
        contextId: 'agent',
        bindingId: 'binding'
      })
      const first = await runPipe(lease, 'first', 'printf FIRST')
      await waitUntil(() => releasedCount === 1)
      expect(stopRequests).toBe(0)

      await vi.advanceTimersByTimeAsync(600)
      const second = await runPipe(lease, 'second', 'printf SECOND')
      await waitUntil(() => releasedCount === 2)
      expect(second.host).toEqual(first.host)
      expect(created).toHaveLength(1)

      // The original deadline has passed, but the second command restarted the grace period.
      await vi.advanceTimersByTimeAsync(500)
      expect(stopRequests).toBe(0)
      await vi.advanceTimersByTimeAsync(500)
      expect(stopRequests).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the idle grace active while workspace admission is in flight', async () => {
    vi.useFakeTimers()
    try {
      await configureIdleService(1_000)
      const conversationId = 'workspace-grace'
      const lease = await service.attachRuntime({ conversationId, contextId: 'agent', bindingId: 'binding' })
      await runPipe(lease, 'first', 'printf FIRST')
      await waitUntil(() => releasedCount === 1)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      advancingAdmission = async () => {
        entered.resolve()
        await release.promise
      }
      const changing = service.changeWorkspace(conversationId, () => 'next')
      await entered.promise
      await vi.advanceTimersByTimeAsync(1_000)
      expect(stopRequests).toBe(0)
      release.resolve()
      await changing
      expect(stopRequests).toBe(0)
      await vi.advanceTimersByTimeAsync(999)
      expect(stopRequests).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(stopRequests).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('replaces a Host whose idle grace expired while a new command is admitted', async () => {
    vi.useFakeTimers()
    try {
      await configureIdleService(1_000)
      const lease = await service.attachRuntime({
        conversationId: 'race-grace',
        contextId: 'agent',
        bindingId: 'binding'
      })
      const first = await runPipe(lease, 'first', 'printf FIRST')
      await waitUntil(() => releasedCount === 1)
      const gate = Promise.withResolvers<void>()
      stopping = gate.promise
      await vi.advanceTimersByTimeAsync(1_000)
      expect(stopRequests).toBe(1)

      const replacement = service.start({
        lease,
        replayKey: 'second',
        turnId: 'second',
        launch: launch('printf SECOND')
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(created).toHaveLength(1)
      gate.resolve()
      const receipt = await replacement
      if (receipt.kind !== 'resource') throw new Error(`Replacement rejected: ${JSON.stringify(receipt)}`)
      expect(receipt.resource.host.generation).not.toBe(first.host.generation)
      expect(created).toHaveLength(2)
      await service.wait({ host: receipt.resource.host, id: receipt.resource.id }, {})
    } finally {
      stopping = undefined
      vi.useRealTimers()
    }
  })

  it('returns unavailable semantic reads for a released PTY while its Host stays ready during grace', async () => {
    await configureIdleService(60_000)
    const conversationId = 'grace-released-read'
    const lease = await service.attachRuntime({ conversationId, contextId: 'agent', bindingId: 'binding' })
    const receipt = await service.start({
      lease,
      replayKey: 'pty',
      turnId: 'turn',
      launch: {
        kind: 'pty',
        shell: 'other',
        file: '/bin/bash',
        args: ['--noprofile', '--norc', '-c', 'printf GRACE_SCREEN'],
        cwd: root,
        env: { PATH: '/usr/bin:/bin' },
        cols: 80,
        rows: 24
      }
    })
    if (receipt.kind !== 'resource') throw new Error(`PTY launch rejected: ${JSON.stringify(receipt)}`)
    const ref = { host: receipt.resource.host, id: receipt.resource.id }
    await expect.poll(() => service.list(lease.conversationId)[0]?.cleanup).toBe('confirmed')
    await expect.poll(() => service.list(lease.conversationId)[0]?.screenAvailable).toBe(true)
    await expect.poll(() => releasedCount).toBe(1)
    expect(created).toHaveLength(1)
    expect(stopRequests).toBe(0)

    const view = service.openView(ref, 'window')
    const frame = await service.viewFrame(view, 'window', 0, 0, null)
    expect(frame.snapshot.rowData.some((row) => row.text.includes('GRACE_SCREEN'))).toBe(true)
    expect(
      await service.listBlocks(view, 'window', { cursor: null, expectedIndexRevision: null, limit: 32 })
    ).toMatchObject({ kind: 'blocks', blocks: [], cursor: null })
    expect(
      await service.readBlock(view, 'window', { blockId: 'old', part: 'output', consistency: { kind: 'latest' } })
    ).toEqual({ kind: 'unavailable' })
    expect(
      await service.setSearch(view, 'window', { queryRevision: 1, scope: { kind: 'terminal' }, needle: 'GRACE' })
    ).toMatchObject({ status: 'unavailable', count: 0, matches: [] })
    expect(
      await service.navigateSearch(view, 'window', { queryRevision: 1, resultRevision: 0, direction: 'next' })
    ).toBeNull()
    await service.closeSearch(view, 'window', 1)
    expect(await service.viewLink(view, 'window', { revision: 0, geometryEpoch: 0, x: 0, y: 0 })).toBeNull()
    expect(
      await service.userAction(view, 'window', 1, receipt.resource.controlRevision, { kind: 'take-control' })
    ).toEqual({ kind: 'rejected', reason: 'stale_generation' })
    expect(stopRequests).toBe(0)

    const next = await runPipe(lease, 'next', 'printf REUSED')
    expect(next.host).toEqual(ref.host)
    expect(created).toHaveLength(1)
    await service.closeView(view, 'window')
  })

  it('retires immediately on close, reopen, Host loss, and service disposal', async () => {
    await configureIdleService(60_000)
    const lease = await service.attachRuntime({ conversationId: 'lifecycle', contextId: 'agent', bindingId: 'binding' })
    const first = await runPipe(lease, 'first', 'printf FIRST')
    expect(stopRequests).toBe(0)

    await service.closeConversation(lease.conversationId)
    expect(stopRequests).toBe(1)

    await service.reopenConversation(lease.conversationId)
    const reopened = await service.attachRuntime({
      conversationId: lease.conversationId,
      contextId: 'agent',
      bindingId: 'binding'
    })
    const second = await runPipe(reopened, 'second', 'printf SECOND')
    expect(second.host.generation).not.toBe(first.host.generation)
    expect(created).toHaveLength(2)
    expect(stopRequests).toBe(1)

    faults.get(lease.conversationId)!()
    await expect.poll(() => stopRequests, { timeout: 3000 }).toBe(2)
    const third = await runPipe(reopened, 'third', 'printf THIRD')
    expect(third.host.generation).not.toBe(second.host.generation)
    expect(created).toHaveLength(3)
    expect(stopRequests).toBe(2)

    await service._doStop()
    expect(stopRequests).toBe(3)
  })

  it('keeps separate Hosts for different conversations during the idle grace period', async () => {
    await configureIdleService(60_000)
    const aLease = await service.attachRuntime({ conversationId: 'grace-a', contextId: 'agent', bindingId: 'binding' })
    const bLease = await service.attachRuntime({ conversationId: 'grace-b', contextId: 'agent', bindingId: 'binding' })
    const firstA = await runPipe(aLease, 'first', 'printf A1')
    const firstB = await runPipe(bLease, 'first', 'printf B1')
    expect(firstA.host).not.toEqual(firstB.host)
    expect(created).toHaveLength(2)
    expect(stopRequests).toBe(0)

    const secondA = await runPipe(aLease, 'second', 'printf A2')
    expect(secondA.host).toEqual(firstA.host)
    expect(created).toHaveLength(2)
    await service.closeConversation(aLease.conversationId)
    expect(stopRequests).toBe(1)

    const secondB = await runPipe(bLease, 'second', 'printf B2')
    expect(secondB.host).toEqual(firstB.host)
    expect(created).toHaveLength(2)
    expect(stopRequests).toBe(1)
  })

  it('seals startup admission before waiting for the Host handshake', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'conversation',
      contextId: 'runtime',
      bindingId: 'connection'
    })
    const gate = Promise.withResolvers<void>()
    starting = gate.promise
    const execution = service.start({
      lease,
      replayKey: 'one',
      turnId: 'turn',
      launch: launch('printf MUST_NOT_START')
    })
    const closing = service.closeConversation(lease.conversationId)
    gate.resolve()
    expect((await execution).kind).toBe('rejected')
    expect(await closing).toEqual([])
    expect(await service.start({ lease, replayKey: 'two', turnId: 'turn', launch: launch('exit 0') })).toEqual({
      kind: 'rejected',
      reason: 'closing'
    })
  })

  it('restores launch admission without reviving old work or accepting old runtime leases', async () => {
    const lease = await service.attachRuntime({ conversationId: 'restore', contextId: 'runtime', bindingId: 'old' })
    const first = await service.start({ lease, replayKey: 'old', turnId: 'turn', launch: launch('sleep 60') })
    if (first.kind !== 'resource') throw new Error('Launch rejected')
    await service.closeConversation(lease.conversationId)
    await service.reopenConversation(lease.conversationId)
    expect(await service.start({ lease, replayKey: 'stale', turnId: 'turn', launch: launch('printf WRONG') })).toEqual({
      kind: 'rejected',
      reason: 'stale_context'
    })
    const resumed = await service.attachRuntime({ conversationId: 'restore', contextId: 'runtime', bindingId: 'old' })
    await service.releaseRuntime(resumed)
    expect(
      await service.start({ lease: resumed, replayKey: 'released', turnId: 'turn', launch: launch('exit 0') })
    ).toEqual({
      kind: 'rejected',
      reason: 'stale_context'
    })
    const next = await service.attachRuntime({ conversationId: 'restore', contextId: 'runtime', bindingId: 'new' })
    const started = await service.start({
      lease: next,
      replayKey: 'new',
      turnId: 'turn',
      launch: launch('printf RESTORED')
    })
    if (started.kind !== 'resource') throw new Error('Launch rejected')
    await service.wait({ host: started.resource.host, id: started.resource.id }, {})
    expect(service.readText({ host: started.resource.host, id: started.resource.id }).output).toBe('RESTORED')
    expect(service.list(lease.conversationId).find((state) => state.id === first.resource.id)?.cleanup).toBe(
      'confirmed'
    )
  })

  it('keeps promoted work across Agent Stop and runtime release', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'conversation',
      contextId: 'runtime',
      bindingId: 'connection'
    })
    const receipt = await service.start({
      lease,
      replayKey: 'server',
      turnId: 'turn',
      launch: launch('printf SERVER; sleep 60')
    })
    if (receipt.kind !== 'resource') throw new Error('Launch rejected')
    const ref = { host: receipt.resource.host, id: receipt.resource.id }
    await service.mutate(ref, { kind: 'promote', id: ref.id, context: lease.context, cancelRevision: 0 })
    await service.stopTurn(lease, 'turn')
    await service.releaseRuntime(lease)
    const state = service.list(lease.conversationId)[0]
    expect(state.retention).toEqual({ kind: 'session' })
    expect(state.process.kind).toBe('running')
    expect(state.control).toEqual({ kind: 'unassigned' })
    withholdFrames = true
    expect((await service.closeConversation(lease.conversationId))[0].cleanup).toBe('confirmed')
    expect(storage.listUnconfirmedUsage(lease.conversationId)).toEqual([])
    expect(service.list(terminalConversationId.parse('missing'))).toEqual([])
  })

  it('admits more than four active pipes and reclaims unconfirmed cleanup on explicit retry', async () => {
    const lease = await service.attachRuntime({ conversationId: 'scope', contextId: 'agent', bindingId: 'binding' })
    const start = async (key: string, script: string) => {
      const result = await service.start({ lease, replayKey: key, turnId: 'turn', launch: launch(script) })
      if (result.kind !== 'resource') throw new Error(JSON.stringify(result))
      return result.resource
    }
    const jobs = await Promise.all(
      Array.from({ length: 5 }, (_, i) => start(String(i), 'set -m; sleep 18 & sleep 18 & exit 0'))
    )
    await expect.poll(() => storage.listUnconfirmedUsage(lease.conversationId).length, { timeout: 8000 }).toBe(5)
    const next = await start('next', 'printf recovered')
    await service.wait({ host: next.host, id: next.id }, {})
    expect(service.readText({ host: next.host, id: next.id }).output).toBe('recovered')
    const retry = async ({ host, id, controlRevision, cancelRevision }: (typeof jobs)[number]) => {
      const receipt = await service.mutate(
        { host, id },
        { kind: 'stop', actor: { kind: 'user' }, id, controlRevision, cancelRevision, reason: 'user' }
      )
      expect(receipt).toMatchObject({
        kind: 'resource',
        resource: { cleanup: 'confirmed', process: { kind: 'exited', exitCode: 0 } }
      })
    }
    await Promise.all(jobs.map(retry))
    expect(storage.cleanupStatus().count).toBe(0)
  }, 25000)

  it('protects all four workspace leases after Host loss even when retry cannot reach the old generation', async () => {
    const lease = await service.attachRuntime({ conversationId: 'full', contextId: 'runtime', bindingId: 'connection' })
    const start = (replayKey: string) => service.start({ lease, replayKey, turnId: 'turn', launch: launch('sleep 60') })
    for (let i = 0; i < 4; i++) expect((await start(String(i))).kind).toBe('resource')

    sealFault = 'unavailable'
    faults.get('full')!()
    await expect.poll(() => storage.listUnconfirmedUsage(lease.conversationId)).toHaveLength(4)
    const resources = service.list(lease.conversationId)
    expect(resources).toHaveLength(4)
    for (const resource of resources) {
      const { host, id, controlRevision, cancelRevision } = resource
      expect(
        await service.mutate(
          { host, id },
          {
            kind: 'stop',
            actor: { kind: 'user' },
            id,
            controlRevision,
            cancelRevision,
            reason: 'user'
          }
        )
      ).toEqual({ kind: 'rejected', reason: 'stale_generation' })
    }
    expect(storage.listUnconfirmedUsage(lease.conversationId)).toHaveLength(4)
    expect((await start('next')).kind).toBe('resource')
  })

  it('recovers all four slots on observation loss without inventing command results', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'observed',
      contextId: 'runtime',
      bindingId: 'connection'
    })
    const start = (replayKey: string) => service.start({ lease, replayKey, turnId: 'turn', launch: launch('sleep 30') })
    for (let i = 0; i < 4; i++) expect((await start(String(i))).kind).toBe('resource')
    faults.get('observed')!()
    await expect.poll(() => stopRequests, { timeout: 8000 }).toBe(1)
    const resources = service.list(lease.conversationId)
    expect(resources).toHaveLength(4)
    for (const state of resources) expect(state).toMatchObject({ process: { kind: 'lost' }, cleanup: 'confirmed' })
    expect(storage.listUnconfirmedUsage(lease.conversationId)).toEqual([])
    expect((await start('replacement')).kind).toBe('resource')
  })

  it('only releases pipes named in a partial seal reply', async () => {
    const lease = await service.attachRuntime({
      conversationId: 'partial',
      contextId: 'runtime',
      bindingId: 'connection'
    })
    for (const replayKey of ['one', 'two']) {
      const launchResult = await service.start({ lease, replayKey, turnId: 'turn', launch: launch('sleep 30') })
      expect(launchResult.kind).toBe('resource')
    }
    sealFault = 'partial'
    faults.get('partial')!()
    await expect.poll(() => stopRequests, { timeout: 8000 }).toBe(1)
    const [confirmed, missing] = service.list(lease.conversationId)
    expect(confirmed.cleanup).toBe('confirmed')
    expect(missing.cleanup).toBe('unconfirmed')
    expect(storage.listUnconfirmedUsage(lease.conversationId)).toMatchObject([{ owner: { resourceId: missing.id } }])
  })

  it.each(['stale', 'foreign', 'unconfirmed', 'timeout'] as const)(
    'retires without releasing usage on a %s seal reply',
    async (fault) => {
      const lease = await service.attachRuntime({
        conversationId: 'guard',
        contextId: 'runtime',
        bindingId: 'connection'
      })
      const start = (replayKey: string) =>
        service.start({ lease, replayKey, turnId: 'turn', launch: launch('sleep 30') })
      const first = await start('old')
      if (first.kind !== 'resource') throw new Error('Launch rejected')
      sealFault = fault
      faults.get('guard')!()
      await expect.poll(() => stopRequests, { timeout: 8000 }).toBe(1)
      expect(sealSignals).toHaveLength(1)
      if (fault === 'timeout') expect(sealSignals[0]?.aborted).toBe(true)
      sealFault = undefined
      const replacement = await start('next')
      if (replacement.kind !== 'resource') throw new Error('Replacement rejected')
      expect(replacement.resource.host.generation).not.toBe(first.resource.host.generation)
      expect(storage.listUnconfirmedUsage(lease.conversationId)).toMatchObject([
        { owner: { resourceId: first.resource.id } }
      ])
      expect(service.list(lease.conversationId)[0].cleanup).toBe('unconfirmed')
    }
  )

  it('retains lost-generation cleanup while a sibling conversation and replacement keep running', async () => {
    const a = await service.attachRuntime({ conversationId: 'a', contextId: 'runtime', bindingId: 'connection' })
    const b = await service.attachRuntime({ conversationId: 'b', contextId: 'runtime', bindingId: 'connection' })
    const first = await service.start({ lease: a, replayKey: 'old', turnId: 'turn', launch: launch('sleep 60') })
    const sibling = await service.start({
      lease: b,
      replayKey: 'sibling',
      turnId: 'turn',
      launch: launch('sleep 0.2; printf SURVIVED; sleep 60')
    })
    if (first.kind !== 'resource' || sibling.kind !== 'resource') throw new Error('Launch rejected')
    sealFault = 'unavailable'
    faults.get('a')!()
    await expect.poll(() => service.list(a.conversationId)[0]?.cleanup).toBe('unconfirmed')
    const replacement = await service.start({
      lease: a,
      replayKey: 'new',
      turnId: 'turn',
      launch: launch('sleep 60')
    })
    if (replacement.kind !== 'resource') throw new Error('Replacement rejected')
    expect(replacement.resource.host.generation).not.toBe(first.resource.host.generation)
    await expect
      .poll(() => Buffer.from(service.read({ host: sibling.resource.host, id: sibling.resource.id }).data).toString())
      .toBe('SURVIVED')
    expect(service.list(a.conversationId).find((state) => state.id === first.resource.id)?.cleanup).toBe('unconfirmed')
    expect(service.list(a.conversationId).find((state) => state.id === replacement.resource.id)?.process.kind).toBe(
      'running'
    )
    expect(await service.start({ lease: a, replayKey: 'old', turnId: 'turn', launch: launch('sleep 60') })).toEqual(
      first
    )
  })
})
