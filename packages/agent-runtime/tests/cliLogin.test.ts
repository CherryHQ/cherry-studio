import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { extractAuthPrompt, runCliLogin } from '../src/cliLogin'
import type { LaunchSpec, SpawnStdio, StdioProcess } from '../src/stdio'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const LAUNCH: LaunchSpec = { executable: 'cli', args: [], cwd: '/tmp', env: {} }

function startLogin() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let settle!: (outcome: Awaited<StdioProcess['closed']>) => void
  const closed = new Promise<Awaited<StdioProcess['closed']>>((resolve) => {
    settle = resolve
  })
  const spawn: SpawnStdio = () => ({
    stdin,
    stdout,
    stderr,
    closed,
    closeAndJoin: async () => {}
  })
  const run = runCliLogin(LAUNCH, spawn, new AbortController().signal, undefined, () => undefined)
  return { stdout, exit: (outcome: Awaited<StdioProcess['closed']>) => settle(outcome), run }
}

describe('extractAuthPrompt', () => {
  it('extracts ANSI-colored device URL and one-time verification code from OpenCode/Copilot output', () => {
    const raw =
      '\u001b[32m◇\u001b[0m  Authorization started\n' +
      '●  Enter code: \u001b[1mGZNF-ZXWC\u001b[0m\n' +
      '●  \u001b[4mhttps://opencode.ai/console/device?user_code=GZNF-ZXWC&client_id=opencode-cli\u001b[0m\n'

    expect(extractAuthPrompt(raw)).toEqual({
      url: 'https://opencode.ai/console/device?user_code=GZNF-ZXWC&client_id=opencode-cli',
      code: 'GZNF-ZXWC'
    })
  })

  it('extracts device URL and code from Kimi output without misparsing query params', () => {
    const raw =
      'Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=WS9Y-NZXG\n' +
      'If the browser did not open, paste the URL above and enter code: WS9Y-NZXG\n' +
      'Code expires in 1800s.\n'

    expect(extractAuthPrompt(raw)).toEqual({
      url: 'https://www.kimi.com/code/authorize_device?user_code=WS9Y-NZXG',
      code: 'WS9Y-NZXG'
    })
  })

  it('extracts OAuth URL without hallucinating a device code from URL query UUIDs', () => {
    const raw =
      "Browser didn't open? Use the url below to sign in:\n" +
      'https://claude.ai/oauth/authorize?code=true&state=a1b2c3d4-E5F6-4A7B-8C9D-e0f1a2b3c4d5.\n'

    expect(extractAuthPrompt(raw)).toEqual({
      url: 'https://claude.ai/oauth/authorize?code=true&state=a1b2c3d4-E5F6-4A7B-8C9D-e0f1a2b3c4d5'
    })
  })

  it('extracts standalone 4-4 device codes when preceded by a URL or prose', () => {
    const raw = 'Visit https://github.com/login/device and submit AB12-CD34 within 15 minutes.'
    expect(extractAuthPrompt(raw)).toEqual({
      url: 'https://github.com/login/device',
      code: 'AB12-CD34'
    })
  })
})

function flush() {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

describe('runCliLogin failure tail', () => {
  it('keeps a surrogate pair intact when the cached output boundary cuts it', async () => {
    const f = startLogin()
    const failure = f.run.then(
      () => {
        throw new Error('expected runCliLogin to reject')
      },
      (reason: unknown) => reason as Error
    )

    f.stdout.write(`${'a'.repeat(10)}😀${'b'.repeat(3_999)}`)
    await flush()
    f.exit({ kind: 'exited', code: 1, signal: null })

    const error = await failure
    expect(error.message).not.toMatch(LONE_SURROGATE)
    expect(error.message.endsWith('b'.repeat(3_999))).toBe(true)
  })

  it('keeps the cached output intact when the boundary falls between characters', async () => {
    const f = startLogin()
    const failure = f.run.then(
      () => {
        throw new Error('expected runCliLogin to reject')
      },
      (reason: unknown) => reason as Error
    )

    f.stdout.write(`${'a'.repeat(10)}😀${'b'.repeat(3_998)}`)
    await flush()
    f.exit({ kind: 'exited', code: 1, signal: null })

    const error = await failure
    expect(error.message).toBe(`😀${'b'.repeat(3_998)}`)
  })
})
