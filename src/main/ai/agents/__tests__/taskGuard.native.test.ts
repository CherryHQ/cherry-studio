import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { evaluateTaskGuard } from '../taskGuard'

// POSIX shells only: traps, SIGTERM/SIGKILL semantics, ps and symlinks are not portable to win32.
describe('evaluateTaskGuard command guard on a POSIX host', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'task-guard-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')(
    'skips irreversibly when the deadline passes even if the command then exits 0 on SIGTERM',
    { tags: ['native/macos'], timeout: 45_000 },
    async () => {
      // Real shell: traps SIGTERM and exits 0 (a well-behaved command that
      // shuts down cleanly on our kill). The timeout outcome must still be a
      // skip, never a late approval.
      const marker = join(dir, 'sigterm-received')
      // The trap lives in the spawned shell itself (no nested sh -c), so the
      // kill reaches the process that owns the trap.
      // Background sleep + wait: sh defers traps while waiting on a
      // foreground child, but a trapped signal interrupts `wait` itself.
      const command = `trap "touch ${marker}; exit 0" TERM; sleep 60 & wait`
      const started = Date.now()
      const outcome = await evaluateTaskGuard({ type: 'command', command }, { lastRunStartedAt: null })
      const elapsed = Date.now() - started

      expect(outcome).toEqual({ proceed: false, reason: `command failed (timed out): ${command}` })
      expect(elapsed).toBeGreaterThanOrEqual(30_000)
      expect(elapsed).toBeLessThan(40_000)
      // The SIGTERM was really delivered (the trap ran) and the exit-0 from
      // it did not flip the already-settled skip. The touch lands right
      // after the kill, so give the trap a moment to run.
      await new Promise((resolve) => setTimeout(resolve, 500))
      await expect(stat(marker)).resolves.toBeTruthy()
    }
  )
  it.skipIf(process.platform === 'win32')(
    'settles the skip in bounded time and terminates the owned shell when SIGTERM is ignored',
    { tags: ['native/macos'], timeout: 45_000 },
    async () => {
      // Real shell: ignores SIGTERM entirely, so settlement cannot rely on
      // process exit. A unique marker argument lets us verify the owned
      // shell is actually reaped after SIGKILL escalation. (A descendant the
      // command spawned may outlive this - tracked separately.)
      const marker = `guard-ignore-${Date.now()}-${Math.random().toString(36).slice(2)}`
      // The trap lives in the spawned shell itself; the marker sits in its
      // own command line so we can watch that exact process in ps.
      const command = `trap "" TERM; : "${marker}"; sleep 60`
      const findOwnedShell = () =>
        spawnSync('ps', ['-eo', 'args='])
          .stdout.toString()
          .split('\n')
          .some((line) => line.includes(marker))

      const started = Date.now()
      const outcome = await evaluateTaskGuard({ type: 'command', command }, { lastRunStartedAt: null })
      const elapsed = Date.now() - started

      expect(outcome).toEqual({ proceed: false, reason: `command failed (timed out): ${command}` })
      expect(elapsed).toBeGreaterThanOrEqual(30_000)
      expect(elapsed).toBeLessThan(40_000)
      expect(findOwnedShell()).toBe(true) // SIGTERM was ignored: still alive right after the skip
      await new Promise((resolve) => setTimeout(resolve, 6_000)) // past the 5s SIGKILL grace
      expect(findOwnedShell()).toBe(false)
    }
  )
  it.skipIf(process.platform === 'win32')(
    'does not crash when cancellation lands during the post-timeout kill grace',
    { tags: ['native/macos'], timeout: 45_000 },
    async () => {
      // Fault-injection repro of the retained-listener invariant: a timeout
      // settles the skip while the TERM-ignoring shell is still inside its
      // SIGKILL grace; an abort landing in that window makes Node emit an
      // AbortError 'error' event on the child, which must be swallowed by
      // the retained settled-guarded listener, not crash the process.
      const marker = `guard-late-abort-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const command = `trap "" TERM; : "${marker}"; sleep 60`
      const findOwnedShell = () =>
        spawnSync('ps', ['-eo', 'args='])
          .stdout.toString()
          .split('\n')
          .some((line) => line.includes(marker))
      const controller = new AbortController()

      const outcome = await evaluateTaskGuard(
        { type: 'command', command },
        { lastRunStartedAt: null, signal: controller.signal }
      )
      expect(outcome).toEqual({ proceed: false, reason: `command failed (timed out): ${command}` })
      expect(findOwnedShell()).toBe(true)

      // The skip is irreversible: the late abort cannot change the settled
      // outcome, and the run finishing without an uncaught exception is the
      // no-crash evidence (an unhandled 'error' event would fail the run).
      controller.abort(new Error('late cancel'))
      await new Promise((resolve) => setTimeout(resolve, 6_000)) // past the 5s SIGKILL grace
      expect(findOwnedShell()).toBe(false)
    }
  )
  it.skipIf(process.platform === 'win32')(
    'settles a cancellation only after the owned group is stopped, even when the command ignores TERM',
    { tags: ['native/macos'], timeout: 15_000 },
    async () => {
      const pidFile = join(dir, 'pid')
      const script = `process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},60000)`
      const controller = new AbortController()
      const reason = new Error('quit')
      const promise = evaluateTaskGuard(
        { type: 'command', command: `"${process.execPath}" -e "${script.replace(/"/g, '\\"')}"` },
        { lastRunStartedAt: null, signal: controller.signal }
      )
      await vi.waitFor(async () => expect(Number(await readFile(pidFile, 'utf8'))).toBeGreaterThan(0), {
        timeout: 5000
      })
      const pid = Number(await readFile(pidFile, 'utf8'))
      controller.abort(reason)
      await expect(promise).rejects.toBe(reason)
      // The rejection is the quit path's signal that the command is gone.
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 })
    }
  )
  it.skipIf(process.platform === 'win32')(
    'bounds cancellation of a resistant shell and its descendant',
    { tags: ['native/macos'], timeout: 15_000 },
    async () => {
      const pidFile = join(dir, 'guard-pids')
      const controller = new AbortController()
      const reason = new Error('cancel resistant tree')
      const promise = evaluateTaskGuard(
        { type: 'command', command: `trap "" TERM; sleep 60 & echo "$$ $!" > ${pidFile}; wait` },
        { lastRunStartedAt: null, signal: controller.signal }
      )
      // Attach the rejection handler before delivering cancellation.
      const rejected = expect(promise).rejects.toBe(reason)
      let pids: number[] = []
      for (let i = 0; i < 100; i++) {
        try {
          pids = (await readFile(pidFile, 'utf8')).trim().split(' ').map(Number)
          if (pids.length === 2) break
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(pids).toHaveLength(2)
      controller.abort(reason)
      await rejected
      const isTerminated = (pid: number) => {
        const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)])
          .stdout.toString()
          .trim()
        return state === '' || state.startsWith('Z')
      }
      const deadline = Date.now() + 10_000
      while (!pids.every(isTerminated) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(pids.every(isTerminated)).toBe(true)
    }
  )
})

describe('workspace-confined file_changed guard on a POSIX host', () => {
  let base: string
  let workspace: string
  let outside: string
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'task-guard-ws-'))
    workspace = join(base, 'ws')
    outside = join(base, 'outside')
    await mkdir(workspace)
    await mkdir(outside)
    await writeFile(join(outside, 'secret.txt'), 'x')
    await writeFile(join(workspace, 'in.txt'), 'x')
  })
  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')(
    'skips a path that went through a workspace symlink to outside, without admitting it',
    { tags: ['native/macos'] },
    async () => {
      await symlink(outside, join(workspace, 'link'))
      const outcome = await evaluateTaskGuard(
        { type: 'file_changed', path: join(workspace, 'link', 'secret.txt'), workspaceRoot: workspace },
        { lastRunStartedAt: null }
      )
      expect(outcome).toEqual({ proceed: false, reason: 'file guard path is outside the workspace' })
    }
  )
  it.skipIf(process.platform === 'win32')(
    'skips when a path component is retargeted after save',
    { tags: ['native/macos'] },
    async () => {
      await mkdir(join(workspace, 'dir'))
      await writeFile(join(workspace, 'dir', 'f.txt'), 'x')
      const guard = { type: 'file_changed' as const, path: join(workspace, 'dir', 'f.txt'), workspaceRoot: workspace }
      expect(await evaluateTaskGuard(guard, { lastRunStartedAt: null })).toEqual({ proceed: true })
      await rm(join(workspace, 'dir'), { recursive: true })
      await symlink(outside, join(workspace, 'dir'))
      await writeFile(join(outside, 'f.txt'), 'x')
      expect(await evaluateTaskGuard(guard, { lastRunStartedAt: null })).toMatchObject({ proceed: false })
    }
  )
})
