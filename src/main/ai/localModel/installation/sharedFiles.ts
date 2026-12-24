import fs from 'node:fs'
import path from 'node:path'

import { application } from '@application'

import { hashFileSha256 } from '../acquisition/downloadEngine'

export function waitFor<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

const layouts = {
  runtime: ['.runtimes', 'runtime.tgz'],
  weights: ['.weights', 'model.gguf']
} as const
type Kind = keyof typeof layouts

// Serialize acquisition and reclamation at the same destination, including across model IDs.
class SharedFiles {
  private readonly operations = new Map<string, Promise<void>>()

  path(kind: Kind, digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid shared file digest')
    const [root, name] = layouts[kind]
    return path.join(application.getPath('feature.llm.models', root), digest, name)
  }

  private async run(file: string, task: () => Promise<void>, signal?: AbortSignal) {
    for (;;) {
      const pending = this.operations.get(file)
      if (!pending) break
      const settled = pending.catch(() => undefined)
      await (signal ? waitFor(settled, signal) : settled)
    }
    const operation = Promise.resolve()
      .then(task)
      .finally(() => this.operations.delete(file))
    this.operations.set(file, operation)
    return operation
  }

  ensure(kind: Kind, digest: string, signal: AbortSignal, download: (destination: string) => Promise<void>) {
    const file = this.path(kind, digest)
    return this.run(
      file,
      async () => {
        signal.throwIfAborted()
        if (fs.existsSync(file) && (await hashFileSha256(file, signal)) === digest) return
        signal.throwIfAborted()
        await download(file)
      },
      signal
    )
  }

  async sweep(kind: Kind, referenced: (digest: string) => boolean) {
    const root = application.getPath('feature.llm.models', layouts[kind][0])
    if (!fs.existsSync(root)) return
    for (const digest of await fs.promises.readdir(root)) {
      if (!/^[a-f0-9]{64}$/.test(digest)) continue
      const file = this.path(kind, digest)
      if (this.operations.has(file) || referenced(digest)) continue
      await this.run(file, async () => {
        if (!referenced(digest)) await fs.promises.rm(path.dirname(file), { recursive: true, force: true })
      })
    }
  }
}
export const sharedFiles = new SharedFiles()
