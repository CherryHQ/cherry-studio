import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { fromJSON, type SerovalJSON, toJSON } from 'seroval'
import { ForksPoolWorker, type PoolOptions, type PoolRunnerInitializer, type WorkerRequest } from 'vitest/node'

const requireFromRoot = createRequire(resolve('package.json'))

/**
 * Runs test files on Electron's bundled Node and V8, the runtime that product code ships on.
 *
 * Messages travel as JSON because Electron's V8 can write a newer structured-clone format than
 * the system Node reads, which breaks Vitest's default `advanced` serialization.
 */
class ElectronPoolWorker extends ForksPoolWorker {
  override readonly name = 'electron'

  override async start(): Promise<void> {
    // Vitest forks its own Node and has no execPath option, so create the process before it does.
    const worker = this as unknown as { _fork?: ReturnType<typeof fork> }
    worker._fork ??= fork(
      resolve('tests/electronPool/worker.mts'),
      [pathToFileURL(this.entrypoint).href, process.execPath],
      {
        // The package downloads the binary on first use when it is missing.
        execPath: requireFromRoot('electron') as string,
        env: { ...this.env, ELECTRON_RUN_AS_NODE: '1' },
        execArgv: this.execArgv,
        stdio: 'pipe'
      }
    )
    await super.start()
  }

  override send(message: WorkerRequest): void {
    super.send(toJSON(message) as unknown as WorkerRequest)
  }

  override deserialize(data: unknown): unknown {
    return fromJSON(data as SerovalJSON)
  }
}

export const electronPool: PoolRunnerInitializer = {
  name: 'electron',
  createPoolWorker: (options: PoolOptions) => new ElectronPoolWorker(options)
}
