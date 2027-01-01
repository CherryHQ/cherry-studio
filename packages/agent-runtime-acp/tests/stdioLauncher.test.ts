import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import type { LaunchSpec, SpawnStdio, StdioProcess } from '@cherrystudio/agent-runtime/stdio'

import { launchAcpStdio } from '../src/stdioLauncher'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const LAUNCH: LaunchSpec = { executable: 'agent', args: [], cwd: '/tmp', env: {} }

function launchWithStderr() {
  const stderr = new PassThrough()
  const process: StdioProcess = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr,
    closed: new Promise<never>(() => {}),
    closeAndJoin: async () => {}
  }
  const spawn: SpawnStdio = () => process
  const client = { signal: new AbortController().signal, close: () => {} }
  const launcher = launchAcpStdio(
    LAUNCH,
    spawn,
    () => client,
    () => {}
  )
  return { launcher, stderr }
}

async function feed(stream: PassThrough, text: string) {
  stream.write(text)
  await new Promise<void>((resolve) => setImmediate(resolve))
}

describe('launchAcpStdio stderr tail', () => {
  it('keeps a surrogate pair intact when the 4000-char tail boundary cuts it', async () => {
    const { launcher, stderr } = launchWithStderr()

    await feed(stderr, `${'a'.repeat(10)}😀${'b'.repeat(3_999)}`)

    expect(launcher.stderr).not.toMatch(LONE_SURROGATE)
    expect(launcher.stderr.length).toBeLessThanOrEqual(4_000)
    expect(launcher.stderr.endsWith('b'.repeat(3_999))).toBe(true)
  })

  it('keeps the complete tail window when the boundary falls between characters', async () => {
    const { launcher, stderr } = launchWithStderr()

    await feed(stderr, `${'a'.repeat(10)}😀${'b'.repeat(3_998)}`)

    expect(launcher.stderr).toBe(`😀${'b'.repeat(3_998)}`)
  })
})
