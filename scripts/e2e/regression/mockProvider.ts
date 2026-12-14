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

type MockHealth = 'unavailable' | 'mismatch' | 'verified'

async function checkMockHealth(record: MockRecord): Promise<MockHealth> {
  try {
    const response = await fetch(`http://127.0.0.1:${record.port}/__cherry_mock`, {
      headers: { Authorization: `Bearer ${record.token}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(2_000)
    })
    if (!response.ok) return 'mismatch'
    const identity = (await response.json()) as Pick<MockRecord, 'pid' | 'token'> | null
    return identity?.pid === record.pid && identity.token === record.token ? 'verified' : 'mismatch'
  } catch (error) {
    return error instanceof SyntaxError ? 'mismatch' : 'unavailable'
  }
}

async function inspectWorker(record: MockRecord) {
  const unowned = `Refusing to control unowned mock PID ${record.pid}`
  if (record.pid === process.pid) throw new Error(unowned)
  const health = await checkMockHealth(record)
  const command = processCommand(record.pid, record.platform)
  const commandVerified = command.includes(worker) && command.includes(record.token)
  const listener = findListeningPid(record.platform, record.port)
  if (command && !commandVerified) throw new Error(`${unowned}: worker command differs`)
  if (listener !== undefined && listener !== record.pid)
    throw new Error(`${unowned}: listener belongs to PID ${listener}`)
  if (health === 'mismatch') throw new Error(`${unowned}: HTTP identity mismatch`)
  return { commandVerified, health, listening: listener === record.pid }
}

async function verifyRecord(record: MockRecord): Promise<MockRecord> {
  const { health, listening } = await inspectWorker(record)
  if (health !== 'verified') throw new Error('Mock provider health check failed')
  if (record.version !== AIMOCK_VERSION || !listening) {
    throw new Error('Mock provider version or listener does not match its ownership record')
  }
  return record
}

async function canGracefullyStop(record: MockRecord): Promise<boolean> {
  const { commandVerified, health, listening } = await inspectWorker(record)
  const authenticatedListener = health === 'verified' && listening
  if (!commandVerified && !authenticatedListener) {
    throw new Error(`Refusing to control unowned mock PID ${record.pid}: ownership could not be verified`)
  }
  return authenticatedListener
}

export async function verifyMockProvider(paths: RunPaths): Promise<MockRecord> {
  return verifyRecord(readMockRecord(paths))
}

export async function startMockProvider(paths: RunPaths, platform?: Platform): Promise<MockRecord> {
  const run = existsSync(paths.runState) ? readRun(paths.runState) : undefined
  platform ??= run?.metadata.platform
  if (!platform) throw new Error('Mock provider platform is required')
  const file = join(paths.root, 'mock.json')
  if (existsSync(file)) {
    const previous = readMockRecord(paths)
    if (isAlive(previous.pid)) {
      // Keep the record so a later attempt can verify ownership and collect the worker's journal.
      const record = await verifyRecord(previous)
      if (run) writeRun(paths.runState, updateRunMetadata(run, { mockVersion: record.version }))
      return record
    }
    rmSync(file, { force: true })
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
      if (existsSync(file)) {
        const record = await verifyMockProvider(paths)
        if (run) writeRun(paths.runState, updateRunMetadata(readRun(paths.runState), { mockVersion: record.version }))
        return record
      }
      await setTimeout(100)
    }
    throw new Error('Mock provider startup timed out; see aimock.log')
  } catch (error) {
    // Once the worker publishes its record, leave it for cleanup to verify independently.
    if (!existsSync(file) && child.pid && child.exitCode === null && child.signalCode === null && isAlive(child.pid)) {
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
    if (await canGracefullyStop(record)) {
      await fetch(`http://127.0.0.1:${record.port}/__cherry_mock`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${record.token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(2_000)
      }).catch(() => undefined)
    } else {
      terminateExactProcess(record.pid, record.platform)
    }
    if (!(await waitForExit(record.pid, 5_000))) {
      await canGracefullyStop(record)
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
