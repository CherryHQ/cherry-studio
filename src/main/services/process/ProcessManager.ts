import type { ChildProcess, SpawnOptions } from 'node:child_process'

import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { ProcessRegistry } from '@main/utils/ProcessRegistry'

import { ChildProcessHandle } from './ChildProcessHandle'
import type { ChildProcessOptions } from './types'
import { ProcessState } from './types'

@Injectable('ProcessManager')
@ServicePhase(Phase.WhenReady)
export class ProcessManager extends BaseService {
  private readonly handles = new ProcessRegistry<string, ChildProcessHandle>()
  private readonly logger = loggerService.withContext('ProcessManager')

  register(options: ChildProcessOptions): ChildProcessHandle {
    const { id } = options
    const handle = new ChildProcessHandle(options, () => {
      if (this.handles.sealed) throw new Error(`Process ${id} cannot start during shutdown`)
      if (this.handles.get(id) !== handle) throw new Error(`Process ${id} is no longer registered`)
    })
    this.handles.register(id, handle)
    return handle
  }

  spawn(id: string, command: string, args: string[], options: SpawnOptions & { env: NodeJS.ProcessEnv }): ChildProcess {
    const handle = this.register({ id, command, args, detached: options.detached, forceOnWindows: true })
    return handle.spawnPrepared(options, () => this.handles.release(id, handle))
  }

  get(id: string): ChildProcessHandle | undefined {
    return this.handles.get(id)
  }

  async unregister(id: string): Promise<void> {
    const handle = this.handles.get(id)
    if (!handle) {
      return
    }

    if (handle.state === ProcessState.Starting) {
      try {
        await handle.start()
      } catch {
        // A failed start is terminal and safe to unregister.
      }
    }

    if (
      handle.state === ProcessState.Starting ||
      handle.state === ProcessState.Running ||
      handle.state === ProcessState.Stopping
    ) {
      throw new Error(`Cannot unregister process '${id}': process is currently active (${handle.state})`)
    }

    this.handles.release(id, handle)
  }

  protected async onStop(): Promise<void> {
    await this.handles.seal(async (handle) => {
      if (handle.skipOnStop) return
      try {
        await handle.stop()
      } catch (err) {
        this.logger.error(`Failed to stop process '${handle.id}'`, err as Error)
      }
    })
  }
}
