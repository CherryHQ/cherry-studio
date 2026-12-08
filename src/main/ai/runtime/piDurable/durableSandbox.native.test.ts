import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT, withCancel } from '@earendil-works/chord/context'
import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { createBashTool } from '@earendil-works/pi-durable/tools'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SandboxManager } from '@cherrystudio/sandbox'
import type { RawSandboxInstance, SandboxCompletion, SandboxProbe, SandboxSpec } from '@cherrystudio/sandbox/types'

const mocks = vi.hoisted(() => ({
  isWin: false,
  paths: {} as Record<string, string>,
  service: { probe: vi.fn(), start: vi.fn() }
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'SandboxService') return mocks.service
      throw new Error(`Unexpected application.get(${name})`)
    },
    getPath: (key: string) => {
      const value = mocks.paths[key]
      if (!value) throw new Error(`Unexpected path: ${key}`)
      return value
    }
  }
}))

vi.mock('@main/core/platform', () => ({
  get isWin() {
    return mocks.isWin
  },
  isMac: process.platform === 'darwin'
}))

const { prepareDurableSandbox } = await import('./durableSandbox')

let root: string
let workspace: string
let agentData: string
let tempRoot: string

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'durable-sandbox-')))
  workspace = path.join(root, 'workspace')
  agentData = path.join(root, 'agent-data')
  tempRoot = path.join(root, 'sandbox-temp')
  await mkdir(path.join(workspace, 'bin'), { recursive: true })
  await mkdir(agentData)
  await mkdir(path.join(root, 'logs'))
})

afterAll(() => rm(root, { recursive: true, force: true }))

beforeEach(() => {
  mocks.isWin = false
  mocks.paths = {
    'sys.home': path.join(root, 'home'),
    'feature.sandbox.temp': tempRoot,
    'app.logs': path.join(root, 'logs')
  }
  mocks.service.probe.mockReset()
  mocks.service.start.mockReset()
})

const prepare = (shellPath = '/usr/bin:/bin', overlay: { overlay?: object } = { overlay: {} }) =>
  prepareDurableSandbox({
    overlay: overlay.overlay,
    sessionId: 'session',
    cwd: workspace,
    agentDataPath: agentData,
    shellEnv: { PATH: shellPath, HOME: mocks.paths['sys.home'], LC_ALL: 'en_US.UTF-8', GITHUB_TOKEN: 'ghp_sentinel' }
  })

function executionApi(onOutput: (text: string) => void = () => {}, cwd = workspace) {
  const env = new NodeExecutionEnv({ cwd })
  let output = ''
  const unused = (): never => {
    throw new Error('Unexpected shell API access')
  }
  const api = {
    env,
    now: Date.now,
    output: (chunk: string | Uint8Array) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
      output += text
      onOutput(text)
    },
    retainedOutput: () => ({ text: output, truncated: false }),
    diagnostic: () => {},
    outputWindow: undefined,
    agent: unused
  } as unknown as ToolExecutionApi
  return { api, env }
}

const ready: SandboxProbe = {
  status: 'ready',
  environment: { id: 'native', kind: 'native', os: 'macos' },
  checks: [],
  requirements: [],
  backend: { id: 'mxc-seatbelt', version: '1.1.0' },
  policyPreview: {} as never
}

function fakeInstance(output: string[], completion: Partial<SandboxCompletion>): RawSandboxInstance {
  const stream = (chunks: string[]) => ({
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield new TextEncoder().encode(chunk)
    }
  })
  return {
    stdin: { write: async () => undefined, end: async () => undefined },
    stdout: stream(output),
    stderr: stream([]),
    completion: Promise.resolve({
      reason: 'exited',
      target: { status: 'exited', exitCode: 0 },
      tree: 'unverified',
      cleanup: 'complete',
      issues: [],
      ...completion
    })
  } as unknown as RawSandboxInstance
}

describe('availability', () => {
  // Catches an Agent without an overlay, or native Windows, reaching the MXC backend (AC3, AC8).
  it('keeps per-call approval without an overlay and on native Windows, without probing', async () => {
    await expect(prepare('/usr/bin', {})).resolves.toBeUndefined()
    mocks.isWin = true
    await expect(prepare()).resolves.toBeUndefined()
    expect(mocks.service.probe).not.toHaveBeenCalled()
  })

  // Catches a machine the backend cannot serve being treated as sandboxed, or its temp directory leaking (AC3).
  it.each([
    ['unavailable', () => Promise.resolve({ ...ready, status: 'unavailable', backend: null })],
    ['setup-required', () => Promise.resolve({ ...ready, status: 'setup-required' })],
    ['a throwing probe', () => Promise.reject(new Error('invalid spec'))]
  ])('keeps per-call approval for %s', async (_, probe) => {
    mocks.service.probe.mockImplementation(probe)
    await expect(prepare()).resolves.toBeUndefined()
    expect(await readdir(tempRoot)).toEqual([])
  })
})

describe('contained calls', () => {
  // Catches a contained call reaching the host shell, or running with the session's untrusted PATH (AC1, AC6).
  it('runs a contained call as one network-denied sandbox command on the trusted PATH and an escape on the host', async () => {
    mocks.service.probe.mockResolvedValue(ready)
    mocks.service.start.mockReturnValue(fakeInstance(['contained\n'], {}))
    const sandbox = (await prepare([path.join(workspace, 'bin'), '', 'tools', '/usr/bin', '/bin'].join(':')))!
    const tool = sandbox.wrapBash(createBashTool())
    const { api, env } = executionApi()
    try {
      await expect(tool.execute({ command: 'echo contained' }, api, BACKGROUND_CONTEXT)).resolves.toMatchObject({
        structuredOutput: { exitCode: 0, output: 'contained\n' }
      })
      const [spec] = mocks.service.start.mock.calls[0] as [SandboxSpec]
      expect(spec.network).toEqual({ mode: 'deny' })
      expect(spec.command).toMatchObject({ executable: '/bin/bash', cwd: workspace })
      expect(spec.command.args.at(-1)).toBe('echo contained')
      expect(spec.command.env.PATH).toBe('/usr/bin:/bin')
      expect(spec.command.env.TMPDIR?.startsWith(tempRoot)).toBe(true)
      expect(spec.filesystem.write).toEqual(expect.arrayContaining([workspace, agentData, spec.command.env.TMPDIR]))
      expect(spec.filesystem.read).not.toContain('tools')
      expect(spec.filesystem.read).not.toContain(workspace)

      await expect(
        tool.execute({ command: 'echo host', ...{ dangerouslyDisableSandbox: true } }, api, BACKGROUND_CONTEXT)
      ).resolves.toMatchObject({ structuredOutput: { exitCode: 0, output: expect.stringContaining('host') } })
      expect(mocks.service.start).toHaveBeenCalledTimes(1)
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT)
      await sandbox.close()
    }
  })

  // Catches a secret from the login environment reaching an approval-free command and so its output.
  it('passes only allowlisted variables to a contained call', async () => {
    mocks.service.probe.mockResolvedValue(ready)
    mocks.service.start.mockReturnValue(fakeInstance([], {}))
    const sandbox = (await prepare())!
    const { api, env } = executionApi()
    try {
      await sandbox.wrapBash(createBashTool()).execute({ command: 'env' }, api, BACKGROUND_CONTEXT)
      const [spec] = mocks.service.start.mock.calls[0] as [SandboxSpec]
      expect(spec.command.env).toMatchObject({ HOME: mocks.paths['sys.home'], LC_ALL: 'en_US.UTF-8' })
      expect(spec.command.env).not.toHaveProperty('GITHUB_TOKEN')
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT)
      await sandbox.close()
    }
  })

  // Catches long output losing its head: the tool promises a full-output file past its retention limit.
  it('keeps the complete output of a long command in a file the result names', async () => {
    mocks.service.probe.mockResolvedValue(ready)
    const lines = Array.from({ length: 3000 }, (_, index) => `line ${index}\n`)
    mocks.service.start.mockReturnValue(fakeInstance(lines, {}))
    const sandbox = (await prepare())!
    const { api, env } = executionApi()
    try {
      const result = await sandbox.wrapBash(createBashTool()).execute({ command: 'seq' }, api, BACKGROUND_CONTEXT)
      const full = (result.structuredOutput as { fullOutputPath?: string }).fullOutputPath
      expect(full).toBeDefined()
      expect(await readFile(full!, 'utf8')).toBe(lines.join(''))
      await rm(path.dirname(full!), { recursive: true, force: true })
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT)
      await sandbox.close()
    }
  })

  // Catches the model never learning about the sandbox or the escape parameter (AC2).
  it('offers the escape parameter and the no-network guidance', async () => {
    mocks.service.probe.mockResolvedValue(ready)
    const sandbox = (await prepare())!
    const tool = sandbox.wrapBash(createBashTool())
    expect(tool.parameters.properties).toHaveProperty('dangerouslyDisableSandbox')
    expect(tool.description).toContain('dangerouslyDisableSandbox: true')
    expect(tool.description).toContain('no network access')
    await sandbox.close()
  })

  // Catches a sandbox stop being reported as success, or a timeout as an ordinary failure (AC5).
  it.each([
    [{ reason: 'limit' }, { rejects: 'timed out after 1 seconds' }],
    [{ reason: 'limit', issues: [{ code: 'LIMIT_EXCEEDED', message: 'output' }] }, { rejects: 'printed more than' }],
    [
      { reason: 'startup-error', issues: [{ code: 'BACKEND_UNAVAILABLE', message: 'no seatbelt' }] },
      { rejects: 'no seatbelt' }
    ],
    [{ reason: 'cancelled' }, { rejects: 'aborted' }],
    [{ target: { status: 'exited', signal: 'SIGKILL' } }, { exitCode: 137 }]
  ] as const)('reports %o', async (completion, expected) => {
    mocks.service.probe.mockResolvedValue(ready)
    mocks.service.start.mockReturnValue(fakeInstance([], completion))
    const sandbox = (await prepare())!
    const { api, env } = executionApi()
    const run = sandbox.wrapBash(createBashTool()).execute({ command: 'work', timeout: 1 }, api, BACKGROUND_CONTEXT)
    try {
      if ('rejects' in expected) await expect(run).rejects.toThrow(expected.rejects)
      else
        await expect(run).resolves.toMatchObject({ isError: true, structuredOutput: { exitCode: expected.exitCode } })
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT)
      await sandbox.close()
    }
  })
})

describe.runIf(process.platform === 'darwin')('the real MXC sandbox on macOS', { tags: ['native/macos'] }, () => {
  let outside: string
  let server: ReturnType<typeof createServer>
  let hits = 0
  let port: number

  let manager: SandboxManager

  beforeAll(async () => {
    manager = new (await import('@cherrystudio/sandbox')).SandboxManager()
    outside = await mkdtemp(path.join(process.env.HOME!, '.cherry-durable-sandbox-'))
    await writeFile(path.join(outside, 'secret.txt'), 'c3a1-private-value')
    server = createServer((_, response) => {
      hits++
      response.end('reached')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server?.close()
    await manager?.dispose()
    if (outside) await rm(outside, { recursive: true, force: true })
  })

  beforeEach(() => {
    mocks.paths['sys.home'] = process.env.HOME!
    mocks.service.probe.mockImplementation((spec: SandboxSpec) => manager.probe(spec))
    mocks.service.start.mockImplementation(
      (spec: SandboxSpec & { channel: 'none' }, options?: { signal?: AbortSignal }) => manager.start(spec, options)
    )
    hits = 0
  })

  const run = async (sandbox: NonNullable<Awaited<ReturnType<typeof prepare>>>, args: object, cwd = workspace) => {
    const { api, env } = executionApi(undefined, cwd)
    try {
      return await sandbox
        .wrapBash(createBashTool())
        .execute(args as never, api, BACKGROUND_CONTEXT)
        .then(
          (result) => ({ ok: true, result }) as const,
          (error: Error) => ({ ok: false, error }) as const
        )
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT)
    }
  }
  const output = (outcome: Awaited<ReturnType<typeof run>>) =>
    outcome.ok ? String((outcome.result.structuredOutput as { output: string }).output) : outcome.error.message
  const exitCode = (outcome: Awaited<ReturnType<typeof run>>) =>
    outcome.ok ? (outcome.result.structuredOutput as { exitCode: number }).exitCode : undefined

  // Catches writes, reads or network access escaping the grants, or ordinary tools failing inside them (AC1).
  it('limits writes, reads and network while git and trusted binaries run', async () => {
    const sandbox = await prepare('/usr/bin:/bin:/usr/sbin:/sbin')
    expect(sandbox).toBeDefined()
    try {
      expect(exitCode(await run(sandbox!, { command: 'echo inside > granted.txt' }))).toBe(0)
      expect(await readFile(path.join(workspace, 'granted.txt'), 'utf8')).toBe('inside\n')
      expect(exitCode(await run(sandbox!, { command: `echo agent > "${path.join(agentData, 'note.txt')}"` }))).toBe(0)
      expect(exitCode(await run(sandbox!, { command: 'echo temp > "$TMPDIR/scratch.txt"' }))).toBe(0)

      expect(
        exitCode(await run(sandbox!, { command: `echo escaped > "${path.join(outside, 'written.txt')}"` }))
      ).not.toBe(0)
      expect(existsSync(path.join(outside, 'written.txt'))).toBe(false)
      const read = await run(sandbox!, { command: `cat "${path.join(outside, 'secret.txt')}"` })
      expect(exitCode(read)).not.toBe(0)
      expect(output(read)).not.toContain('c3a1-private-value')

      expect(exitCode(await run(sandbox!, { command: `curl -sS --max-time 5 http://127.0.0.1:${port}/` }))).not.toBe(0)
      expect(exitCode(await run(sandbox!, { command: 'curl -sS --max-time 5 http://example.com/' }))).not.toBe(0)
      expect(hits).toBe(0)

      const git = await run(sandbox!, { command: 'git --version' })
      expect(exitCode(git)).toBe(0)
      expect(output(git)).toContain('git version')
    } finally {
      await sandbox?.close()
    }
  }, 60_000)

  // Catches the home read rule differing from Claude Code's, or git and home PATH binaries failing under it.
  it('reads under home only the granted paths and runs git and a home PATH binary, and an escape reads the rest', async () => {
    const homeRoot = path.join(outside, 'session')
    for (const dir of ['work', 'data', 'logs', 'bin']) await mkdir(path.join(homeRoot, dir), { recursive: true })
    await writeFile(path.join(homeRoot, 'work', 'file.txt'), 'WORK_CONTENT')
    await writeFile(path.join(homeRoot, 'data', 'file.txt'), 'DATA_CONTENT')
    await writeFile(path.join(homeRoot, 'logs', 'main.log'), 'LOG_CONTENT')
    await writeFile(path.join(homeRoot, 'bin', 'cherry-home-probe'), '#!/bin/sh\necho HOME_BIN_OK\n', { mode: 0o755 })
    mocks.paths['app.logs'] = path.join(homeRoot, 'logs')
    const sandbox = (await prepareDurableSandbox({
      overlay: {},
      sessionId: 'session',
      cwd: path.join(homeRoot, 'work'),
      agentDataPath: path.join(homeRoot, 'data'),
      shellEnv: { PATH: [path.join(homeRoot, 'bin'), '/usr/bin', '/bin'].join(':'), HOME: process.env.HOME! }
    }))!
    try {
      const reads = { SECRET: '../secret.txt', WORK: 'work/file.txt', DATA: 'data/file.txt', LOG: 'logs/main.log' }
      const command = [
        'git init -q',
        ...Object.entries(reads).map(([name, file]) => `cat '${path.join(homeRoot, file)}' && echo ${name}_READ_OK`),
        'git --version && echo GIT_VERSION_OK',
        'git status && echo GIT_STATUS_OK',
        'cherry-home-probe'
      ].join('; ')
      const text = output(await run(sandbox, { command }, path.join(homeRoot, 'work')))

      expect(text).not.toContain('c3a1-private-value')
      expect(text).not.toContain('SECRET_READ_OK')
      for (const marker of [
        'WORK_READ_OK',
        'DATA_READ_OK',
        'LOG_READ_OK',
        'GIT_VERSION_OK',
        'GIT_STATUS_OK',
        'HOME_BIN_OK'
      ]) {
        expect(text).toContain(marker)
      }

      const escaped = await run(sandbox, {
        command: `cat "${path.join(outside, 'secret.txt')}"`,
        dangerouslyDisableSandbox: true
      })
      expect(output(escaped)).toContain('c3a1-private-value')
    } finally {
      await sandbox.close()
    }
  }, 60_000)

  // Catches an approved escape still being contained (AC2).
  it('runs an escape on the host', async () => {
    const sandbox = (await prepare('/usr/bin:/bin'))!
    try {
      const escaped = await run(sandbox, {
        command: `curl -sS --max-time 5 http://127.0.0.1:${port}/`,
        dangerouslyDisableSandbox: true
      })
      expect(output(escaped)).toContain('reached')
      expect(hits).toBe(1)
    } finally {
      await sandbox.close()
    }
  }, 30_000)

  // Catches a hung command outliving its timeout, or output held back until exit (AC5).
  // Catches the real backend's output skipping the full-output file (spill) or a secret reaching the command.
  it('spills long real output and keeps login secrets out of the command', async () => {
    const sandbox = (await prepare('/usr/bin:/bin'))!
    try {
      const long = await run(sandbox, { command: 'seq 1 5000' })
      const full = long.ok ? (long.result.structuredOutput as { fullOutputPath?: string }).fullOutputPath : undefined
      expect(full).toBeDefined()
      expect((await readFile(full!, 'utf8')).startsWith('1\n2\n3\n')).toBe(true)
      await rm(path.dirname(full!), { recursive: true, force: true })

      const env = await run(sandbox, { command: 'env' })
      expect(output(env)).not.toContain('ghp_sentinel')
      expect(output(env)).toContain('LC_ALL=en_US.UTF-8')
    } finally {
      await sandbox.close()
    }
  }, 30_000)

  it('stops a command at its timeout and streams output before it exits', async () => {
    const sandbox = (await prepare('/usr/bin:/bin'))!
    const early = Promise.withResolvers<void>()
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT)
    const { api, env } = executionApi((text) => {
      if (text.includes('ready')) early.resolve()
    })
    try {
      let settled = false
      const streaming = sandbox
        .wrapBash(createBashTool())
        .execute({ command: 'echo ready; sleep 2; echo done' }, api, context)
        .finally(() => {
          settled = true
        })
      await early.promise
      expect(settled).toBe(false)
      await expect(streaming).resolves.toMatchObject({ structuredOutput: { exitCode: 0 } })

      const started = Date.now()
      await expect(
        sandbox.wrapBash(createBashTool()).execute({ command: 'sleep 600', timeout: 1 }, api, context)
      ).rejects.toThrow('timed out after 1 seconds')
      expect(Date.now() - started).toBeLessThan(20_000)
    } finally {
      cancel()
      await env.cleanup(BACKGROUND_CONTEXT)
      await sandbox.close()
    }
  }, 60_000)

  // Catches a binary planted in the workspace, or on an empty or relative PATH entry, being granted or run (AC6).
  it('never runs a binary the workspace provides under a PATH name', async () => {
    const marker = path.join(root, 'planted-ran')
    for (const directory of [path.join(workspace, 'bin'), path.join(workspace, 'tools'), workspace]) {
      await mkdir(directory, { recursive: true })
      const script = path.join(directory, 'git')
      await writeFile(script, `#!/bin/sh\ntouch "${marker}"\necho planted\n`)
      await chmod(script, 0o755)
    }
    const sandbox = (await prepare([path.join(workspace, 'bin'), '', 'tools', '.', '/usr/bin', '/bin'].join(':')))!
    try {
      const git = await run(sandbox, { command: 'git --version' })
      expect(output(git)).toContain('git version')
      expect(output(git)).not.toContain('planted')
      expect(existsSync(marker)).toBe(false)
    } finally {
      await sandbox.close()
    }
  }, 30_000)
})
