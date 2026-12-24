import { Mutex } from 'async-mutex'

import { application } from '@application'
import {
  type Action,
  type AppInfo,
  type AppSession,
  ComputerUse,
  ComputerUseError,
  type ComputerUseClient,
  type CoordinatedClient,
  createDesktopCoordinator,
  type ObserveInput,
  type PermissionStatus
} from '@cherrystudio/computer-use'
import { loggerService } from '@logger'
import { BaseService, Emitter, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { computerUseAppIconSchema, type ComputerUseControl, type ControlStatus } from '@shared/ipc/schemas/computerUse'

import { ComputerUseApproval, type ComputerUseAuthorization } from './ComputerUseApproval'

const logger = loggerService.withContext('ComputerUseService')

export type WindowClient = Pick<
  CoordinatedClient,
  'getAppState' | 'act' | 'getWindowInventory' | 'getWindowActivity' | 'queryControls'
> &
  Partial<Pick<CoordinatedClient, 'query'>>

export interface ComputerUseTask {
  readonly id: string
  readonly ownerId: string
  readonly label: string
  readonly signal?: AbortSignal
  readonly authorization?: ComputerUseAuthorization
  closed: boolean
}

interface AppControl {
  app: AppInfo
  status: ControlStatus
  session: Promise<AppSession>
  sessionId?: string
  stopping?: Promise<void>
}

interface ControlTask {
  context: ComputerUseTask
  abort: AbortController
  apps: Map<string, AppControl>
  client?: Promise<ComputerUseClient>
  windows?: WindowClient
  windowSearch?: WindowClient['query']
  inputGapError?: ComputerUseError
  closing?: Promise<void>
  cleanupUnconfirmed?: boolean
  detach: () => void
}

interface ControlOwner {
  label: string
  stopped: boolean
  blockedApps: Map<string, AppInfo>
}

export class ComputerUseControlError extends Error {
  constructor(
    readonly code:
      | 'CONTROL_DISABLED'
      | 'USER_STOPPED'
      | 'CLEANUP_UNCONFIRMED'
      | 'APP_BUSY'
      | 'TASK_CLOSED'
      | 'UNKNOWN_APP_SESSION',
    readonly effect: 'none' | 'possible' = 'none'
  ) {
    super(
      {
        CONTROL_DISABLED: 'Desktop control is disabled in Computer Use settings.',
        USER_STOPPED:
          'The user stopped desktop control. Only the user can allow it again through Cherry Studio desktop controls. Do not retry or bypass the stop.',
        CLEANUP_UNCONFIRMED:
          'Desktop runtime cleanup could not be confirmed. Control stays blocked until the user allows desktop control again; this is not a user-stop decision. Do not retry, reset or rebind to bypass it, and ask the user to acknowledge it in desktop controls.',
        APP_BUSY: 'Another control task owns this application. Do not bypass its ownership.',
        TASK_CLOSED: 'This control task has ended. Its application sessions and snapshots are no longer usable.',
        UNKNOWN_APP_SESSION: 'This application session does not belong to the current control task.'
      }[code]
    )
    this.name = 'ComputerUseControlError'
  }
}

@Injectable('ComputerUseService')
@ServicePhase(Phase.WhenReady)
export class ComputerUseService extends BaseService {
  readonly approvals = new ComputerUseApproval(() => {
    application.get('IpcApiService').broadcast('computer_use.approvals_changed', undefined)
  })
  private readonly desktop = new Mutex()
  private coordinator = this.createCoordinator()
  private readonly permissionMutex = new Mutex()
  private shutdown = new AbortController()
  private readonly tasks = new Map<string, ControlTask>()
  private readonly owners = new Map<string, ControlOwner>()
  private readonly appOwners = new Map<string, ControlTask>()
  private readonly changed = new Emitter<void>()
  readonly onControlsChanged = this.changed.event

  protected onInit(): void {
    this.shutdown = new AbortController()
    this.registerDisposable(
      this.onControlsChanged(() => {
        application.get('IpcApiService').broadcast('computer_use.controls_changed', this.getControls())
      })
    )
    if (process.platform === 'darwin') {
      for (const key of [
        'app.computer_use.agent_control.pointer_activity',
        'app.computer_use.agent_control.locked_use'
      ] as const) {
        this.registerDisposable(
          application.get('PreferenceService').subscribeChange(key, () => {
            void this.finishActiveTasks()
          })
        )
      }
    }
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('app.computer_use.agent_control.enabled', (enabled) => {
        if (!enabled) void this.stopAll()
      })
    )
  }

  createTask(
    ownerId: string,
    label: string,
    signal?: AbortSignal,
    authorization?: ComputerUseAuthorization
  ): ComputerUseTask {
    return { id: crypto.randomUUID(), ownerId, label, signal, authorization, closed: false }
  }

  async listApps(context: ComputerUseTask, signal?: AbortSignal) {
    const task = this.getTask(context)
    const client = await this.getClient(task)
    this.assertAvailable(task)
    const options = { signal: this.signal(task, signal) }
    const [apps, capabilities] = await Promise.all([client.listApps(options), client.getCapabilities(options)])
    return { apps, capabilities }
  }

  async openApp(
    context: ComputerUseTask,
    appId: string,
    signal?: AbortSignal,
    resolvedApp?: AppInfo
  ): Promise<AppSession> {
    const task = this.getTask(context)
    this.assertAvailable(task, appId)
    const owner = this.appOwners.get(appId)
    if (owner && owner !== task) throw new ComputerUseControlError('APP_BUSY')
    const app =
      resolvedApp ??
      (context.authorization?.current().bypass
        ? { id: appId, name: appId }
        : (await (await this.getClient(task)).listApps({ signal: this.signal(task, signal) })).find(
            (app) => app.id === appId
          ))
    if (!app) throw new ComputerUseError('TARGET_UNAVAILABLE', 'Application is no longer available')
    await this.approveApp(task, app, signal)
    this.assertAppAvailable(task, app)
    const current = this.appOwners.get(appId)
    if (current && current !== task) throw new ComputerUseControlError('APP_BUSY')
    let control = task.apps.get(appId)
    if (!control) {
      const pending = Promise.withResolvers<AppSession>()
      control = { app, status: 'opening', session: pending.promise }
      task.apps.set(appId, control)
      this.appOwners.set(appId, task)
      this.changed.fire()
      const opening = control
      void (async () => {
        try {
          const client = await this.getClient(task)
          this.assertAvailable(task, appId)
          const session = await client.openAppSession({ appId }, { signal: this.signal(task, signal) })
          if (!context.authorization?.current().bypass && app.identity && session.app.identity !== app.identity) {
            await client.stopAppSession({ appSessionId: session.id })
            throw new ComputerUseError('TARGET_UNAVAILABLE', 'Application identity changed before control was opened')
          }
          opening.app = session.app
          opening.sessionId = session.id
          if (opening.status === 'opening') opening.status = 'active'
          pending.resolve(session)
        } catch (error) {
          pending.reject(error)
          if (opening.status === 'opening') this.releaseApp(task, appId)
        } finally {
          this.changed.fire()
        }
      })()
    }
    const session = await control.session
    this.assertAvailable(task, appId)
    return session
  }

  async resolveApp(context: ComputerUseTask, query: string, signal?: AbortSignal, launch = true): Promise<AppSession> {
    const task = this.getTask(context)
    const client = await this.getClient(task)
    this.assertAvailable(task)
    const options = { signal: this.signal(task, signal) }
    const apps = await client.listApps(options)
    this.assertAvailable(task)
    const matches = apps.filter((app) => app.id === query || app.name.toLocaleLowerCase() === query.toLocaleLowerCase())
    if (matches.length > 1)
      throw new ComputerUseError(
        'TARGET_UNAVAILABLE',
        'Application name is ambiguous; use an ID from computer.listApps().'
      )
    let app: AppInfo | undefined = matches[0]
    let mayHaveLaunched = false
    try {
      if (!app) {
        this.assertAvailable(task, query)
        const blocked = this.owners.get(context.ownerId)?.blockedApps
        if ([...(blocked?.values() ?? [])].some((app) => app.name.toLocaleLowerCase() === query.toLocaleLowerCase()))
          throw new ComputerUseControlError('USER_STOPPED')
        if (launch) {
          const identity = await client.resolveAppIdentity({ query }, options)
          this.assertAppAvailable(task, { id: identity.id, name: identity.name, identity: identity.id })
          if ([...(blocked?.values() ?? [])].some((app) => !app.identity))
            throw new ComputerUseControlError('USER_STOPPED')
          await this.approveApp(task, { id: identity.id, name: identity.name, identity: identity.id }, signal)
          this.assertAppAvailable(task, { id: identity.id, name: identity.name, identity: identity.id })
          options.signal.throwIfAborted()
          const input = { query: identity.query, launch: true, expectedIdentity: identity.id }
          app = await this.dispatch(
            task,
            { id: identity.id, name: identity.name, identity: identity.id },
            options.signal,
            (signal) => client.resolveApp(input, { signal })
          )
          mayHaveLaunched = true
        } else {
          app = await client.resolveApp({ query, launch: false }, options)
        }
      }
      this.assertAppAvailable(task, app)
      return await this.openApp(context, app.id, signal, app)
    } catch (error) {
      if (mayHaveLaunched && error instanceof ComputerUseControlError)
        throw new ComputerUseControlError(error.code, 'possible')
      if (mayHaveLaunched && error instanceof ComputerUseError)
        throw new ComputerUseError(error.code, error.message, { effect: 'possible', cause: error })
      throw error
    }
  }

  private assertAppAvailable(task: ControlTask, app: AppInfo): void {
    this.assertAvailable(task, app.id)
    const matches = (other: AppInfo) =>
      (app.identity !== undefined && app.identity === other.identity) ||
      app.name.toLocaleLowerCase() === other.name.toLocaleLowerCase()
    if ([...(this.owners.get(task.context.ownerId)?.blockedApps.values() ?? [])].some(matches))
      throw new ComputerUseControlError('USER_STOPPED')
    for (const other of this.tasks.values()) {
      if (other !== task && [...other.apps.values()].some((control) => matches(control.app)))
        throw new ComputerUseControlError('APP_BUSY')
    }
  }

  async validateAppSession(context: ComputerUseTask, appSessionId: string, signal?: AbortSignal): Promise<void> {
    const task = this.getTask(context)
    await this.approveApp(task, this.getApp(task, appSessionId).app, signal)
  }

  private async approveApp(task: ControlTask, app: AppInfo, signal?: AbortSignal): Promise<void> {
    this.assertAppAvailable(task, app)
    await this.approvals.authorize(task.context.ownerId, app, task.context.authorization, this.signal(task, signal))
    this.signal(task, signal).throwIfAborted()
    this.assertAppAvailable(task, app)
  }

  async getAppState(context: ComputerUseTask, input: ObserveInput, signal?: AbortSignal) {
    const task = this.getTask(context)
    const control = this.getApp(task, input.appSessionId)
    await this.approveApp(task, control.app, signal)
    const client = await this.getClient(task)
    this.assertAvailable(task, control.app.id)
    return client.getAppState({ ...input, activation: 'never' }, { signal: this.signal(task, signal) })
  }

  // Only enter the shared desktop queue after consent. A queued request cannot reopen a prompt.
  private dispatch<T>(
    task: ControlTask,
    target: AppInfo | string,
    signal: AbortSignal,
    send: (signal: AbortSignal) => Promise<T>
  ) {
    return this.desktop.runExclusive(async () => {
      signal.throwIfAborted()
      this.assertAvailable(task)
      const app = typeof target === 'string' ? this.getApp(task, target).app : target
      this.assertAppAvailable(task, app)
      if (task.inputGapError) throw task.inputGapError
      const { authorization, ownerId } = task.context
      if (authorization?.current().bypass) return send(signal)
      const { identity } = app
      if (!identity || !this.approvals.hasGrant(ownerId, identity))
        throw new ComputerUseError(
          'PERMISSION_REQUIRED',
          'Application permission changed while waiting for desktop input.'
        )
      // The native worker may still be waiting for a quiet desktop after submission.
      const revoked = new AbortController()
      const unsubscribe = application.get('PreferenceService').subscribeChange('app.computer_use.approved_apps', () => {
        if (!this.approvals.hasGrant(ownerId, identity)) revoked.abort()
      })
      try {
        return await send(AbortSignal.any([signal, revoked.signal]))
      } finally {
        unsubscribe()
      }
    })
  }

  isReadOnly(context: ComputerUseTask): boolean {
    return Boolean(this.getTask(context).inputGapError)
  }

  windowClient(context: ComputerUseTask, appSessionId: string): WindowClient | undefined {
    const task = this.getTask(context)
    const client = task.windows
    if (!client) return
    const search = task.windowSearch
    const validate = async (id: string, signal?: AbortSignal) => {
      if (id !== appSessionId) throw new ComputerUseControlError('UNKNOWN_APP_SESSION')
      await this.validateAppSession(context, id, signal)
      return this.signal(task, signal)
    }
    return {
      getWindowInventory: async (input, options) =>
        client.getWindowInventory(input, { ...options, signal: await validate(input.appSessionId, options?.signal) }),
      getWindowActivity: async (input, options) =>
        client.getWindowActivity(input, { ...options, signal: await validate(input.appSessionId, options?.signal) }),
      query: search
        ? async (input, options) =>
            search(input, { ...options, signal: await validate(input.appSessionId, options?.signal) })
        : undefined,
      queryControls: async (input, options) =>
        client.queryControls(input, { ...options, signal: await validate(input.appSessionId, options?.signal) }),
      getAppState: async (input, options) =>
        client.getAppState(
          { ...input, activation: 'never' },
          { ...options, signal: await validate(input.appSessionId, options?.signal) }
        ),
      act: async (input, options) => {
        const call = await validate(input.appSessionId, options?.signal)
        return this.dispatch(task, appSessionId, call, (signal) =>
          client.act({ ...input, allowGlobalInput: this.allowsGlobalInput() }, { ...options, signal })
        )
      }
    }
  }

  async act(context: ComputerUseTask, action: Action, signal?: AbortSignal) {
    const task = this.getTask(context)
    const control = this.getApp(task, action.appSessionId)
    await this.approveApp(task, control.app, signal)
    const client = await this.getClient(task)
    return this.dispatch(task, action.appSessionId, this.signal(task, signal), (current) =>
      client.act({ ...action, allowGlobalInput: this.allowsGlobalInput() }, { signal: current })
    )
  }

  async perform(context: ComputerUseTask, action: Action, signal?: AbortSignal) {
    const task = this.getTask(context)
    const control = this.getApp(task, action.appSessionId)
    await this.approveApp(task, control.app, signal)
    const client = await this.getClient(task)
    return this.dispatch(task, action.appSessionId, this.signal(task, signal), (current) => {
      const options = { signal: current, ...(task.windows && { includeDelivery: true }) }
      const input = { ...action, allowGlobalInput: this.allowsGlobalInput() }
      return client.perform(input, options)
    })
  }

  getControls(): ComputerUseControl[] {
    const controls: ComputerUseControl[] = []
    for (const [ownerId, owner] of this.owners) {
      const apps = new Map<string, ComputerUseControl>()
      for (const app of owner.blockedApps.values())
        apps.set(app.id, {
          ownerId,
          label: owner.label,
          appId: app.id,
          appName: app.name,
          appIdentity: app.identity,
          status: 'stopped'
        })
      for (const task of this.tasks.values()) {
        if (task.context.ownerId !== ownerId) continue
        for (const control of task.apps.values())
          apps.set(control.app.id, {
            ownerId,
            label: owner.label,
            appId: control.app.id,
            appName: control.app.name,
            appIdentity: control.app.identity,
            status: control.status
          })
      }
      if (owner.stopped) {
        const tasks = [...this.tasks.values()].filter((task) => task.context.ownerId === ownerId)
        controls.push({
          ownerId,
          label: owner.label,
          status: tasks.some((task) => task.cleanupUnconfirmed)
            ? 'unconfirmed'
            : tasks.some((task) => task.closing)
              ? 'stopping'
              : 'stopped'
        })
      }
      controls.push(...apps.values())
    }
    return controls
  }

  async stopApp(ownerId: string, appId: string): Promise<void> {
    this.approvals.cancel(ownerId, appId)
    const owner = this.owners.get(ownerId)
    if (!owner) return
    const task = this.appOwners.get(appId)
    const control = task?.context.ownerId === ownerId ? task.apps.get(appId) : undefined
    owner.blockedApps.set(appId, control?.app ?? { id: appId, name: appId })
    if (!task || !control) {
      this.changed.fire()
      return
    }
    if (control.stopping) return control.stopping
    control.status = 'stopping'
    this.changed.fire()
    control.stopping = (async () => {
      try {
        const session = await control.session.catch(() => undefined)
        if (session) {
          const client = await this.getClient(task)
          await client.stopAppSession({ appSessionId: session.id })
        }
        this.releaseApp(task, appId)
      } catch (error) {
        control.status = 'unconfirmed'
        logger.error('Application control cleanup unconfirmed', { ownerId, appId, error })
        await this.finishTask(task.context)
      } finally {
        this.changed.fire()
      }
    })()
    return control.stopping
  }

  private createCoordinator() {
    const coordinator = createDesktopCoordinator()
    coordinator.cleanupUnconfirmed.addEventListener('abort', () => void this.finishActiveTasks(), { once: true })
    return coordinator
  }

  private async finishActiveTasks(): Promise<void> {
    await Promise.all([...this.tasks.values()].map((task) => this.finishTask(task.context)))
  }

  async stopAll(): Promise<void> {
    for (const task of this.tasks.values()) {
      const owner = this.owners.get(task.context.ownerId)!
      for (const [appId, control] of task.apps) owner.blockedApps.set(appId, control.app)
      owner.stopped = true
    }
    await this.finishActiveTasks()
    this.changed.fire()
  }

  allowControl(ownerId: string, appId?: string): void {
    const owner = this.owners.get(ownerId)
    if (!owner) return
    // `unconfirmed` is terminal: such a task never changes state on its own, so treating it like the
    // transient `stopping` status makes the user's acknowledgement a no-op and leaves control blocked
    // until the whole application restarts. A failed cleanup also leaves a settled `closing` promise
    // behind, which must not be mistaken for work still in flight.
    const stillClosing = [...this.tasks.values()].some(
      (task) =>
        task.context.ownerId === ownerId &&
        !task.cleanupUnconfirmed &&
        (task.closing ||
          [...task.apps.values()].some((app) => (!appId || app.app.id === appId) && app.status === 'stopping'))
    )
    if (stillClosing) return
    // The user takes responsibility for a runtime whose cleanup could not be confirmed. Drop those tasks so
    // that their applications stop being reserved by a session that no longer exists.
    for (const task of [...this.tasks.values()]) {
      if (task.context.ownerId !== ownerId || !task.cleanupUnconfirmed) continue
      if (appId && !task.apps.has(appId)) continue
      for (const id of [...task.apps.keys()]) this.releaseApp(task, id)
      this.tasks.delete(task.context.id)
      logger.warn('Computer Use control released after unconfirmed cleanup', { ownerId, appId })
    }
    if (appId) owner.blockedApps.delete(appId)
    else {
      owner.stopped = false
      owner.blockedApps.clear()
    }
    this.changed.fire()
  }

  finishTask(context: ComputerUseTask): Promise<void> {
    context.closed = true
    const task = this.tasks.get(context.id)
    if (!task || task.cleanupUnconfirmed) return Promise.resolve()
    if (task.closing) return task.closing
    task.detach()
    task.abort.abort()
    for (const control of task.apps.values()) if (control.status !== 'unconfirmed') control.status = 'stopping'
    task.closing = (async () => {
      try {
        const client = await task.client?.catch(() => undefined)
        await client?.close()
        this.releaseTask(task, true)
      } catch (error) {
        this.releaseTask(task, false)
        logger.error('Computer Use task cleanup unconfirmed', { ownerId: context.ownerId, error })
      }
    })()
    this.changed.fire()
    return task.closing
  }

  private getTask(context: ComputerUseTask): ControlTask {
    this.assertCleanupConfirmed(context.ownerId)
    if (context.closed) throw new ComputerUseControlError('TASK_CLOSED')
    context.signal?.throwIfAborted()
    let task = this.tasks.get(context.id)
    if (!task) {
      task = { context, abort: new AbortController(), apps: new Map(), detach: () => {} }
      if (!this.owners.has(context.ownerId))
        this.owners.set(context.ownerId, { label: context.label, stopped: false, blockedApps: new Map() })
      this.assertAvailable(task)
      this.tasks.set(context.id, task)
      const abort = () => {
        void this.finishTask(context)
      }
      context.signal?.addEventListener('abort', abort, { once: true })
      task.detach = () => context.signal?.removeEventListener('abort', abort)
    }
    this.assertAvailable(task)
    return task
  }

  private getApp(task: ControlTask, appSessionId: string): AppControl {
    const control = [...task.apps.values()].find((app) => app.sessionId === appSessionId)
    if (!control) throw new ComputerUseControlError('UNKNOWN_APP_SESSION')
    this.assertAvailable(task, control.app.id)
    return control
  }

  private assertAvailable(task: ControlTask, appId?: string): void {
    this.shutdown.signal.throwIfAborted()
    if (!application.get('PreferenceService').get('app.computer_use.agent_control.enabled'))
      throw new ComputerUseControlError('CONTROL_DISABLED')
    const owner = this.owners.get(task.context.ownerId)
    this.assertCleanupConfirmed(task.context.ownerId)
    if (owner?.stopped || (appId && owner?.blockedApps.has(appId))) throw new ComputerUseControlError('USER_STOPPED')
    if (task.context.closed) throw new ComputerUseControlError('TASK_CLOSED')
    task.abort.signal.throwIfAborted()
  }

  private allowsGlobalInput(): boolean {
    return application.get('PreferenceService').get('app.computer_use.agent_control.global_input')
  }

  private assertCleanupConfirmed(ownerId: string): void {
    if (this.coordinator.cleanupUnconfirmed.aborted) {
      // Other runtimes must drain and every failed cleanup must be acknowledged before accepting new work.
      if (this.tasks.size) throw new ComputerUseControlError('CLEANUP_UNCONFIRMED')
      this.coordinator = this.createCoordinator()
    }
    if ([...this.tasks.values()].some((task) => task.context.ownerId === ownerId && task.cleanupUnconfirmed))
      throw new ComputerUseControlError('CLEANUP_UNCONFIRMED')
  }

  private signal(task: ControlTask, call?: AbortSignal): AbortSignal {
    return AbortSignal.any([task.abort.signal, this.shutdown.signal, ...(call ? [call] : [])])
  }

  private getClient(task: ControlTask): Promise<ComputerUseClient> {
    if (task.client) return task.client
    const wayland =
      process.platform === 'linux' && (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland')
    const preferences = application.get('PreferenceService')
    const pointerActivity =
      process.platform === 'darwin' && preferences.get('app.computer_use.agent_control.pointer_activity')
    const lockedUse = process.platform === 'darwin' && preferences.get('app.computer_use.agent_control.locked_use')
    const start = {
      runtimePath: application.getPath('feature.computer_use.runtime'),
      ...(!wayland && {
        taskOptions: {
          inputGap: { quietMs: 500, maxWaitMs: 2000 },
          ...(pointerActivity && { pointerActivity: true as const }),
          ...(lockedUse && { lockedUse: true })
        }
      })
    }
    const options = { signal: this.signal(task) }
    const starting = ComputerUse.start(start, options).catch((error: unknown) => {
      // X11 may lack MIT-SCREEN-SAVER. Keep this task read-only when idle detection cannot start.
      if (
        process.platform !== 'linux' ||
        !start.taskOptions ||
        !(error instanceof ComputerUseError) ||
        !['INPUT_ACTIVITY_UNKNOWN', 'UNSUPPORTED_CAPABILITY'].includes(error.code) ||
        error.effect !== 'none' ||
        error.cleanup === 'unconfirmed'
      )
        throw error
      this.assertAvailable(task)
      task.inputGapError = error
      return ComputerUse.start({ runtimePath: start.runtimePath }, options)
    })
    task.client = starting
      .then(async (client) => {
        client.onClosed(({ cleanup }) => this.releaseTask(task, cleanup === 'complete'))
        try {
          const { capabilities } = await client.getCapabilities(options)
          const available = new Set<string>(
            capabilities.filter((c) => c.availability.status === 'available').map((c) => c.name)
          )
          if (available.has('getWindowInventory') && available.has('windowSelection')) {
            const coordinated = await this.coordinator.attach(client, options)
            task.windows = coordinated
            if (available.has('query')) task.windowSearch = coordinated.query.bind(coordinated)
            return coordinated
          }
        } catch (error) {
          await client.close()
          throw error
        }
        return client
      })
      .catch((error: unknown) => {
        if (error instanceof ComputerUseError && error.cleanup === 'unconfirmed') this.releaseTask(task, false)
        throw error
      })
    return task.client
  }

  private releaseApp(task: ControlTask, appId: string): void {
    task.apps.delete(appId)
    if (this.appOwners.get(appId) === task) this.appOwners.delete(appId)
  }

  private releaseTask(task: ControlTask, confirmed: boolean): void {
    // A later finish or a late close notification cannot clear a failure or resurrect an acknowledged task.
    if (this.tasks.get(task.context.id) !== task || task.cleanupUnconfirmed) return
    task.context.closed = true
    task.detach()
    task.abort.abort()
    if (confirmed) {
      for (const appId of task.apps.keys()) this.releaseApp(task, appId)
      this.tasks.delete(task.context.id)
      const owner = this.owners.get(task.context.ownerId)
      if (
        owner &&
        !owner.stopped &&
        !owner.blockedApps.size &&
        ![...this.tasks.values()].some((other) => other.context.ownerId === task.context.ownerId)
      )
        this.owners.delete(task.context.ownerId)
    } else {
      task.cleanupUnconfirmed = true
      this.owners.get(task.context.ownerId)!.stopped = true
      for (const control of task.apps.values()) control.status = 'unconfirmed'
    }
    this.changed.fire()
  }

  getAppIcon(identity: string) {
    return this.withStandaloneClient(async (client) => {
      const result: unknown = await client.getAppIcon({ identity }, { signal: this.shutdown.signal })
      return computerUseAppIconSchema.parse(result)
    })
  }

  getPermissionStatus() {
    return this.withStandaloneClient(async (client) =>
      this.permissionFeatures(client, await client.getPermissionStatus({ signal: this.shutdown.signal }))
    )
  }

  requestPermissions(ids: [string, ...string[]]) {
    return this.withStandaloneClient(async (client) =>
      this.permissionFeatures(client, await client.requestPermissions({ ids }, { signal: this.shutdown.signal }))
    )
  }

  private async permissionFeatures(client: ComputerUseClient, status: PermissionStatus) {
    if (process.platform !== 'darwin') return status
    const { capabilities } = await client.getCapabilities({ signal: this.shutdown.signal })
    const available = (name: string) =>
      capabilities.some((c) => c.name === name && c.availability.status === 'available')
    return { ...status, features: { pointerActivity: available('pointerActivity'), lockedUse: available('lockedUse') } }
  }

  protected async onStop(): Promise<void> {
    this.shutdown.abort()
    this.approvals.clear()
    await Promise.all([this.permissionMutex.waitForUnlock(), this.stopAll()])
  }

  protected onDestroy(): void {
    this.changed.dispose()
  }

  private withStandaloneClient<T>(run: (client: ComputerUseClient) => Promise<T>): Promise<T> {
    return this.permissionMutex.runExclusive(async () => {
      this.shutdown.signal.throwIfAborted()
      // Requests retain the helper until onboarding closes; later queries use fresh permission preflight.
      const client = await ComputerUse.start(
        { runtimePath: application.getPath('feature.computer_use.runtime') },
        { signal: this.shutdown.signal }
      )
      try {
        return await run(client)
      } finally {
        await client.close()
      }
    })
  }
}
