import type { getEditLineStats } from '@renderer/utils/diffStats'
type StatsInput = Parameters<typeof getEditLineStats>[0]
export function heavyEdits(hunks: StatsInput['hunks']) {
  if (hunks.length > 32) return true
  let size = 0
  let lines = 0
  for (const hunk of hunks) {
    for (const text of [hunk.oldString, hunk.newString]) {
      if (!text) continue
      size += text.length
      if (size >= 16384) return true
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) if (++lines >= 512) return true
    }
  }
  return false
}

// Serialize each lane before structured cloning. An archive of pending counts cannot block the selected file.
export class DiffLane<Input, Output> {
  constructor(private readonly create: () => Worker) {}
  private worker?: Worker
  private idle?: ReturnType<typeof setTimeout>
  private tail: Promise<void> = Promise.resolve()

  run(job: Input, signal?: AbortSignal) {
    const task = this.tail.then(
      () =>
        new Promise<Output>((resolve, reject) => {
          signal?.throwIfAborted()
          clearTimeout(this.idle)
          const worker = (this.worker ??= this.create())
          const stop = () => {
            worker.terminate()
            this.worker = undefined
          }
          const finish = (error?: unknown, value?: Output) => {
            signal?.removeEventListener('abort', cancel)
            clearTimeout(timer)
            worker.onmessage = null
            worker.onerror = null
            worker.onmessageerror = null
            if (error) {
              stop()
              reject(error)
            } else {
              this.idle = setTimeout(stop, 30000)
              resolve(value!)
            }
          }
          const cancel = () => finish(signal?.reason ?? new Error('Aborted'))
          const timer = setTimeout(() => finish(new Error('Diff timed out')), 15000)
          signal?.addEventListener('abort', cancel, { once: true })
          worker.onmessage = ({ data }) => finish(data.error, data.value)
          worker.onerror = worker.onmessageerror = () => finish(new Error('Diff worker failed'))
          try {
            worker.postMessage(job)
          } catch (error) {
            finish(error)
          }
        })
    )
    this.tail = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }
}
export const statsLane = new DiffLane<StatsInput, ReturnType<typeof getEditLineStats>>(
  () => new Worker(new URL('../../workers/agentDiff.worker.ts', import.meta.url), { type: 'module' })
)
