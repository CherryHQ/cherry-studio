interface QueuedTask {
  readonly signal: AbortSignal
  readonly run: () => void
  readonly abort: () => void
}

function makeAbortError(): Error {
  return typeof DOMException !== 'undefined'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' })
}

/** Bounds concurrent per-file diff fetches while allowing queued offscreen requests to abort immediately. */
export class DiffFetchScheduler {
  private inFlight = 0
  private readonly queue: QueuedTask[] = []

  constructor(private readonly maxConcurrent = 4) {}

  schedule<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(makeAbortError())
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        if (signal.aborted) {
          reject(makeAbortError())
          this.pump()
          return
        }
        this.inFlight += 1
        let execution: Promise<T>
        try {
          execution = Promise.resolve(fn())
        } catch (err) {
          execution = Promise.reject(err)
        }
        void execution.then(resolve, reject).finally(() => {
          this.inFlight -= 1
          this.pump()
        })
      }

      if (this.inFlight < this.maxConcurrent) {
        start()
        return
      }

      const task: QueuedTask = {
        signal,
        run: () => {
          signal.removeEventListener('abort', onAbort)
          start()
        },
        abort: () => {
          signal.removeEventListener('abort', onAbort)
          reject(makeAbortError())
        }
      }
      const onAbort = () => {
        const idx = this.queue.indexOf(task)
        if (idx >= 0) this.queue.splice(idx, 1)
        task.abort()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.queue.push(task)
    })
  }

  clear(): void {
    while (this.queue.length > 0) {
      this.queue.shift()?.abort()
    }
  }

  private pump(): void {
    while (this.inFlight < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()
      if (!next) break
      if (next.signal.aborted) {
        next.abort()
        continue
      }
      next.run()
    }
  }
}
