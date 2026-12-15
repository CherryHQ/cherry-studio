import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { ORPCError } from '@cherrystudio/plugin-sdk/server'
import { RPC_JSON_ERROR_CODES, RpcError } from '@cherrystudio/sandbox/rpc'

import { toSanitizedPluginError } from '../pure/errorMapping'
import {
  createInitialLifecycleState,
  DEFAULT_LIFECYCLE_CONFIG,
  isGenerationActive,
  type PluginLifecycleState,
  recordCrashInWindow,
  transitionLifecycleState
} from '../pure/lifecycleMachine'
import { assertPathInside, resolveContainedPath } from '../pure/pathContainment'

describe('lifecycleMachine', () => {
  it('transitions dormant -> activating -> active with generation bump and publishes routes', () => {
    const initial = createInitialLifecycleState<{ id: string }>()
    const handlePromise = Promise.resolve({ id: 'h1' })

    const step1 = transitionLifecycleState(initial, { type: 'activate_start', handlePromise })
    expect(step1.nextState.kind).toBe('activating')
    expect(step1.nextState.generation).toBe(1)
    expect(step1.effects).toEqual([{ type: 'begin_activation', generation: 1 }])

    const step2 = transitionLifecycleState(step1.nextState, {
      type: 'activate_success',
      generation: 1,
      handle: { id: 'h1' }
    })
    expect(step2.nextState).toEqual({
      kind: 'active',
      generation: 1,
      handle: { id: 'h1' },
      crashTimestamps: []
    })
    expect(step2.effects).toEqual([{ type: 'publish_routes', generation: 1 }, { type: 'broadcast_state' }])
    expect(isGenerationActive(step2.nextState, 1)).toBe(true)
    expect(isGenerationActive(step2.nextState, 0)).toBe(false)
  })

  it('rejects stale activate_success and emits dispose_handle without publishing routes', () => {
    const initial = createInitialLifecycleState<{ id: string }>()
    const handlePromise = Promise.resolve({ id: 'h1' })
    const activating = transitionLifecycleState(initial, { type: 'activate_start', handlePromise }).nextState

    // Synchronous zero-await disable bumps generation immediately
    const disabled = transitionLifecycleState(activating, { type: 'disable' })
    expect(disabled.nextState).toEqual({ kind: 'draining', generation: 2, target: 'disabled' })
    expect(isGenerationActive(disabled.nextState, 1)).toBe(false)
    expect(isGenerationActive(disabled.nextState, 2)).toBe(false)

    // Late activate_success for generation 1 must be fenced and disposed
    const stale = transitionLifecycleState(disabled.nextState, {
      type: 'activate_success',
      generation: 1,
      handle: { id: 'h1' }
    })
    expect(stale.nextState).toBe(disabled.nextState)
    expect(stale.effects).toEqual([{ type: 'dispose_handle', handle: { id: 'h1' }, generation: 1, reason: 'stale' }])
  })

  it('supports disable -> disposed(disabled) -> enable and blocks re-enable after uninstall', () => {
    const dormant = createInitialLifecycleState<{ id: string }>()

    const disabledFromDormant = transitionLifecycleState(dormant, { type: 'disable' })
    expect(disabledFromDormant.nextState).toEqual({
      kind: 'disposed',
      generation: 1,
      reason: 'disabled'
    })

    const reEnabled = transitionLifecycleState(disabledFromDormant.nextState, { type: 'enable' })
    expect(reEnabled.nextState).toEqual({
      kind: 'dormant',
      generation: 1,
      crashTimestamps: []
    })

    const uninstalling = transitionLifecycleState(reEnabled.nextState, { type: 'uninstall' })
    expect(uninstalling.nextState).toEqual({
      kind: 'draining',
      generation: 2,
      target: 'uninstalling'
    })
    expect(uninstalling.effects).toContainEqual({ type: 'revoke_and_purge' })

    const uninstalled = transitionLifecycleState(uninstalling.nextState, {
      type: 'drain_complete',
      generation: 2
    })
    expect(uninstalled.nextState).toEqual({
      kind: 'disposed',
      generation: 2,
      reason: 'uninstalled'
    })

    const attemptReEnable = transitionLifecycleState(uninstalled.nextState, { type: 'enable' })
    expect(attemptReEnable.nextState).toEqual(uninstalled.nextState)
    expect(attemptReEnable.effects).toEqual([])
  })

  it('manages dual-generation updating, retireWait, and rollback on update_failure', () => {
    const h1 = { id: 'h1' }
    const h2 = { id: 'h2' }
    const active: PluginLifecycleState<{ id: string }> = {
      kind: 'active',
      generation: 1,
      handle: h1,
      crashTimestamps: []
    }

    const updating = transitionLifecycleState(active, {
      type: 'update_start',
      nextPromise: Promise.resolve(h2)
    })
    expect(updating.nextState.kind).toBe('updating')
    expect(updating.nextState.generation).toBe(2)
    expect(isGenerationActive(updating.nextState, 1)).toBe(true)
    expect(isGenerationActive(updating.nextState, 2)).toBe(true)

    // Rollback preserves previous handle & monotonic highWaterGeneration
    const rolledBack = transitionLifecycleState(updating.nextState, {
      type: 'update_failure',
      generation: 2,
      error: 'boom'
    })
    expect(rolledBack.nextState.kind).toBe('active')
    if (rolledBack.nextState.kind === 'active') {
      expect(rolledBack.nextState.generation).toBe(1)
      expect(rolledBack.nextState.handle).toBe(h1)
      expect(isGenerationActive(rolledBack.nextState, 1)).toBe(true)
      expect(isGenerationActive(rolledBack.nextState, 2)).toBe(false)
    }
    const nextDisable = transitionLifecycleState(rolledBack.nextState, { type: 'disable' })
    expect(nextDisable.nextState.generation).toBe(3)

    // Happy update path with retiring drain
    const updated = transitionLifecycleState(
      updating.nextState,
      { type: 'update_success', generation: 2, handle: h2, now: 1000 },
      { ...DEFAULT_LIFECYCLE_CONFIG, retireWaitMs: 5000 }
    )
    expect(updated.nextState).toEqual({
      kind: 'active',
      generation: 2,
      handle: h2,
      crashTimestamps: [],
      retiring: { generation: 1, handle: h1, deadlineAt: 6000 }
    })
    expect(isGenerationActive(updated.nextState, 2)).toBe(true)
    expect(isGenerationActive(updated.nextState, 1)).toBe(true)

    const retired = transitionLifecycleState(updated.nextState, {
      type: 'retire_timeout',
      generation: 1
    })
    expect(retired.nextState).toEqual({
      kind: 'active',
      generation: 2,
      handle: h2,
      crashTimestamps: []
    })
    expect(retired.effects).toEqual([
      { type: 'abort_in_flight', generation: 1 },
      { type: 'deactivate_handle', handle: h1, generation: 1, reason: 'retire_timeout' }
    ])
  })

  it('trips faulted after 3 crashes within 60s sliding window and resets on manual retry', () => {
    const window1 = recordCrashInWindow([], 1000, 60_000, 3)
    expect(window1).toEqual({ crashTimestamps: [1000], tripped: false })
    const window2 = recordCrashInWindow(window1.crashTimestamps, 20_000, 60_000, 3)
    expect(window2).toEqual({ crashTimestamps: [1000, 20_000], tripped: false })
    // Outside 60s window from 1000 -> 1000 is pruned
    const windowOutside = recordCrashInWindow(window2.crashTimestamps, 62_000, 60_000, 3)
    expect(windowOutside).toEqual({ crashTimestamps: [20_000, 62_000], tripped: false })
    // 3rd within window -> trips
    const windowTripped = recordCrashInWindow(windowOutside.crashTimestamps, 70_000, 60_000, 3)
    expect(windowTripped).toEqual({ crashTimestamps: [20_000, 62_000, 70_000], tripped: true })

    let state = createInitialLifecycleState<{ id: string }>()
    for (let i = 0; i < 3; i += 1) {
      const gen = state.generation + 1
      state = transitionLifecycleState(state, {
        type: 'activate_start',
        handlePromise: Promise.resolve({ id: `h${gen}` })
      }).nextState
      state = transitionLifecycleState(state, {
        type: 'activate_success',
        generation: gen,
        handle: { id: `h${gen}` }
      }).nextState
      state = transitionLifecycleState(state, {
        type: 'worker_crashed',
        generation: gen,
        now: 1000 + i * 5000,
        error: `crash-${i + 1}`
      }).nextState
    }

    expect(state.kind).toBe('faulted')
    if (state.kind === 'faulted') {
      expect(state.lastError).toBe('crash-3')
    }

    const retried = transitionLifecycleState(state, { type: 'retry' })
    expect(retried.nextState).toEqual({
      kind: 'dormant',
      generation: state.generation,
      crashTimestamps: []
    })
  })

  it('emits dispose_handle with reason crashed for active, retiring, and updating-previous crashes', () => {
    const h1 = { id: 'h1' }
    const h2 = { id: 'h2' }

    const activeCrash = transitionLifecycleState(
      { kind: 'active', generation: 1, handle: h1, crashTimestamps: [] },
      { type: 'worker_crashed', generation: 1, now: 1000, error: 'boom-1' }
    )
    expect(activeCrash.nextState).toEqual({ kind: 'dormant', generation: 2, crashTimestamps: [1000] })
    expect(activeCrash.effects).toEqual([
      { type: 'abort_in_flight', generation: 1 },
      { type: 'dispose_handle', handle: h1, generation: 1, reason: 'crashed' },
      { type: 'broadcast_state' }
    ])

    const retiringCrash = transitionLifecycleState(
      {
        kind: 'active',
        generation: 2,
        handle: h2,
        crashTimestamps: [],
        retiring: { generation: 1, handle: h1, deadlineAt: 9000 }
      },
      { type: 'worker_crashed', generation: 1, now: 2000, error: 'retiring-boom' }
    )
    expect(retiringCrash.nextState).toEqual({
      kind: 'active',
      generation: 2,
      handle: h2,
      crashTimestamps: []
    })
    expect(retiringCrash.effects).toEqual([
      { type: 'abort_in_flight', generation: 1 },
      { type: 'dispose_handle', handle: h1, generation: 1, reason: 'crashed' }
    ])

    const updatingPrevCrash = transitionLifecycleState(
      {
        kind: 'updating',
        generation: 2,
        previous: { generation: 1, handle: h1 },
        nextPromise: Promise.resolve(h2),
        crashTimestamps: [1000, 1500]
      },
      { type: 'worker_crashed', generation: 1, now: 2000, error: 'prev-boom' },
      { ...DEFAULT_LIFECYCLE_CONFIG, crashWindowMs: 60_000, maxCrashesInWindow: 3 }
    )
    expect(updatingPrevCrash.nextState).toEqual({
      kind: 'faulted',
      generation: 3,
      lastError: 'prev-boom'
    })
    expect(updatingPrevCrash.effects).toEqual([
      { type: 'abort_in_flight', generation: 1 },
      { type: 'abort_in_flight', generation: 2 },
      { type: 'dispose_handle', handle: h1, generation: 1, reason: 'crashed' },
      { type: 'broadcast_state' }
    ])
  })

  it('replaces activating generation with rollbackOnFailure -> dormant and disposes late stale v1 handles', () => {
    const h1 = { id: 'v1' }
    const h2 = { id: 'v2' }
    const initial = createInitialLifecycleState<{ id: string }>()
    const activatingV1 = transitionLifecycleState(initial, {
      type: 'activate_start',
      handlePromise: Promise.resolve(h1)
    }).nextState

    const replaced = transitionLifecycleState(activatingV1, {
      type: 'replace_activating_start',
      handlePromise: Promise.resolve(h2)
    })
    expect(replaced.nextState.kind).toBe('activating')
    expect(replaced.nextState.generation).toBe(2)
    expect(replaced.effects).toEqual([
      { type: 'abort_in_flight', generation: 1 },
      { type: 'begin_activation', generation: 2 }
    ])

    // Late v1 completion must be disposed as stale without replacing v2 or dormant rollback.
    const staleV1 = transitionLifecycleState(replaced.nextState, {
      type: 'activate_success',
      generation: 1,
      handle: h1
    })
    expect(staleV1.nextState).toBe(replaced.nextState)
    expect(staleV1.effects).toEqual([{ type: 'dispose_handle', handle: h1, generation: 1, reason: 'stale' }])

    // Failed replacement candidate rolls back to dormant instead of faulting v1.
    const rolledBack = transitionLifecycleState(replaced.nextState, {
      type: 'activate_failure',
      generation: 2,
      error: 'v2 broken'
    })
    expect(rolledBack.nextState).toEqual({
      kind: 'dormant',
      generation: 3,
      crashTimestamps: []
    })
    expect(rolledBack.effects).toEqual([{ type: 'abort_in_flight', generation: 2 }, { type: 'broadcast_state' }])

    // Successful replacement transitions cleanly to active.
    const activatedV2 = transitionLifecycleState(replaced.nextState, {
      type: 'activate_success',
      generation: 2,
      handle: h2
    })
    expect(activatedV2.nextState).toEqual({
      kind: 'active',
      generation: 2,
      handle: h2,
      crashTimestamps: []
    })
  })
})

describe('pathContainment', () => {
  let rootDir: string
  let outsideDir: string

  beforeAll(() => {
    const base = mkdtempSync(path.join(tmpdir(), 'cherry-path-test-'))
    rootDir = path.join(base, 'plugin-root')
    outsideDir = path.join(base, 'plugin-root-evil')
    mkdirSync(path.join(rootDir, 'sub'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(path.join(rootDir, 'sub', 'ok.js'), 'export default 1')
    writeFileSync(path.join(outsideDir, 'secret.js'), 'secret')
    symlinkSync(path.join(outsideDir, 'secret.js'), path.join(rootDir, 'sub', 'escape.js'))
  })

  afterAll(() => {
    rmSync(path.dirname(rootDir), { recursive: true, force: true })
  })

  it('allows contained paths and existing/non-existing descendants', () => {
    const inside = resolveContainedPath(rootDir, 'sub/ok.js')
    expect(inside).toBe(assertPathInside(path.join(rootDir, 'sub', 'ok.js'), rootDir))
    const futureFile = resolveContainedPath(rootDir, 'sub/new-file.js')
    expect(futureFile.endsWith(path.join('sub', 'new-file.js'))).toBe(true)
  })

  it('rejects parent traversal, sibling prefixes, absolute paths, and symlink escapes', () => {
    expect(() => resolveContainedPath(rootDir, '../plugin-root-evil/secret.js')).toThrow(PluginError)
    expect(() => resolveContainedPath(rootDir, '/etc/passwd')).toThrow(PluginError)
    expect(() => resolveContainedPath(rootDir, 'sub/escape.js')).toThrow(PluginError)
    expect(() => assertPathInside(path.join(outsideDir, 'secret.js'), rootDir)).toThrow(PluginError)
    expect(() => assertPathInside(path.join(rootDir, 'sub', 'escape.js'), rootDir)).toThrow(PluginError)
  })
})

describe('errorMapping', () => {
  it('maps PluginError, RpcError (preserving outcome), ORPCError, AbortError, and generic Error while stripping paths and stacks', () => {
    const hostErr = new Error(
      'Failed reading /Users/alice/secret/config.json and C:\\Users\\alice\\app.ts and file:///tmp/x.js\n    at secretFn (/Users/alice/src/host.ts:42:10)'
    )
    const mapped = toSanitizedPluginError(hostErr)
    expect(mapped).toBeInstanceOf(PluginError)
    expect(mapped.code).toBe(PluginErrorCode.INTERNAL)
    expect(mapped.message).not.toContain('/Users/alice')
    expect(mapped.message).not.toContain('C:\\Users\\alice')
    expect(mapped.message).not.toContain('file:///tmp/x.js')
    expect(mapped.message).not.toContain('at secretFn')
    expect(mapped.stack).not.toContain('/Users/alice')

    const rpcErr = new RpcError('Timeout calling /var/tmp/worker.mjs', {
      source: 'local',
      code: 'TIMEOUT',
      outcome: 'unknown'
    })
    const mappedRpc = toSanitizedPluginError(rpcErr)
    expect(mappedRpc.code).toBe(PluginErrorCode.TIMEOUT)
    expect(mappedRpc.outcome).toBe('unknown')
    expect(mappedRpc.message).not.toContain('/var/tmp/worker.mjs')

    const remoteRpcErr = new RpcError('Unauthorized', {
      source: 'remote',
      code: RPC_JSON_ERROR_CODES.UNAUTHORIZED,
      outcome: 'response-received'
    })
    expect(toSanitizedPluginError(remoteRpcErr)).toMatchObject({
      code: PluginErrorCode.PERMISSION_DENIED,
      outcome: 'response-received'
    })

    const orpcErr = new ORPCError('BAD_REQUEST', { message: 'Invalid field for https://api.example.com/v1/chat' })
    const mappedOrpc = toSanitizedPluginError(orpcErr)
    expect(mappedOrpc.code).toBe(PluginErrorCode.INVALID_ARGUMENT)
    expect(mappedOrpc.message).toContain('https://api.example.com/v1/chat')

    const controller = new AbortController()
    controller.abort()
    const mappedAbort = toSanitizedPluginError(new Error('anything'), controller.signal)
    expect(mappedAbort.code).toBe(PluginErrorCode.CANCELLED)
    expect(mappedAbort.outcome).toBe('unknown')
  })
})
