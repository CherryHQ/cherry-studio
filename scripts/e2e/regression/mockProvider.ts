import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import type { RunPaths } from './paths'
import { findListeningPid, isAlive, processCommand, terminateExactProcess, waitForExit } from './process'
import { readRun, updateRunMetadata, writeRun } from './state'
import type { Platform } from './types'

const require = createRequire(import.meta.url)
export const AIMOCK_VERSION: string = JSON.parse(
  readFileSync(join(dirname(require.resolve('@copilotkit/aimock')), '..', 'package.json'), 'utf8')
).version
const worker = fileURLToPath(new URL('./mockWorker.ts', import.meta.url))
export interface MockRecord {
  pid: number
  token: string
  port: number
  version: string
  platform: Platform
}

export function readMockRecord(paths: RunPaths): MockRecord {
  return JSON.parse(readFileSync(join(paths.root, 'mock.json'), 'utf8'))
}

interface MockIdentity {
  pid: number
  token: string
}

/** Identity the worker itself reports; undefined when it is unreachable or rejects our token. */
async function fetchMockIdentity(record: MockRecord): Promise<MockIdentity | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${record.port}/__cherry_mock`, {
      headers: { Authorization: `Bearer ${record.token}` },
      signal: AbortSignal.timeout(2_000)
    })
    if (!response.ok) return undefined
    return (await response.json()) as MockIdentity
  } catch {
    return undefined
  }
}

function identityMatches(record: MockRecord, identity: MockIdentity | undefined): boolean {
  return identity?.pid === record.pid && identity?.token === record.token
}

/** The worker's own answer proves ownership; the command probe is the fallback when it cannot be reached. */
function commandMatches(record: MockRecord): boolean {
  // An empty command line means the probe could not read the process, so it neither proves nor disproves ownership.
  const command = processCommand(record.pid, record.platform)
  return command.includes(worker) && command.includes(record.token)
}

/** Ownership is only ever asserted positively: an unreadable command line proves nothing on its own. */
function ownsMock(record: MockRecord, identity: MockIdentity | undefined): boolean {
  // The mock worker is always a separate process; a record naming the current process is never ours to control.
  if (record.pid === process.pid) return false
  return identityMatches(record, identity) || commandMatches(record)
}

async function assertWorker(record: MockRecord, identity?: MockIdentity): Promise<void> {
  const resolved = identity ?? (await fetchMockIdentity(record))
  if (ownsMock(record, resolved)) return
  throw new Error(`Refusing to control unowned mock PID ${record.pid}`)
}

async function verifyRecord(record: MockRecord, identity?: MockIdentity): Promise<MockRecord> {
  const resolved = identity ?? (await fetchMockIdentity(record))
  await assertWorker(record, resolved)
  // A confirmed identity already proves the recorded port is served by this worker, so the OS listener probe is only
  // needed when the worker cannot be reached.
  if (
    record.version !== AIMOCK_VERSION ||
    (!identityMatches(record, resolved) && findListeningPid(record.platform, record.port) !== record.pid)
  ) {
    throw new Error('Mock provider version or listener does not match its ownership record')
  }
  if (!resolved) throw new Error('Mock provider health check failed')
  if (!identityMatches(record, resolved)) throw new Error('Mock provider identity mismatch')
  return record
}

export async function verifyMockProvider(paths: RunPaths): Promise<MockRecord> {
  return verifyRecord(readMockRecord(paths))
}

export async function startMockProvider(paths: RunPaths, platform?: Platform): Promise<MockRecord> {
  const run = existsSync(paths.runState) ? readRun(paths.runState) : undefined
  platform ??= run?.metadata.platform
  if (!platform) throw new Error('Mock provider platform is required')
  if (existsSync(join(paths.root, 'mock.json'))) {
    const previous = readMockRecord(paths)
    if (isAlive(previous.pid)) {
      const identity = await fetchMockIdentity(previous)
      if (ownsMock(previous, identity)) {
        const record = await verifyRecord(previous, identity)
        if (run) writeRun(paths.runState, updateRunMetadata(run, { mockVersion: record.version }))
        return record
      }
    }
    // A dead or unconfirmed record is stale: drop it and start a fresh worker without touching the named process.
    rmSync(join(paths.root, 'mock.json'), { force: true })
  }
  const token = randomUUID()
  const log = openSync(join(paths.logs, 'aimock.log'), 'a', 0o600)
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(require.resolve('tsx')).href, worker, paths.root, token, platform],
    {
      detached: true,
      stdio: ['ignore', log, log]
    }
  )
  closeSync(log)
  let spawnError: Error | undefined
  child.on('error', (error) => {
    spawnError = error
  })
  child.unref()
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError) throw spawnError
      if (child.exitCode !== null || child.signalCode) throw new Error(`Mock worker exited; see aimock.log`)
      if (existsSync(join(paths.root, 'mock.json'))) {
        const record = await verifyMockProvider(paths)
        if (run) writeRun(paths.runState, updateRunMetadata(readRun(paths.runState), { mockVersion: record.version }))
        return record
      }
      await setTimeout(100)
    }
    throw new Error('Mock provider startup timed out; see aimock.log')
  } catch (error) {
    // The spawn handle owns child.pid until the child reports an exit, which the command probe cannot confirm reliably.
    if (child.pid && child.exitCode === null && child.signalCode === null && isAlive(child.pid)) {
      terminateExactProcess(child.pid, platform)
    }
    throw error
  }
}

export async function stopMockProvider(paths: RunPaths): Promise<void> {
  const file = join(paths.root, 'mock.json')
  if (!existsSync(file)) return
  const record = readMockRecord(paths)
  if (isAlive(record.pid)) {
    await assertWorker(record)
    if (findListeningPid(record.platform, record.port) === record.pid) {
      await fetch(`http://127.0.0.1:${record.port}/__cherry_mock`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${record.token}` },
        signal: AbortSignal.timeout(2_000)
      }).catch(() => undefined)
    } else {
      terminateExactProcess(record.pid, record.platform)
    }
    if (!(await waitForExit(record.pid, 5_000))) {
      await assertWorker(record)
      if (record.platform === 'windows') terminateExactProcess(record.pid, record.platform)
      else process.kill(record.pid, 'SIGKILL')
      if (!(await waitForExit(record.pid))) throw new Error(`Mock PID ${record.pid} did not stop`)
    }
  }
  rmSync(file, { force: true })
}

export async function assertMockRequests(paths: RunPaths): Promise<void> {
  const record = await verifyMockProvider(paths)
  const response = await fetch(`http://127.0.0.1:${record.port}/__cherry_mock`, {
    headers: { Authorization: `Bearer ${record.token}` },
    signal: AbortSignal.timeout(2_000)
  })
  const summary = await response.json()
  if (summary.unmatched > 0) throw new Error(`Mock provider received ${summary.unmatched} unmatched requests`)
}
