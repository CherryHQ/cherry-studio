import { spawnLocalAgentStdio, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

import type { AcpClient } from './client'

type Attach<T> = (process: Pick<ReturnType<SpawnStdio>, 'stdin' | 'stdout'>) => T
type Exit = (error: Error) => void

const STDERR_TAIL_CHARS = 4_000

function keepStderrTail(text: string): string {
  const start = Math.max(0, text.length - STDERR_TAIL_CHARS)
  const first = text.charCodeAt(start)
  // A low surrogate at the cut starts mid-pair; drop it so the tail stays well-formed UTF-16.
  return text.slice(start + (start > 0 && first >= 0xdc00 && first <= 0xdfff ? 1 : 0))
}

export function launchAcpStdio<T extends Pick<AcpClient, 'signal' | 'close'>>(
  spec: LaunchSpec,
  ...args: [attach: Attach<T>, onExit: Exit] | [spawn: SpawnStdio, attach: Attach<T>, onExit: Exit]
) {
  const [spawn, attach, onExit] = args.length === 3 ? args : ([undefined, ...args] as const)
  const process = spawn ? spawn(spec) : spawnLocalAgentStdio(spec, true)
  let stderr = ''
  process.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = keepStderrTail(stderr + chunk)
  })
  let closing: Promise<void> | undefined
  let client: T
  try {
    client = attach(process)
  } catch (error) {
    void process.closeAndJoin().catch(() => {})
    throw error
  }

  void process.closed.then((result) => {
    if (closing) return
    const error = result.kind === 'spawn-failed' ? result.error : new Error('Local agent process exited')
    client.close(error)
    onExit(error)
  })

  return {
    client,
    get stderr() {
      return stderr
    },
    close(closeSession?: () => Promise<unknown>, report?: (error: unknown) => void) {
      return (closing ??= stop(closeSession, report).catch((error: unknown) => {
        closing = undefined
        throw error
      }))
    }
  }

  async function stop(closeSession?: () => Promise<unknown>, report?: (error: unknown) => void) {
    if (closeSession && !client.signal.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          closeSession(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('ACP session close timed out')), 2000)
          })
        ])
      } catch (error) {
        report?.(error)
      } finally {
        clearTimeout(timer)
      }
    }
    client.close()
    await process.closeAndJoin()
  }
}
