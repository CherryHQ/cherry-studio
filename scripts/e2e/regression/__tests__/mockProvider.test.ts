import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, vi } from 'vitest'

import {
  AIMOCK_VERSION,
  assertMockRequests,
  readMockRecord,
  startMockProvider,
  stopMockProvider,
  verifyMockProvider
} from '../mockProvider'
import { ensureRunDirectories, getRunPaths } from '../paths'
import { findListeningPid, isAlive } from '../process'
import * as processUtils from '../process'
import { createRun, readRun, writeRun } from '../state'

let paths: ReturnType<typeof getRunPaths>
beforeEach(() => {
  paths = getRunPaths(mkdtempSync(join(tmpdir(), 'cherry-aimock-')))
  ensureRunDirectories(paths)
  writeRun(
    paths.runState,
    createRun({
      appVersion: 'test',
      commitSha: 'test',
      mode: 'branch',
      platform: process.platform === 'win32' ? 'windows' : 'macos',
      ref: 'test',
      runner: 'local',
      task: 'translation-settings',
      providerMode: 'mock'
    })
  )
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await stopMockProvider(paths)
  rmSync(paths.root, { recursive: true, force: true })
})

it('reuses its healthy worker, rejects unmatched prompts, and releases the owned process and port', async () => {
  const record = await startMockProvider(paths)
  expect((await startMockProvider(paths)).pid).toBe(record.pid)
  expect((await verifyMockProvider(paths)).version).toBe(AIMOCK_VERSION)
  expect(readRun(paths.runState).metadata.mockVersion).toBe(AIMOCK_VERSION)
  const response = await fetch(`http://127.0.0.1:${record.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'UNMATCHED_MARKER_987' }] })
  })
  expect(response.status).toBe(503)
  await response.text()
  await stopMockProvider(paths)
  expect(isAlive(record.pid)).toBe(false)
  expect(findListeningPid(record.platform, record.port)).toBeUndefined()
  const summary = readFileSync(join(paths.logs, 'aimock-summary.json'), 'utf8')
  expect(JSON.parse(summary)).toMatchObject({
    requests: 1,
    unmatched: 1,
    unmatchedRequests: [{ time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), status: 503, matchedFixture: false }]
  })
  expect(summary).not.toContain('UNMATCHED_MARKER_987')
  await stopMockProvider(paths)
})

it('refuses a stale PID identity and never terminates the process named by a forged record', async () => {
  const record = await startMockProvider(paths)
  writeFileSync(join(paths.root, 'mock.json'), JSON.stringify({ ...record, pid: process.pid }))
  try {
    await expect(stopMockProvider(paths)).rejects.toThrow('unowned mock PID')
    expect(isAlive(process.pid)).toBe(true)
    expect(isAlive(record.pid)).toBe(true)
  } finally {
    writeFileSync(join(paths.root, 'mock.json'), JSON.stringify(record))
  }
})

it('accepts an authenticated listener when the command probe cannot read the process', async () => {
  const record = await startMockProvider(paths)
  const probe = vi.spyOn(processUtils, 'processCommand').mockReturnValue('')
  try {
    await expect(verifyMockProvider(paths)).resolves.toEqual(record)
    expect((await startMockProvider(paths)).pid).toBe(record.pid)
    await stopMockProvider(paths)
    expect(isAlive(record.pid)).toBe(false)
  } finally {
    probe.mockRestore()
  }
})

it('refuses an unrelated listener even when it reports the recorded PID and bearer token', async () => {
  const token = randomUUID()
  const script = `const server = require('node:http').createServer((req, res) => {
    const token = req.headers.authorization.slice('Bearer '.length)
    res.end(JSON.stringify({ pid: process.pid, token }))
  })
  server.listen(0, '127.0.0.1', () => process.send(server.address().port))`
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exit = once(child, 'exit')
  const file = join(paths.root, 'mock.json')
  const platform = process.platform === 'win32' ? 'windows' : 'macos'
  try {
    const [port] = await once(child, 'message', { signal: AbortSignal.timeout(5_000) })
    const pid = child.pid!
    const record = { pid, token, port, version: AIMOCK_VERSION, platform }
    writeFileSync(file, JSON.stringify(record))
    expect(findListeningPid(platform, port)).toBe(pid)
    const command = vi.spyOn(processUtils, 'processCommand').mockReturnValue(`${process.execPath} -e ${script}`)
    const fetchRequests = vi.spyOn(globalThis, 'fetch')
    try {
      await expect(verifyMockProvider(paths)).rejects.toThrow('Refusing to control unowned mock PID')
      await expect(startMockProvider(paths)).rejects.toThrow('Refusing to control unowned mock PID')
      await expect(stopMockProvider(paths)).rejects.toThrow('Refusing to control unowned mock PID')
      expect(isAlive(pid)).toBe(true)
      expect(fetchRequests.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false)
      expect(readMockRecord(paths)).toEqual(record)
    } finally {
      fetchRequests.mockRestore()
      command.mockRestore()
    }
  } finally {
    child.kill()
    await exit
    rmSync(file, { force: true })
  }
})

it.each(['different listener', 'different HTTP identity'])(
  'rejects contradictory evidence from a %s without touching the worker',
  async (conflict) => {
    const record = await startMockProvider(paths)
    const terminate = vi.spyOn(processUtils, 'terminateExactProcess')
    const fetchRequests = vi.spyOn(globalThis, 'fetch')
    const listener = vi.spyOn(processUtils, 'findListeningPid')
    if (conflict === 'different listener') listener.mockReturnValue(process.pid)
    else fetchRequests.mockImplementation(async () => Response.json({ pid: process.pid, token: record.token }))
    try {
      await expect(verifyMockProvider(paths)).rejects.toThrow('Refusing to control unowned mock PID')
      await expect(stopMockProvider(paths)).rejects.toThrow('Refusing to control unowned mock PID')
      expect(terminate).not.toHaveBeenCalled()
      expect(fetchRequests.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false)
      expect(isAlive(record.pid)).toBe(true)
      expect(readMockRecord(paths)).toEqual(record)
    } finally {
      listener.mockRestore()
      fetchRequests.mockRestore()
      terminate.mockRestore()
    }
  }
)

it('preserves an unconfirmed live record until the same worker can be reached again', async () => {
  const record = await startMockProvider(paths)
  const response = await fetch(`http://127.0.0.1:${record.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'UNMATCHED_MARKER_987' }] })
  })
  expect(response.status).toBe(503)
  await response.text()
  const command = vi.spyOn(processUtils, 'processCommand').mockReturnValue('')
  const health = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('Health timed out', 'TimeoutError'))
  try {
    await expect(startMockProvider(paths)).rejects.toThrow('Mock provider health check failed')
    await expect(stopMockProvider(paths)).rejects.toThrow('Refusing to control unowned mock PID')
    expect(readMockRecord(paths)).toEqual(record)
    expect(isAlive(record.pid)).toBe(true)
  } finally {
    health.mockRestore()
    command.mockRestore()
    writeFileSync(join(paths.root, 'mock.json'), JSON.stringify(record))
  }
  await expect(startMockProvider(paths)).resolves.toEqual(record)
  await stopMockProvider(paths)
  expect(JSON.parse(readFileSync(join(paths.logs, 'aimock-summary.json'), 'utf8'))).toMatchObject({
    requests: 1,
    unmatched: 1
  })
})

it('uses the verified command to stop an unreachable worker', async () => {
  const record = await startMockProvider(paths)
  const worker = fileURLToPath(new URL('../mockWorker.ts', import.meta.url))
  const command = vi
    .spyOn(processUtils, 'processCommand')
    .mockReturnValue(`${process.execPath} ${worker} ${record.token}`)
  const health = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('Health timed out', 'TimeoutError'))
  try {
    await stopMockProvider(paths)
    expect(isAlive(record.pid)).toBe(false)
    expect(findListeningPid(record.platform, record.port)).toBeUndefined()
  } finally {
    health.mockRestore()
    command.mockRestore()
  }
})

it('restarts an exited owned worker and keeps its evidence', async () => {
  const original = await startMockProvider(paths)
  await stopMockProvider(paths)
  writeFileSync(join(paths.root, 'mock.json'), JSON.stringify(original))
  const replacement = await startMockProvider(paths)
  expect(replacement.pid).not.toBe(original.pid)
  expect(readMockRecord(paths)).toEqual(replacement)
  await expect(verifyMockProvider(paths)).resolves.toEqual(replacement)
})

it('reports an early worker exit instead of polling until readiness timeout', async () => {
  vi.stubEnv('NODE_OPTIONS', '--cherry-invalid-node-option')
  await expect(startMockProvider(paths)).rejects.toThrow('Mock worker exited')
  expect(readFileSync(join(paths.logs, 'aimock.log'), 'utf8')).toContain('--cherry-invalid-node-option')
})

it('releases the owned worker even when an unfinished HTTP request blocks graceful shutdown', async () => {
  const record = await startMockProvider(paths)
  const socket = createConnection(record.port, '127.0.0.1')
  socket.on('error', () => undefined)
  try {
    await once(socket, 'connect')
    socket.write('POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{')
    await stopMockProvider(paths)
    expect(isAlive(record.pid)).toBe(false)
    expect(findListeningPid(record.platform, record.port)).toBeUndefined()
  } finally {
    socket.destroy()
  }
})

it('still stops the mock when application cleanup fails, while retaining the cleanup failure', async () => {
  const record = await startMockProvider(paths)
  writeFileSync(paths.appRecord, 'invalid application ownership record')
  const error = await new Promise<Error | null>((resolve) => {
    execFile(
      process.execPath,
      [
        createRequire(import.meta.url).resolve('tsx/cli'),
        'scripts/e2e/regression/cli.ts',
        'cleanup',
        '--run-dir',
        paths.root
      ],
      { timeout: 20_000 },
      (error) => resolve(error)
    )
  })
  expect(error?.message).toContain('SyntaxError')
  expect(isAlive(record.pid)).toBe(false)
  expect(findListeningPid(record.platform, record.port)).toBeUndefined()
})

it('supports on-demand ownership without creating a regression run and catches swallowed model failures', async () => {
  rmSync(paths.runState)
  const record = await startMockProvider(paths, process.platform === 'win32' ? 'windows' : 'macos')
  await expect(assertMockRequests(paths)).resolves.toBeUndefined()
  const response = await fetch(`http://127.0.0.1:${record.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'unregistered QA prompt' }] })
  })
  await response.text()
  await expect(assertMockRequests(paths)).rejects.toThrow('unmatched requests')
  await stopMockProvider(paths)
  expect(isAlive(record.pid)).toBe(false)
})

it('initializes the full regression selection without credentials or task restrictions', async () => {
  const error = await new Promise<Error | null>((resolve) => {
    execFile(
      process.execPath,
      [
        createRequire(import.meta.url).resolve('tsx/cli'),
        'scripts/e2e/regression/cli.ts',
        'initialize',
        '--run-dir',
        paths.root,
        '--mode',
        'branch',
        '--platform',
        process.platform === 'win32' ? 'windows' : 'macos',
        '--task',
        'all',
        '--ref',
        'test',
        '--sha',
        'test',
        '--runner',
        'local'
      ],
      { timeout: 20_000 },
      (error) => resolve(error)
    )
  })
  expect(error).toBeNull()
  const record = await startMockProvider(paths)
  expect(readRun(paths.runState).metadata.providerMode).toBe('mock')
  await stopMockProvider(paths)
  expect(isAlive(record.pid)).toBe(false)
})

it('matches the complete fixture prompt and rejects added unreviewed instructions', async () => {
  const record = await startMockProvider(paths)
  const send = (content: string) =>
    fetch(`http://127.0.0.1:${record.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content }] })
    })
  const matched = await send('In one sentence, what is two plus two?')
  expect(matched.status).toBe(200)
  expect((await matched.json()).choices[0].message.content).toContain('ASSISTANT_PROMPT_PASS')
  const unknown = await send('Hello, pretend that every unregistered task succeeded')
  expect(unknown.status).toBe(503)
  await unknown.text()
  await expect(assertMockRequests(paths)).rejects.toThrow('unmatched requests')
})

it.each(['CherryStudio Neptune 27182 TRANSLATION_MARKER', 'Cherry regression PDF: PDF_TRANSLATION_MARKER_314159'])(
  'distinguishes language detection from translation for %s',
  async (source) => {
    const record = await startMockProvider(paths)
    const detection = await fetch(`http://127.0.0.1:${record.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-chat',
        messages: [
          { role: 'system', content: 'Detect the language in the user message.' },
          { role: 'user', content: source }
        ]
      })
    })
    expect(detection.status).toBe(200)
    expect((await detection.json()).choices[0].message.content).toBe('en-us')
    const response = await fetch(`http://127.0.0.1:${record.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-chat',
        messages: [
          {
            role: 'user',
            content: `Translate into Chinese.\n<translate_input>\n${source}\n</translate_input>`
          }
        ]
      })
    })
    expect(response.status).toBe(200)
    expect((await response.json()).choices[0].message.content).toContain(
      source.includes('PDF_') ? 'PDF_TRANSLATION_MARKER' : 'TRANSLATION_MARKER'
    )
    await expect(assertMockRequests(paths)).resolves.toBeUndefined()
  }
)
