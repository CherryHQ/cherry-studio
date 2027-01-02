import { mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { NativeRequest } from '../src/contracts'
import { SystemSpeechNativeClient } from '../src/SystemSpeechNativeClient'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function helper(source: string) {
  const directory = await mkdtemp(join(tmpdir(), 'speech-client-'))
  directories.push(directory)
  const helperPath = join(directory, 'helper')
  const sourcePath = join(directory, 'scenario.cjs')
  await writeFile(sourcePath, `${source}\n`)
  // Keep the executable immutable: Linux can reject a newly written executable with ETXTBSY.
  await symlink(fileURLToPath(new URL('./fixtures/runScenario.cjs', import.meta.url)), helperPath)
  return { directory, helperPath, sourcePath }
}

function response(value: unknown): string {
  return `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(JSON.stringify(value))}))`
}

// oxlint-disable-next-line native-platform/explicit-tags -- These tests launch POSIX executable fixtures.
describe.skipIf(process.platform === 'win32')('SystemSpeechNativeClient with POSIX executable fixtures', () => {
  it('runs a writable scenario without executing its writable inode', async () => {
    const value = { operation: 'resolve_voice', result: { voice: null } }
    const setup = await helper(response({ ok: true, value }))
    const writer = await open(setup.sourcePath, 'r+')
    try {
      await expect(
        new SystemSpeechNativeClient(setup).request({ operation: 'resolve_voice', locale: 'zh-CN' })
      ).resolves.toEqual(value)
    } finally {
      await writer.close()
    }
  })

  it.each([null, { id: 'native.default', name: 'Default', locale: 'zh-CN', quality: 1 }])(
    'decodes a native default voice or explicit absence',
    async (voice) => {
      const setup = await helper(response({ ok: true, value: { operation: 'resolve_voice', result: { voice } } }))
      await expect(
        new SystemSpeechNativeClient(setup).request({ operation: 'resolve_voice', locale: 'zh-CN' })
      ).resolves.toEqual({ operation: 'resolve_voice', result: { voice } })
    }
  )

  it('writes the exact speech speed only to the helper stdin protocol', async () => {
    const setup = await helper('')
    const capture = join(setup.directory, 'stdin.json')
    await writeFile(
      setup.sourcePath,
      `const fs=require('node:fs');let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(capture)},input);const request=JSON.parse(input);process.stdout.write(JSON.stringify({ok:true,value:{operation:'synthesize',result:{outputPath:request.outputPath,voiceId:request.voiceId,sampleRate:16000,channels:1,frameCount:16000}}}))})\n`
    )
    const request = {
      operation: 'synthesize',
      voiceId: 'voice.exact',
      text: 'private-stdin-canary',
      outputPath: '/private/output-canary.wav',
      speed: 1.25
    } as const satisfies NativeRequest

    await new SystemSpeechNativeClient(setup).request(request)

    expect(JSON.parse(await readFile(capture, 'utf8'))).toEqual(request)
  })

  it('rejects an empty Apple ASR locale identifier', async () => {
    const setup = await helper(
      response({ ok: true, value: { operation: 'list_asr_locales', result: { supported: [''], installed: [] } } })
    )

    await expect(new SystemSpeechNativeClient(setup).request({ operation: 'list_asr_locales' })).rejects.toMatchObject({
      code: 'native_helper_failed'
    })
  })

  it('returns installed and supported recognition locales through the protocol', async () => {
    const setup = await helper(
      response({
        ok: true,
        value: { operation: 'list_asr_locales', result: { supported: ['en-US', 'zh-CN'], installed: ['en-US'] } }
      })
    )
    const client = new SystemSpeechNativeClient(setup)
    await expect(client.request({ operation: 'list_asr_locales' })).resolves.toEqual({
      operation: 'list_asr_locales',
      result: { supported: ['en-US', 'zh-CN'], installed: ['en-US'] }
    })
  })

  it('returns the transcript through the protocol without logging diagnostics', async () => {
    const setup = await helper(
      response({
        ok: true,
        value: { operation: 'transcribe', result: { locale: 'en_US', text: 'private transcript' } }
      })
    )
    const client = new SystemSpeechNativeClient(setup)
    await expect(
      client.request({ operation: 'transcribe', inputPath: '/private/input.wav', locale: 'en-US' })
    ).resolves.toEqual({
      operation: 'transcribe',
      result: { locale: 'en_US', text: 'private transcript' }
    })
  })

  it.each([
    {
      operation: 'synthesize',
      result: { outputPath: '/private/output.wav', voiceId: 'voice', sampleRate: 16000, channels: 1, frameCount: 16000 }
    },
    { operation: 'transcribe', result: { locale: 'en_US', text: 42 } },
    { operation: 'transcribe', result: {} }
  ])('rejects a response with a different operation or invalid payload', async (value) => {
    const setup = await helper(response({ ok: true, value }))
    await expect(
      new SystemSpeechNativeClient(setup).request({
        operation: 'transcribe',
        inputPath: '/private/input.wav',
        locale: 'en-US'
      })
    ).rejects.toMatchObject({ code: 'native_helper_failed' })
  })

  it('reports the locale limit as its own failure instead of a broken helper', async () => {
    const setup = await helper(
      response({ ok: false, error: { code: 'locale_limit_reached', message: 'locale_limit_reached' } })
    )
    await expect(
      new SystemSpeechNativeClient(setup).request({
        operation: 'install_asr_assets',
        locale: 'en-GB',
        confirmDownload: true
      })
    ).rejects.toMatchObject({ code: 'locale_limit_reached' })
  })

  it('does not attach sensitive stderr or provider messages as error causes', async () => {
    const secret = '/private/user/audio.wav sensitive transcript'
    for (const source of [
      `process.stderr.write(${JSON.stringify(secret)}); process.exit(1)`,
      response({ ok: false, error: { code: 'transcription_failed', message: secret } })
    ]) {
      const setup = await helper(source)
      const error = await new SystemSpeechNativeClient(setup)
        .request({ operation: 'transcribe', inputPath: '/private/input.wav', locale: 'en-US' })
        .catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).not.toContain(secret)
      expect((error as Error).cause).toBeUndefined()
    }
  })

  it('joins termination before rejecting abort so a caller can safely reclaim files', async () => {
    const setup = await helper('')
    const ready = join(setup.directory, 'ready')
    const closed = join(setup.directory, 'closed')
    await writeFile(
      setup.sourcePath,
      `const fs=require('node:fs');process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(${JSON.stringify(closed)},'done');process.exit(0)},80));fs.writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)\n`
    )
    const controller = new AbortController()
    const result = new SystemSpeechNativeClient({ ...setup, killGraceMs: 500 })
      .request({ operation: 'capabilities', locale: 'en-US' }, { signal: controller.signal })
      .catch((error: unknown) => error)
    await vi.waitFor(async () => expect(await readFile(ready, 'utf8')).toBe('ready'))
    controller.abort(new Error('sensitive cancellation reason'))
    expect(await result).toMatchObject({ code: 'cancelled', message: 'cancelled' })
    expect(await readFile(closed, 'utf8')).toBe('done')
  })

  it('kills an uncooperative timed out helper and returns a stable timeout', async () => {
    const setup = await helper("process.on('SIGTERM',()=>{});setInterval(()=>{},1000)")
    await expect(
      new SystemSpeechNativeClient({ ...setup, timeoutMs: 250, killGraceMs: 20 }).request({
        operation: 'capabilities',
        locale: 'en-US'
      })
    ).rejects.toMatchObject({ code: 'timeout' })
  })

  it('refuses malformed and oversized protocol output', async () => {
    for (const output of ['not json', 'x'.repeat(1_048_577)]) {
      const setup = await helper(`process.stdout.write(${JSON.stringify(output)})`)
      await expect(
        new SystemSpeechNativeClient(setup).request({ operation: 'capabilities', locale: 'en-US' })
      ).rejects.toMatchObject({ code: 'native_helper_failed' })
    }
  })

  it('parses a valid synthesize response after leading non-JSON stdout lines from a subprocess', async () => {
    const request = {
      operation: 'synthesize',
      voiceId: 'voice.piper',
      text: 'Bonjour',
      outputPath: '/private/output.wav',
      speed: 1
    } as const satisfies NativeRequest
    const result = {
      voiceId: request.voiceId,
      outputPath: request.outputPath,
      sampleRate: 16000,
      channels: 1,
      frameCount: 27509
    }
    const payload = JSON.stringify({ ok: true, value: { operation: 'synthesize', result } })
    const stdout = `[info] RustTts: loaded wrapper\r\n[info] engine created\r\n${payload}\r\n\n`
    const setup = await helper(
      `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(stdout)}))`
    )

    await expect(new SystemSpeechNativeClient(setup).request(request)).resolves.toEqual({
      operation: 'synthesize',
      result
    })
  })

  it.each([
    ['truncated JSON after leading logs', '[info] secret-stdout-canary\n{"ok":true,"value":{"operation":"synthesize"'],
    [
      'trailing dirty line after valid JSON',
      `[info] lead\n${JSON.stringify({
        ok: true,
        value: {
          operation: 'synthesize',
          result: {
            voiceId: 'voice.piper',
            outputPath: '/private/output.wav',
            sampleRate: 16000,
            channels: 1,
            frameCount: 27509
          }
        }
      })}\n[info] trailing secret-stdout-canary\n`
    ]
  ])('rejects subprocess stdout with %s without leaking output', async (_label, stdout) => {
    const setup = await helper(
      `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(stdout)}))`
    )

    const error = await new SystemSpeechNativeClient(setup)
      .request({
        operation: 'synthesize',
        voiceId: 'voice.piper',
        text: 'Bonjour',
        outputPath: '/private/output.wav',
        speed: 1
      })
      .catch((err: unknown) => err)

    expect(error).toMatchObject({ code: 'native_helper_failed', message: 'native_helper_failed' })
    expect((error as Error).cause).toBeUndefined()
    expect(String(error)).not.toContain('secret-stdout-canary')
  })
})
