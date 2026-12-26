import type { RpcCommand, RpcResponse } from '@earendil-works/pi-coding-agent'

import type { StdioProcess } from '@cherrystudio/agent-runtime/stdio'

type Result<T> = T extends { data: infer D } ? D : void
type Response<K> = Result<Extract<RpcResponse, { command: K; success: true }>>
export type PiRequest = ReturnType<typeof connectRpc>

export class PiRejection extends Error {}

export function connectRpc(
  child: StdioProcess,
  event: (record: Record<string, unknown>) => void,
  disconnected: () => void
) {
  let sequence = 0
  const pending = new Map<string, { command: string; resolve(value: unknown): void; reject(error: Error): void }>()
  const { stdout } = child
  let failure: Error | undefined
  const fail = (error: Error) => {
    if (failure) return
    failure = error
    for (const request of pending.values()) request.reject(error)
    pending.clear()
    disconnected()
    stdout.off('data', read)
  }
  child.stderr.resume()
  child.stdin.on('error', fail)
  child.stderr.on('error', fail)
  // Pi frames JSONL on LF only. Node readline also splits valid U+2028 and U+2029 payloads.
  let partial = ''
  function read(chunk: string) {
    const records = chunk.split('\n')
    records[0] = partial + records[0]
    partial = records.pop() ?? ''
    for (const line of records) consume(line)
  }
  stdout.setEncoding('utf8')
  stdout.on('data', read)
  stdout.on('error', fail)
  const ended = () => fail(new Error('Pi RPC output closed'))
  stdout.once('end', ended)
  stdout.once('close', ended)
  void child.closed.then((exit) => fail(exit.kind === 'spawn-failed' ? exit.error : new Error('Pi process exited')))
  function consume(line: string) {
    if (failure || !line.trim()) return
    try {
      const record = JSON.parse(line)
      if (record.type !== 'response') return event(record)
      const request = pending.get(record.id)
      if (!request) return
      if (record.command !== request.command) throw new Error('Unexpected response command')
      pending.delete(record.id)
      if (record.success === true) request.resolve(record.data)
      else request.reject(new PiRejection(record.error || 'Pi rejected request'))
    } catch {
      fail(new Error('Invalid Pi RPC record'))
    }
  }
  return <K extends RpcCommand['type']>(command: RpcCommand & { type: K }) =>
    new Promise<Response<K>>((resolve, reject) => {
      if (failure) return reject(failure)
      const id = String(++sequence)
      const timeout = ['prompt', 'bash', 'compact', 'export_html'].includes(command.type)
        ? undefined
        : setTimeout(() => fail(new Error('Pi RPC timed out: ' + command.type)), 30000)
      pending.set(id, {
        command: command.type,
        resolve(value) {
          clearTimeout(timeout)
          resolve(value as Response<K>)
        },
        reject(error) {
          clearTimeout(timeout)
          reject(error)
        }
      })
      child.stdin.write(JSON.stringify({ ...command, id }) + '\n')
    })
}
