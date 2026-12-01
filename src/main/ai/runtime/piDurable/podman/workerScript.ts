import { createRequire } from 'node:module'
import path from 'node:path'

/**
 * Container-side JSON-RPC worker script (plain ESM JavaScript).
 *
 * It runs inside the Podman container via `node /opt/cherry-worker/worker.mjs`
 * with `@earendil-works/pi-durable/dist/env` mounted read-only at `/opt/pi-env`.
 * Every `ExecutionEnv` method is delegated directly to `NodeExecutionEnv` inside
 * the container, preserving exact `pi-durable` semantics while isolating the
 * filesystem and shell inside the container boundary.
 *
 * Protocol: newline-delimited JSON over stdin/stdout.
 *   Host -> Worker:
 *     { id, op, params }             — RPC request
 *     { op: 'abort', callId }        — abort an in-flight call's AbortController
 *   Worker -> Host:
 *     { id, ok: true, result }       — RPC success
 *     { id, ok: false, error }       — RPC failure (serialized FileError / ExecutionError / Error)
 *     { event: 'exec.output', callId, text, info }
 *     { event: 'watch.change', handleId, change }
 */
export const PODMAN_WORKER_SCRIPT = `
import { createInterface } from 'node:readline'
import { NodeExecutionEnv } from '/opt/pi-env/node.js'
import { FileError, ExecutionError } from '/opt/pi-env/index.js'

const cwd = process.env.CHERRY_PODMAN_CWD || '/workspace'
const shellPath = process.env.CHERRY_PODMAN_SHELL || undefined

const env = new NodeExecutionEnv({
  cwd,
  ...(shellPath ? { shellPath } : {})
})

const inFlight = new Map()
const lineReaders = new Map()
const binaryReaders = new Map()
const dirReaders = new Map()
const watchers = new Map()
let nextHandleId = 1

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

function serializeError(error) {
  if (error instanceof FileError) {
    return { kind: 'FileError', code: error.code, message: error.message, path: error.path }
  }
  if (error instanceof ExecutionError) {
    return { kind: 'ExecutionError', code: error.code, message: error.message, spillPath: error.spillPath }
  }
  if (error instanceof Error) {
    return { kind: 'Error', message: error.message }
  }
  return { kind: 'Error', message: String(error) }
}

function makeContext(controller) {
  return {
    signal: controller.signal,
    get aborted() { return controller.signal.aborted },
    get reason() { return controller.signal.reason }
  }
}

function serializeResult(result, mapValue) {
  if (result.ok) {
    return { ok: true, value: mapValue ? mapValue(result.value) : result.value }
  }
  return { ok: false, error: serializeError(result.error) }
}

function decodeContent(content, encoding) {
  if (encoding === 'base64') return new Uint8Array(Buffer.from(content, 'base64'))
  return content
}

async function handleRequest(id, op, params = {}) {
  const controller = new AbortController()
  inFlight.set(id, controller)
  const ctx = makeContext(controller)

  try {
    let result
    switch (op) {
      case 'ping':
        result = { ok: true, value: { id: env.id, cwd: env.cwd } }
        break
      case 'setCwd':
        env.cwd = params.cwd
        result = { ok: true, value: env.cwd }
        break
      case 'absolutePath':
        result = serializeResult(await env.absolutePath(params.path, ctx))
        break
      case 'joinPath':
        result = serializeResult(await env.joinPath(params.parts, ctx))
        break
      case 'readTextFile':
        result = serializeResult(await env.readTextFile(params.path, ctx))
        break
      case 'readTextLines':
        result = serializeResult(await env.readTextLines(params.path, params.options, ctx))
        break
      case 'readBinaryFile':
        result = serializeResult(await env.readBinaryFile(params.path, ctx), (bytes) => Buffer.from(bytes).toString('base64'))
        break
      case 'openTextLineReader': {
        const res = await env.openTextLineReader(params.path, ctx)
        if (res.ok) {
          const handleId = String(nextHandleId++)
          lineReaders.set(handleId, res.value)
          result = { ok: true, value: { handleId } }
        } else {
          result = serializeResult(res)
        }
        break
      }
      case 'textLineReader.readLine': {
        const reader = lineReaders.get(params.handleId)
        if (!reader) {
          result = { ok: false, error: { kind: 'FileError', code: 'invalid', message: 'TextLineReader closed' } }
        } else {
          result = serializeResult(await reader.readLine(ctx))
        }
        break
      }
      case 'textLineReader.close': {
        const reader = lineReaders.get(params.handleId)
        lineReaders.delete(params.handleId)
        if (reader) await reader.close(ctx)
        result = { ok: true, value: null }
        break
      }
      case 'openBinaryReader': {
        const res = await env.openBinaryReader(params.path, params.options, ctx)
        if (res.ok) {
          const handleId = String(nextHandleId++)
          binaryReaders.set(handleId, res.value)
          result = { ok: true, value: { handleId } }
        } else {
          result = serializeResult(res)
        }
        break
      }
      case 'binaryReader.info': {
        const reader = binaryReaders.get(params.handleId)
        if (!reader) {
          result = { ok: false, error: { kind: 'FileError', code: 'invalid', message: 'BinaryReader closed' } }
        } else {
          result = serializeResult(await reader.info(ctx))
        }
        break
      }
      case 'binaryReader.read': {
        const reader = binaryReaders.get(params.handleId)
        if (!reader) {
          result = { ok: false, error: { kind: 'FileError', code: 'invalid', message: 'BinaryReader closed' } }
        } else {
          result = serializeResult(
            await reader.read(params.offset, params.length, ctx),
            (bytes) => Buffer.from(bytes).toString('base64')
          )
        }
        break
      }
      case 'binaryReader.scanLines': {
        const reader = binaryReaders.get(params.handleId)
        if (!reader) {
          result = { ok: false, error: { kind: 'FileError', code: 'invalid', message: 'BinaryReader closed' } }
        } else {
          result = serializeResult(await reader.scanLines(params.options, ctx))
        }
        break
      }
      case 'binaryReader.close': {
        const reader = binaryReaders.get(params.handleId)
        binaryReaders.delete(params.handleId)
        if (reader) await reader.close(ctx)
        result = { ok: true, value: null }
        break
      }
      case 'writeFile':
        result = serializeResult(await env.writeFile(params.path, decodeContent(params.content, params.encoding), ctx))
        break
      case 'appendFile':
        result = serializeResult(await env.appendFile(params.path, decodeContent(params.content, params.encoding), ctx))
        break
      case 'truncateFile':
        result = serializeResult(await env.truncateFile(params.path, params.size, ctx))
        break
      case 'flushFile':
        result = serializeResult(await env.flushFile(params.path, ctx))
        break
      case 'renameFile':
        result = serializeResult(await env.renameFile(params.sourcePath, params.destinationPath, ctx))
        break
      case 'fileInfo':
        result = serializeResult(await env.fileInfo(params.path, ctx))
        break
      case 'listDir':
        result = serializeResult(await env.listDir(params.path, ctx))
        break
      case 'listFiles':
        if (typeof env.listFiles === 'function') {
          result = serializeResult(await env.listFiles(params.path, params.options, ctx))
        } else {
          result = { ok: false, error: { kind: 'FileError', code: 'not_supported', message: 'listFiles unsupported' } }
        }
        break
      case 'openDirReader': {
        const res = await env.openDirReader(params.path, ctx)
        if (res.ok) {
          const handleId = String(nextHandleId++)
          dirReaders.set(handleId, res.value)
          result = { ok: true, value: { handleId } }
        } else {
          result = serializeResult(res)
        }
        break
      }
      case 'dirReader.next': {
        const reader = dirReaders.get(params.handleId)
        if (!reader) {
          result = { ok: false, error: { kind: 'FileError', code: 'invalid', message: 'DirReader closed' } }
        } else {
          result = serializeResult(await reader.next(params.maxEntries, ctx))
        }
        break
      }
      case 'dirReader.close': {
        const reader = dirReaders.get(params.handleId)
        dirReaders.delete(params.handleId)
        if (reader) await reader.close(ctx)
        result = { ok: true, value: null }
        break
      }
      case 'watch': {
        const handleId = String(nextHandleId++)
        const res = await env.watch(
          params.targets,
          (change) => {
            const payload =
              change.kind === 'failed'
                ? { kind: 'failed', error: serializeError(change.error) }
                : change
            send({ event: 'watch.change', handleId, change: payload })
          },
          ctx
        )
        if (res.ok) {
          watchers.set(handleId, res.value)
          result = { ok: true, value: { handleId, mode: res.value.mode } }
        } else {
          result = serializeResult(res)
        }
        break
      }
      case 'watch.stop': {
        const watcher = watchers.get(params.handleId)
        watchers.delete(params.handleId)
        if (watcher) await watcher.stop(ctx)
        result = { ok: true, value: null }
        break
      }
      case 'canonicalPath':
        result = serializeResult(await env.canonicalPath(params.path, ctx))
        break
      case 'exists':
        result = serializeResult(await env.exists(params.path, ctx))
        break
      case 'createDir':
        result = serializeResult(await env.createDir(params.path, params.options, ctx))
        break
      case 'remove':
        result = serializeResult(await env.remove(params.path, params.options, ctx))
        break
      case 'createTempDir':
        result = serializeResult(await env.createTempDir(params.prefix, ctx))
        break
      case 'createTempFile':
        result = serializeResult(await env.createTempFile(params.options, ctx))
        break
      case 'exec': {
        const execOpts = {
          ...(params.options ?? {}),
          ...(params.streamOutput
            ? {
                onOutput: (text, _ctx, info) => {
                  send({ event: 'exec.output', callId: id, text, info })
                }
              }
            : {})
        }
        result = serializeResult(await env.exec(params.command, execOpts, ctx))
        break
      }
      case 'cleanup': {
        for (const r of lineReaders.values()) await r.close(ctx).catch(() => {})
        lineReaders.clear()
        for (const r of binaryReaders.values()) await r.close(ctx).catch(() => {})
        binaryReaders.clear()
        for (const r of dirReaders.values()) await r.close(ctx).catch(() => {})
        dirReaders.clear()
        for (const w of watchers.values()) await w.stop(ctx).catch(() => {})
        watchers.clear()
        await env.cleanup(ctx)
        result = { ok: true, value: null }
        break
      }
      default:
        result = { ok: false, error: { kind: 'Error', message: 'Unknown op: ' + op } }
    }
    send({ id, ...result })
  } catch (error) {
    send({ id, ok: false, error: serializeError(error) })
  } finally {
    inFlight.delete(id)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.op === 'abort') {
    const ctrl = inFlight.get(msg.callId)
    if (ctrl) ctrl.abort(new Error('Aborted'))
    return
  }
  void handleRequest(msg.id, msg.op, msg.params)
})

rl.on('close', async () => {
  const ctrl = new AbortController()
  try {
    await env.cleanup(makeContext(ctrl))
  } catch {}
  process.exit(0)
})
`

/** Resolve the host directory containing `@earendil-works/pi-durable/dist/env`. */
export function resolvePiDurableEnvHostDir(): string {
  const require = createRequire(import.meta.url)
  const entry = require.resolve('@earendil-works/pi-durable/env/node')
  return path.dirname(entry)
}
