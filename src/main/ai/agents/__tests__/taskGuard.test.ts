import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { evaluateTaskGuard, resolveAgentGuardPath } from '../taskGuard'

describe('evaluateTaskGuard', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'task-guard-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('always proceeds for the always guard', async () => {
    expect(await evaluateTaskGuard({ type: 'always' }, { lastRunStartedAt: null })).toEqual({ proceed: true })
  })

  describe('file_changed', () => {
    it('skips a network path without stat-ing it', async () => {
      for (const path of ['\\\\host\\share\\f', '//host/share/f']) {
        expect(await evaluateTaskGuard({ type: 'file_changed', path }, { lastRunStartedAt: null })).toEqual({
          proceed: false,
          reason: 'file guard path is not allowed'
        })
      }
    })

    it('skips when the file is missing', async () => {
      const path = join(dir, 'missing.txt')
      const outcome = await evaluateTaskGuard({ type: 'file_changed', path }, { lastRunStartedAt: null })
      expect(outcome).toEqual({ proceed: false, reason: `file missing: ${path}` })
    })

    it('proceeds on the first run when the file exists', async () => {
      const path = join(dir, 'a.txt')
      await writeFile(path, 'x')
      expect(await evaluateTaskGuard({ type: 'file_changed', path }, { lastRunStartedAt: null })).toEqual({
        proceed: true
      })
    })

    it('skips when the file is not newer than the last run, proceeds when it is', async () => {
      const path = join(dir, 'a.txt')
      await writeFile(path, 'x')
      const modified = new Date('2026-01-01T00:00:00Z')
      await utimes(path, modified, modified)

      const unchanged = await evaluateTaskGuard(
        { type: 'file_changed', path },
        { lastRunStartedAt: modified.getTime() + 1000 }
      )
      expect(unchanged).toEqual({ proceed: false, reason: `unchanged: ${path}` })

      const changed = await evaluateTaskGuard(
        { type: 'file_changed', path },
        { lastRunStartedAt: modified.getTime() - 1000 }
      )
      expect(changed).toEqual({ proceed: true })
    })
  })

  describe('command', () => {
    it('proceeds on exit 0 and skips with the exit code otherwise', async () => {
      const node = `"${process.execPath}"`
      expect(
        await evaluateTaskGuard(
          { type: 'command', command: `${node} -e "process.exit(0)"` },
          { lastRunStartedAt: null }
        )
      ).toEqual({ proceed: true })

      const failed = await evaluateTaskGuard(
        { type: 'command', command: `${node} -e "process.exit(3)"` },
        { lastRunStartedAt: null }
      )
      expect(failed).toMatchObject({ proceed: false })
      expect(failed.proceed === false && failed.reason).toContain('exit code 3')
    })

    it('proceeds for a successful command whose unused output exceeds the pipe buffer', async () => {
      // Regression: exec buffered stdout/stderr at a 1 MiB default maxBuffer, so
      // an exit-0 command emitting more than that was rejected with
      // "stdout maxBuffer length exceeded". The contract is exit-code-only.
      const node = `"${process.execPath}"`
      const bigOutput = `${node} -e "process.stdout.write('x'.repeat(2 * 1024 * 1024)); process.stderr.write('y'.repeat(2 * 1024 * 1024))"`
      expect(await evaluateTaskGuard({ type: 'command', command: bigOutput }, { lastRunStartedAt: null })).toEqual({
        proceed: true
      })
    })

    it('keeps the exit code as the predicate when large output is discarded', async () => {
      const node = `"${process.execPath}"`
      const bigOutput = `${node} -e "process.stdout.write('x'.repeat(2 * 1024 * 1024)); process.exit(3)"`
      const outcome = await evaluateTaskGuard({ type: 'command', command: bigOutput }, { lastRunStartedAt: null })
      expect(outcome).toMatchObject({ proceed: false })
      expect(outcome.proceed === false && outcome.reason).toContain('exit code 3')
    })

    it('skips a zero exit that is delivered after the deadline', async () => {
      // The exit callback can run before the overdue timer when the main loop stalls.
      const real = performance.now.bind(performance)
      let calls = 0
      const spy = vi.spyOn(performance, 'now').mockImplementation(() => (calls++ === 0 ? 0 : real() + 31_000))
      try {
        const outcome = await evaluateTaskGuard({ type: 'command', command: 'exit 0' }, { lastRunStartedAt: null })
        expect(outcome).toEqual({ proceed: false, reason: 'command failed (timed out): exit 0' })
      } finally {
        spy.mockRestore()
      }
    })

    it('rejects on cancellation instead of resolving a guard skip', async () => {
      const node = `"${process.execPath}"`
      const controller = new AbortController()
      const reason = new Error('cancelled by test')
      const promise = evaluateTaskGuard(
        { type: 'command', command: `${node} -e "setTimeout(() => {}, 10000)"` },
        { lastRunStartedAt: null, signal: controller.signal }
      )
      setTimeout(() => controller.abort(reason), 20)
      await expect(promise).rejects.toBe(reason)
    })

    it.skipIf(process.platform === 'win32')(
      'settles a cancellation only after the owned group is stopped, even when the command ignores TERM',
      async () => {
        const dir = await mkdtemp(join(tmpdir(), 'task-guard-term-'))
        const pidFile = join(dir, 'pid')
        const script = `process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},60000)`
        const controller = new AbortController()
        const reason = new Error('quit')
        try {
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
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      },
      15_000
    )
  })
})

describe('workspace-confined file_changed guard', () => {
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

  it('proceeds for a changed file inside the workspace', async () => {
    const outcome = await evaluateTaskGuard(
      { type: 'file_changed', path: join(workspace, 'in.txt'), workspaceRoot: workspace },
      { lastRunStartedAt: null }
    )
    expect(outcome).toEqual({ proceed: true })
  })

  it('skips when the workspace root no longer exists', async () => {
    const outcome = await evaluateTaskGuard(
      { type: 'file_changed', path: join(outside, 'secret.txt'), workspaceRoot: join(base, 'gone') },
      { lastRunStartedAt: null }
    )
    expect(outcome).toMatchObject({ proceed: false })
  })

  it('reports a missing file inside the workspace as missing', async () => {
    const outcome = await evaluateTaskGuard(
      { type: 'file_changed', path: join(workspace, 'nope.txt'), workspaceRoot: workspace },
      { lastRunStartedAt: null }
    )
    expect(outcome).toMatchObject({ proceed: false, reason: expect.stringContaining('file missing') })
  })
})

describe('resolveAgentGuardPath', () => {
  it('accepts a filename that merely starts with two dots, and still rejects real traversal', () => {
    expect(resolveAgentGuardPath('/ws', '..report.json')).toBe(resolve('/ws', '..report.json'))
    expect(resolveAgentGuardPath('/ws', 'a/..b/c.txt')).toBe(resolve('/ws', 'a/..b/c.txt'))
    expect(() => resolveAgentGuardPath('/ws', '../report.json')).toThrow('inside the session workspace')
  })

  it('resolves relative and absolute paths inside the workspace', () => {
    expect(resolveAgentGuardPath('/ws', 'a/b.txt')).toBe(resolve('/ws', 'a/b.txt'))
    expect(resolveAgentGuardPath('/ws', '/ws/a.txt')).toBe(resolve('/ws', 'a.txt'))
  })

  it.each(['/etc/passwd', '../x', 'a/../../x', '/ws', '', '\\\\host\\share', '//host/share/x', '\\\\?\\C:\\x'])(
    'rejects %j without touching the filesystem',
    (requested) => {
      expect(() => resolveAgentGuardPath('/ws', requested)).toThrow('inside the session workspace')
    }
  )
})
