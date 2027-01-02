import http from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

import { build } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'

const NODE_BUILTINS = [
  /^node:/,
  'assert',
  'buffer',
  'crypto',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'net',
  'os',
  'path',
  'punycode',
  'querystring',
  'stream',
  'string_decoder',
  'tls',
  'tty',
  'url',
  'util',
  'zlib'
]

const TELEGRAM_TOKEN = '123456:SECRET_TOKEN'

interface CapturedRequest {
  url: string
  method: string
  contentType: string
  body: string
}

async function startMockTelegramServer(options?: { holdGetUpdates?: boolean }) {
  const requests: CapturedRequest[] = []
  const heldResponses = new Set<http.ServerResponse>()
  let getUpdatesStarted: (() => void) | undefined
  const getUpdatesPromise = new Promise<void>((resolveStarted) => {
    getUpdatesStarted = resolveStarted
  })

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const url = req.url ?? ''
    const body = Buffer.concat(chunks).toString('utf8')
    requests.push({
      url,
      method: req.method ?? '',
      contentType: String(req.headers['content-type'] ?? ''),
      body
    })

    if (url.endsWith('/getMe')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: 'Test', username: 'test_bot' } }))
      return
    }

    if (url.endsWith('/getUpdates')) {
      const payload = body ? (JSON.parse(body) as { timeout?: number }) : {}
      if (options?.holdGetUpdates && (payload.timeout ?? 0) > 0) {
        getUpdatesStarted?.()
        heldResponses.add(res)
        req.on('close', () => {
          heldResponses.delete(res)
        })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: [] }))
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, result: true }))
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock Telegram server')
  }

  return {
    apiRoot: `http://127.0.0.1:${address.port}`,
    requests,
    getUpdatesPromise,
    async close() {
      for (const res of heldResponses) {
        res.destroy()
      }
      heldResponses.clear()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
}

async function bundleCjs(entryCode: string, outputExtra: Record<string, unknown> = {}) {
  const repoRoot = resolve(process.cwd())
  const virtualEntry = resolve(repoRoot, '__telegram_bundle_probe__.ts')
  const loggerStub = '\0virtual:logger'
  const downloadStub = '\0virtual:downloadAsBase64'
  const i18nStub = '\0virtual:i18n'

  const result = await build({
    root: repoRoot,
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: true },
    resolve: {
      alias: {
        '@shared': resolve(repoRoot, 'src/shared')
      }
    },
    plugins: [
      {
        name: 'telegram-bundle-test-stubs',
        resolveId(id) {
          if (id === virtualEntry) return id
          if (id === '@logger') return loggerStub
          if (id === '@main/utils/downloadAsBase64') return downloadStub
          if (id === '@main/i18n') return i18nStub
          return null
        },
        load(id) {
          if (id === virtualEntry) return entryCode
          if (id === loggerStub) {
            return `export const loggerService = { withContext: () => ({ info() {}, warn() {}, error() {}, debug() {}, silly() {} }) };`
          }
          if (id === i18nStub) return `export const t = (key) => key;`
          if (id === downloadStub) {
            return `
              export const MAX_FILE_SIZE_BYTES = 1024 * 1024;
              export async function downloadFileAsBase64() { return null; }
              export async function downloadImageAsBase64() { return null; }
            `
          }
          return null
        }
      }
    ],
    build: {
      ssr: virtualEntry,
      write: false,
      minify: 'oxc',
      rolldownOptions: {
        external: NODE_BUILTINS,
        output: {
          format: 'cjs',
          entryFileNames: 'bundle.cjs',
          ...outputExtra
        }
      }
    }
  })

  const outputs = Array.isArray(result) ? result : [result]
  const chunk = outputs.flatMap((out) => ('output' in out ? out.output : [])).find((item) => item.type === 'chunk')
  if (!chunk || chunk.type !== 'chunk') {
    throw new Error('Expected Vite build to emit a CJS chunk')
  }

  const require = createRequire(import.meta.url)
  const mod = { exports: {} as Record<string, any> }
  const runner = new Function('require', 'module', 'exports', chunk.code)
  runner(require, mod, mod.exports)
  return mod.exports
}

describe('TelegramAdapter oxc production bundle', () => {
  const servers: Array<{ close: () => Promise<void> }> = []

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.close()
    }
  })

  it('connects, uploads multipart files, and aborts polling cleanly when minified with oxc and no keepNames', async () => {
    const server = await startMockTelegramServer({ holdGetUpdates: true })
    servers.push(server)

    const bundle = await bundleCjs(`
      export { createTelegramAdapter } from './src/main/ai/channels/adapters/telegram/TelegramAdapter'
    `)

    const originalFetch = globalThis.fetch
    let rewrittenFetchCalls = 0
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (rawUrl.startsWith('https://api.telegram.org')) {
        rewrittenFetchCalls++
        return originalFetch(rawUrl.replace('https://api.telegram.org', server.apiRoot), init)
      }
      return originalFetch(input, init)
    }

    const adapter = bundle.createTelegramAdapter({
      channelId: 'ch-bundle-1',
      channelType: 'telegram',
      agentId: 'agent-bundle-1',
      channelConfig: {
        bot_token: TELEGRAM_TOKEN,
        allowed_chat_ids: ['123']
      }
    })

    try {
      await adapter.connect()
      await server.getUpdatesPromise

      const bytes = Buffer.from('hello-stream-upload')
      await adapter.sendFile('123', {
        filename: 'report.txt',
        data: bytes.toString('base64'),
        media_type: 'text/plain',
        size: bytes.length
      })

      await adapter.disconnect()

      expect(rewrittenFetchCalls).toBeGreaterThanOrEqual(2)

      const setCommandsReq = server.requests.find((req) => req.url === `/bot${TELEGRAM_TOKEN}/setMyCommands`)
      expect(setCommandsReq).toBeDefined()
      expect(setCommandsReq?.contentType).toContain('application/json')
      expect(JSON.parse(setCommandsReq!.body).commands.length).toBeGreaterThan(0)

      const sendDocReq = server.requests.find((req) => req.url === `/bot${TELEGRAM_TOKEN}/sendDocument`)
      expect(sendDocReq).toBeDefined()
      expect(sendDocReq?.contentType).toContain('multipart/form-data')
      expect(sendDocReq?.body).toContain('filename=report.txt')
      expect(sendDocReq?.body).toContain('hello-stream-upload')
    } finally {
      await adapter.disconnect().catch(() => undefined)
      globalThis.fetch = originalFetch
    }
  }, 30_000)

  it('reproduces grammY AbortSignal failure without keepNames and succeeds with keepNames: true', async () => {
    const server = await startMockTelegramServer()
    servers.push(server)

    const defaultGrammyEntry = `
      import { Bot } from 'grammy'
      export async function run(apiRoot: string) {
        const bot = new Bot('${TELEGRAM_TOKEN}', { client: { apiRoot } })
        return bot.api.setMyCommands([{ command: 'help', description: 'Help' }])
      }
    `

    const withoutKeepNames = await bundleCjs(defaultGrammyEntry)
    await expect(withoutKeepNames.run(server.apiRoot)).rejects.toMatchObject({
      name: 'HttpError',
      message: "Network request for 'setMyCommands' failed!",
      error: expect.objectContaining({
        name: 'TypeError',
        message: 'Expected signal to be an instanceof AbortSignal'
      })
    })

    const withKeepNames = await bundleCjs(defaultGrammyEntry, { keepNames: true })
    await expect(withKeepNames.run(server.apiRoot)).resolves.toBe(true)
  }, 30_000)
})
