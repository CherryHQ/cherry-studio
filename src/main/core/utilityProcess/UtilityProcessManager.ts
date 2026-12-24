import { randomUUID } from 'node:crypto'

import { app } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

import { validateUtilityProcessDefinition } from './defineUtilityProcess'
import { electronProcessAdapter } from './host/electronProcessAdapter'
import { ProcessHost, type ProcessHostDeps } from './host/ProcessHost'
import type {
  UtilityProcessClient,
  UtilityProcessContract,
  UtilityProcessDefinition,
  UtilityProcessInstance,
  UtilityProcessInstanceOptions
} from './types'
import { UtilityProcessError } from './UtilityProcessError'

export type UtilityProcessManagerDeps = ProcessHostDeps

/**
 * Owns one ProcessHost per registered definition and hands consumers typed clients.
 * Nothing spawns until the first `request()`; every live process is stopped on `onStop`.
 * Clients never expose forks, pids, ports, or generations.
 */
@Injectable('UtilityProcessManager')
@ServicePhase(Phase.WhenReady)
export class UtilityProcessManager extends BaseService {
  private readonly definitions = new Map<string, UtilityProcessDefinition<any, any>>()
  private readonly deps: ProcessHostDeps
  /** Retained across restart until both the child and every queued maintenance operation finish. */
  private readonly hosts = new Map<string, ProcessHost<any, any>>()
  private readonly clients = new WeakMap<UtilityProcessDefinition<any, any>, UtilityProcessClient<any>>()
  /** False outside onInit..onStop: requests fail fast instead of spawning into a shutdown. */
  private accepting = false

  constructor(deps: Partial<UtilityProcessManagerDeps> = {}) {
    super()
    this.deps = {
      adapter: deps.adapter ?? electronProcessAdapter,
      logger: deps.logger ?? loggerService.withContext('UtilityProcessManager'),
      resolveEntry: deps.resolveEntry ?? ((entry) => application.getPath('app.utility_process', `${entry}.js`)),
      getTempDir: deps.getTempDir ?? (() => application.getPath('app.temp'))
    }
  }

  /**
   * Registers a definition, normally from the consumer service's `onInit` (declare
   * `@DependsOn(['UtilityProcessManager'])`). The same object again is a no-op, so a service
   * restart is safe; a different object with the same id is refused.
   */
  register<Contract extends UtilityProcessContract, InitData>(
    definition: UtilityProcessDefinition<Contract, InitData>
  ): void {
    validateUtilityProcessDefinition(definition)
    const existing = this.definitions.get(definition.id)
    if (existing === definition) return
    if (existing !== undefined) {
      throw new Error(`utility process '${definition.id}' is already registered with a different definition object`)
    }
    this.definitions.set(definition.id, definition)
  }

  /** Inspect residency without spawning a process or extending its idle deadline. */
  isRunning<Contract extends UtilityProcessContract, InitData>(
    definition: UtilityProcessDefinition<Contract, InitData>
  ): boolean {
    return this.definitions.get(definition.id) === definition && !!this.hosts.get(definition.id)?.isRunning
  }

  /** Returns the cached client for a registered definition; accepts only the registered object itself. */
  client<Contract extends UtilityProcessContract, InitData>(
    definition: UtilityProcessDefinition<Contract, InitData>
  ): UtilityProcessClient<Contract> {
    if (this.definitions.get(definition.id) !== definition) {
      throw new Error(
        `utility process '${definition.id}' is not registered; call register() from the consumer's onInit`
      )
    }
    const cached = this.clients.get(definition)
    if (cached !== undefined) return cached as UtilityProcessClient<Contract>
    const client: UtilityProcessClient<Contract> = {
      setIdleTimeoutMs: (timeoutMs) => this.hostFor(definition).setIdleTimeoutMs(timeoutMs),
      request: async (method, input, options) => {
        if (!this.accepting) {
          throw new UtilityProcessError(
            'PROCESS_BLOCKED',
            `utility process '${definition.id}': manager is not running`,
            {
              processId: definition.id
            }
          )
        }
        return this.hostFor(definition).request(method, input, options)
      },
      openStream: async (method, input, options) => {
        if (!this.accepting)
          throw new UtilityProcessError('PROCESS_BLOCKED', 'Utility process manager is not running', {
            processId: definition.id
          })
        return this.hostFor(definition).openStream(method, input, options)
      },
      stop: (options) => this.hosts.get(definition.id)?.stop(options) ?? Promise.resolve(),
      withStopped: async (operation, options) => this.hostFor(definition).withStopped(operation, options)
    }
    this.clients.set(definition, client)
    return client
  }

  /** Creates an independently owned process; disposing it permanently closes this client. */
  createInstance<Contract extends UtilityProcessContract, InitData>(
    definition: UtilityProcessDefinition<Contract, InitData>,
    options: UtilityProcessInstanceOptions<InitData> = {}
  ): UtilityProcessInstance<Contract> {
    if (this.definitions.get(definition.id) !== definition || !this.accepting) {
      throw new Error('Utility process definition is not registered or manager is stopped')
    }
    const id = randomUUID()
    const key = `${definition.id}:${id}`
    const instanceDefinition =
      options.createInitData === undefined ? definition : { ...definition, createInitData: options.createInitData }
    const host = new ProcessHost(instanceDefinition, this.deps, id, options.restart)
    this.hosts.set(key, host)
    let disposed = false
    return {
      setIdleTimeoutMs: (timeoutMs) => host.setIdleTimeoutMs(timeoutMs),
      request: async (method, input, options) => {
        if (disposed || !this.accepting) throw new Error('Utility process instance is closed')
        return host.request(method, input, options)
      },
      openStream: async (method, input, options) => {
        if (disposed || !this.accepting) throw new Error('Utility process instance is closed')
        return host.openStream(method, input, options)
      },
      stop: (options) => host.stop(options),
      withStopped: async (operation, options) => {
        if (disposed || !this.accepting) throw new Error('Utility process instance is closed')
        return host.withStopped(operation, options)
      },
      dispose: async () => {
        disposed = true
        host.retireWhenQuiescent(() => {
          if (this.hosts.get(key) === host) this.hosts.delete(key)
        })
        await host.dispose()
      }
    }
  }

  protected onInit(): void {
    this.accepting = true
    const onChildProcessGone = (_event: Electron.Event, details: Electron.Details): void => {
      if (details.type !== 'Utility') return
      for (const host of this.hosts.values()) {
        host.noteChildProcessGone({
          reason: details.reason,
          exitCode: details.exitCode,
          serviceName: details.serviceName
        })
      }
    }
    app.on('child-process-gone', onChildProcessGone)
    this.registerDisposable(() => app.off('child-process-gone', onChildProcessGone))
  }

  protected async onStop(): Promise<void> {
    await this.disposeHosts()
  }

  protected async onDestroy(): Promise<void> {
    await this.disposeHosts()
  }

  private hostFor(definition: UtilityProcessDefinition<any, any>): ProcessHost<any, any> {
    const existing = this.hosts.get(definition.id)
    if (existing !== undefined) return existing
    const host = new ProcessHost(definition, this.deps)
    this.hosts.set(definition.id, host)
    return host
  }

  /** Process shutdown is bounded; host retirement also waits for maintenance without extending that budget. */
  private async disposeHosts(): Promise<void> {
    this.accepting = false
    const hosts = [...this.hosts.entries()]
    for (const [id, host] of hosts) {
      host.retireWhenQuiescent(() => {
        if (this.hosts.get(id) === host) this.hosts.delete(id)
      })
    }
    await Promise.allSettled(hosts.map(([, host]) => host.dispose()))
  }
}
