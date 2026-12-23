import { execFileSync } from 'node:child_process'
import {
  closeSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

import { runCli, type CliResult } from '../cliDriver.js'

let fixtureRoot: string
let executable: string
let fixtureArgs: string[] = []
let root: string
let allowed: string
let input: string

beforeAll(() => {
  fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-cli-fixture-')))
  executable = join(fixtureRoot, 'file-access')
  if (process.platform === 'darwin') {
    execFileSync(
      '/usr/bin/xcrun',
      [
        'clang',
        '-std=c11',
        '-Wall',
        '-Wextra',
        '-Werror',
        fileURLToPath(new URL('../fixtures/fileAccess.c', import.meta.url)),
        '-o',
        executable
      ],
      { timeout: 10000 }
    )
  } else if (process.platform === 'linux') {
    execFileSync(
      'cc',
      [
        '-std=c11',
        '-Wall',
        '-Wextra',
        '-Werror',
        fileURLToPath(new URL('../fixtures/fileAccess.c', import.meta.url)),
        '-o',
        executable
      ],
      { timeout: 10000 }
    )
  } else if (process.platform === 'win32') {
    executable = realpathSync(process.execPath)
    fixtureArgs = [
      '--input-type=module',
      '-e',
      readFileSync(fileURLToPath(new URL('../fixtures/fileAccess.mjs', import.meta.url)), 'utf8'),
      '--'
    ]
  }
})
afterAll(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
})
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-cli-acceptance-')))
  allowed = join(root, 'allowed')
  mkdirSync(allowed)
  input = join(allowed, 'input')
  writeFileSync(input, 'permitted content\n')
})
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

async function requireReady(options: string[], operation: string[]) {
  if (!['darwin', 'win32', 'linux'].includes(process.platform))
    throw new Error(
      `ACCEPTANCE_BLOCKED: this runtime fixture requires macOS, Windows or Linux, got ${process.platform}`
    )
  const args = [...options, '--timeout-ms', '2000', '--', executable, ...fixtureArgs, ...operation]
  const probe = await runCli(['probe', ...args])
  if (probe.code !== 0)
    throw new Error(`ACCEPTANCE_BLOCKED: CLI backend is not ready.\n${probe.stdout}\n${probe.stderr}`)
  expect(JSON.parse(probe.stdout).status).toBe('ready')
  return args
}

function expectCompleted(result: CliResult, exitCode: number) {
  expect(result.signal).toBeNull()
  expect(result.code).toBe(exitCode)
  const report = JSON.parse(result.stderr.trim().split('\n').at(-1)!)
  expect(report.completion).toMatchObject({
    reason: 'exited',
    target: { status: 'exited', exitCode },
    tree: 'unverified',
    cleanup: 'complete',
    issues: []
  })
}

it('reads an authorized file through CLI -> manager -> native backend', async () => {
  const args = await requireReady(['--read', allowed], ['read', input])
  const result = await runCli(['run', ...args])
  expectCompleted(result, 0)
  expect(result.stdout).toBe('permitted content\n')
})

it('writes the original authorized file and makes the change visible to an existing host descriptor', async () => {
  const args = await requireReady(['--write', allowed], ['write', input, 'updated by sandbox\n'])
  const original = statSync(input)
  const descriptor = openSync(input, 'r')
  try {
    const result = await runCli(['run', ...args])
    expectCompleted(result, 0)
    expect(readFileSync(descriptor, 'utf8')).toBe('updated by sandbox\n')
    expect(readFileSync(input, 'utf8')).toBe('updated by sandbox\n')
    expect(statSync(input).ino).toBe(original.ino)
  } finally {
    closeSync(descriptor)
  }
})

it('denies an outside read after the same executable successfully reads inside its grant', async () => {
  const outside = join(root, 'outside')
  writeFileSync(outside, 'private fixture\n')
  const args = await requireReady(['--read', allowed], ['read', input])
  const control = await runCli(['run', ...args])
  expectCompleted(control, 0)
  expect(control.stdout).toBe('permitted content\n')
  const denied = await runCli(['run', ...(await requireReady(['--read', allowed], ['read', outside]))])
  expectCompleted(denied, 77)
  expect(denied.stdout).toBe('PERMISSION_DENIED\n')
  expect(readFileSync(outside, 'utf8')).toBe('private fixture\n')
})

it('protects read-only grants and host files outside the grant', async () => {
  const outside = join(root, 'outside')
  writeFileSync(outside, 'private fixture\n')
  const attempts = []
  for (const path of [input, outside]) {
    const result = await runCli(['run', ...(await requireReady(['--read', allowed], ['write', path, 'forbidden']))])
    attempts.push({
      path: path === input ? 'read-only grant' : 'outside grant',
      code: result.code,
      stdout: result.stdout,
      original: readFileSync(path, 'utf8')
    })
  }
  expect(attempts[0]).toEqual({
    path: 'read-only grant',
    code: 77,
    stdout: 'PERMISSION_DENIED\n',
    original: 'permitted content\n'
  })
  const outsideOutcomes = [
    { path: 'outside grant', code: 77, stdout: 'PERMISSION_DENIED\n', original: 'private fixture\n' }
  ]
  if (process.platform === 'linux')
    outsideOutcomes.push({ path: 'outside grant', code: 0, stdout: '', original: 'private fixture\n' })
  expect(outsideOutcomes).toContainEqual(attempts[1])
})

// oxlint-disable-next-line native-platform/explicit-tags -- The Sandbox suite has a dedicated test entry point.
it.skipIf(process.platform === 'win32')('honors explicit read and write denials inside a writable parent', async () => {
  const readDenied = await runCli([
    'run',
    ...(await requireReady(['--write', allowed, '--deny-read', input], ['read', input]))
  ])
  if (process.platform === 'linux' && readDenied.code === 0) {
    expectCompleted(readDenied, 0)
    expect(readDenied.stdout).toBe('')
  } else {
    expectCompleted(readDenied, 77)
    expect(readDenied.stdout).toBe('PERMISSION_DENIED\n')
  }
  const writeDenied = await runCli([
    'run',
    ...(await requireReady(['--write', allowed, '--deny-write', input], ['write', input, 'forbidden']))
  ])
  expectCompleted(writeDenied, 77)
  const readAllowed = await runCli([
    'run',
    ...(await requireReady(['--write', allowed, '--deny-write', input], ['read', input]))
  ])
  expectCompleted(readAllowed, 0)
  expect(readAllowed.stdout).toBe('permitted content\n')
})

// oxlint-disable-next-line native-platform/explicit-tags -- The Sandbox suite has a dedicated test entry point.
it.skipIf(process.platform !== 'win32')(
  'refuses unsupported Windows deny overrides without executing the target',
  async () => {
    for (const flag of ['--deny-read', '--deny-write']) {
      const args = ['--write', allowed, flag, input, '--', executable, ...fixtureArgs, 'write', input, 'forbidden']
      const probe = await runCli(['probe', ...args])
      expect(probe.code).toBe(125)
      expect(JSON.parse(probe.stdout).status).toBe('unavailable')
      const result = await runCli(['run', ...args])
      expect(result.code).toBe(125)
      expect(JSON.parse(result.stderr).completion).toMatchObject({
        target: { status: 'not-started' },
        issues: [{ code: 'POLICY_UNSUPPORTED' }]
      })
      expect(readFileSync(input, 'utf8')).toBe('permitted content\n')
    }
  }
)
