import { randomUUID } from 'node:crypto'

import { mapWorkerSlots, workerSlots } from '@cherrystudio/agent-plugin-format/workerSlots'
import { collectGenUiIssues } from '@cherrystudio/gen-ui-protocol'
import { isDefinedPluginEvent } from '@cherrystudio/plugin-sdk'
import type {
  PageWindowAction,
  PluginEventToken,
  SurfaceAction,
  SurfaceEventTarget,
  SurfaceProvider,
  SurfaceReader,
  SurfaceScope,
  SurfacePageRequest
} from '@cherrystudio/plugin-sdk/server'
import { loggerService } from '@logger'
import type { EventPayload, WindowId } from '@shared/ipc/types'
import {
  type PublishedDeclaration,
  type PageRoute,
  type SurfaceWorkers,
  matchesWorkerSlots,
  surfaceSnapshot,
  surfaceStatus,
  surfaceDeclaration,
  surfaceSelectionKey
} from '@shared/utils/pluginSurfaces'

import { WorkspaceChoices } from './WorkspaceChoices'

const logger = loggerService.withContext('SurfacePublication')

interface Owner {
  windowId: WindowId
  instance: string
}
interface View {
  controller: AbortController
  pending?: AbortController
  subscription?: AbortController
  owner: Owner
  scope: SurfaceScope
  revision: number
  bindings: Map<string, SurfaceAction>
}

/** Owned by one plugin activation. Neither targets nor account identities cross the renderer boundary. */
export class SurfacePublication {
  readonly declaration
  readonly workspace?: WorkspaceChoices
  private readonly views = new Map<string, View>()
  private readonly lifetime = new AbortController()
  private accountLifetime = new AbortController()
  private readonly selecting = new Map<string, AbortController>()
  private readonly selections = new Map<string, { token: string; windowId: WindowId; action: SurfaceAction }>()
  private readonly openPages = new Map<AbortSignal, { request: SurfacePageRequest; notify: () => void }>()
  private approvedWorkers?: SurfaceWorkers
  private workerExpiry?: ReturnType<typeof setTimeout>
  private account?: string
  private sequence = 0
  private observed = 0

  constructor(
    private readonly provider: SurfaceProvider,
    private readonly pageHtml?: string,
    private readonly onReset: (documentsOnly?: boolean) => void = () => {},
    private readonly allows?: (operation: string) => boolean,
    private readonly onChange?: (owner: Owner) => void
  ) {
    this.declaration = surfaceDeclaration.parse(provider.declaration)
    if (Boolean(this.declaration.setup) !== Boolean(provider.readStatus)) throw new Error('Missing setup provider')
    if (Boolean(this.declaration.workspace) !== Boolean(provider.workspace))
      throw new Error('Missing workspace provider')
    if ((this.declaration.panel || this.declaration.launchpad.length) && !pageHtml?.trim())
      throw new Error('Missing packaged page')
    if (provider.workspace)
      this.workspace = new WorkspaceChoices(provider.workspace, (signal) =>
        this.identify(AbortSignal.any([signal, this.lifetime.signal]), undefined, true)
      )
  }

  get workers() {
    return this.approvedWorkers
  }

  setWorkers(workers: SurfaceWorkers, expiresAt: number) {
    clearTimeout(this.workerExpiry)
    if (this.lifetime.signal.aborted) return false
    const remaining = expiresAt - Date.now()
    const next = remaining > 0 ? workers : undefined
    if (next) {
      if (!matchesWorkerSlots(this.declaration, workers)) throw new Error('Wrong Worker contribution')
      this.workerExpiry = setTimeout(() => this.setWorkers(workers, expiresAt), Math.min(remaining, 2_147_483_647))
      this.workerExpiry.unref()
    }
    if (next === this.workers) return false
    this.approvedWorkers = next
    this.onReset(true)
    return true
  }

  private async identify(signal: AbortSignal, starting?: View, refresh = false) {
    signal.throwIfAborted()
    const ticket = ++this.sequence
    const identity = await this.provider.identity(signal, refresh)
    signal.throwIfAborted()
    if (!identity || (ticket < this.observed && identity !== this.account)) throw new Error('Stale account')
    this.observed = Math.max(ticket, this.observed)
    if (identity === this.account) return
    const changed = this.account !== undefined
    this.account = identity
    if (changed) {
      for (const view of this.views.values()) if (view !== starting) this.release(view.owner)
      this.selections.clear()
      this.workspace?.clear()
      this.accountLifetime.abort()
      this.accountLifetime = new AbortController()
      if (starting) {
        starting.bindings.clear()
        starting.revision = 0
      }
      this.onReset()
    }
  }

  async readStatus(locale: string, signal: AbortSignal) {
    if (!this.provider.readStatus) throw new Error('No setup provider')
    signal = AbortSignal.any([signal, this.lifetime.signal])
    await this.identify(signal, undefined, true)
    signal = AbortSignal.any([signal, this.accountLifetime.signal])
    signal.throwIfAborted()
    const status = await this.provider.readStatus(locale, signal)
    await this.identify(signal)
    signal.throwIfAborted()
    return surfaceStatus.parse(status)
  }

  async read(owner: Owner, scope: SurfaceScope, signal: AbortSignal) {
    this.lifetime.signal.throwIfAborted()
    const { instance, windowId } = owner
    const previous = this.views.get(instance)
    if (
      previous &&
      (previous.owner.windowId !== windowId ||
        previous.scope.sessionId !== scope.sessionId ||
        previous.scope.workspacePath !== scope.workspacePath ||
        previous.scope.workspaceId !== scope.workspaceId ||
        previous.scope.environmentId !== scope.environmentId ||
        previous.scope.locale !== scope.locale)
    )
      throw new Error('Wrong surface owner')
    const view: View = previous ?? {
      controller: new AbortController(),
      owner,
      scope: Object.freeze({ ...scope }),
      revision: 0,
      bindings: new Map()
    }
    this.views.set(instance, view)
    // A refresh supersedes the previous request, but the displayed revision is still interactive.
    view.pending?.abort()
    view.subscription?.abort()
    const request = new AbortController()
    view.pending = request
    signal = AbortSignal.any([signal, this.lifetime.signal, view.controller.signal, request.signal])
    try {
      await this.identify(signal, view)
      signal.throwIfAborted()
      const subscription = new AbortController()
      view.subscription = subscription
      const visible = AbortSignal.any([
        this.lifetime.signal,
        view.controller.signal,
        subscription.signal,
        this.accountLifetime.signal
      ])
      let queued = false
      const result = await this.provider.read(view.scope, signal, {
        signal: visible,
        changed: () => {
          if (visible.aborted || queued) return
          queued = true
          queueMicrotask(() => {
            queued = false
            if (!visible.aborted) this.onChange?.(owner)
          })
        }
      })
      await this.identify(signal)
      signal.throwIfAborted()
      const { actions, viewProps, ...reading } = parseSurfaceSnapshot(this.declaration, result)
      const workers = this.workers
      const props = viewProps && workers && mapWorkerSlots((slot) => workers[slot] && viewProps[slot])
      view.bindings = new Map(actions.map((action) => [action.ref, action]))
      view.revision = ++this.sequence
      return { ...reading, viewProps: props, revision: view.revision, refs: [...view.bindings.keys()] }
    } catch (error) {
      if (this.views.get(instance) === view && view.pending === request) {
        // Retire the failed reading's actions, but the mounted slot can still recover on a later event.
        view.controller.abort()
        view.controller = new AbortController()
        view.bindings.clear()
        view.revision = 0
      }
      throw error
    } finally {
      if (view.pending === request) view.pending = undefined
    }
  }

  async resolve(owner: Owner, revision: number, ref: string, signal: AbortSignal) {
    const view = this.views.get(owner.instance)
    const action = view?.bindings.get(ref)
    if (!action || !view || view.owner.windowId !== owner.windowId || view.revision !== revision)
      throw new Error('Unknown surface action')
    await this.identify(AbortSignal.any([signal, this.lifetime.signal, view.controller.signal]), undefined, true)
    if (this.views.get(owner.instance) !== view || view.revision !== revision) throw new Error('Stale action')
    return action
  }

  async select(owner: Owner, revision: number, ref: string, signal: AbortSignal) {
    const view = this.views.get(owner.instance)
    if (!view || view.revision !== revision || view.owner.windowId !== owner.windowId) throw new Error('Stale action')
    const key = surfaceSelectionKey(view.scope, owner.windowId)
    this.selecting.get(key)?.abort()
    const pending = new AbortController()
    this.selecting.set(key, pending)
    signal = AbortSignal.any([signal, pending.signal])
    try {
      const action = await this.resolve(owner, revision, ref, signal)
      signal.throwIfAborted()
      if (this.views.get(owner.instance) !== view || view.revision !== revision) throw new Error('Stale action')
      if (this.provider.rememberSelection) {
        const guard = AbortSignal.any([
          signal,
          this.lifetime.signal,
          this.accountLifetime.signal,
          view.controller.signal
        ])
        await this.provider.rememberSelection(view.scope.sessionId, action, guard)
        guard.throwIfAborted()
        if (view.revision !== revision) throw new Error('Stale action')
      }
      const token = randomUUID()
      this.selections.set(key, { token, windowId: owner.windowId, action })
      return token
    } finally {
      if (this.selecting.get(key) === pending) this.selecting.delete(key)
    }
  }

  // Guest data stays isolated, so the host cannot tell whether the page contains unsaved edits.
  trackPage(signal: AbortSignal, notify: () => void, request: SurfacePageRequest) {
    signal.throwIfAborted()
    this.openPages.set(signal, { request, notify })
    signal.addEventListener('abort', () => this.openPages.delete(signal), { once: true })
  }

  invalidate() {
    for (const { notify } of this.openPages.values()) notify()
  }

  onEvent(event: EventPayload<'plugin.event'>, own: boolean, refresh: (owner: Owner) => void) {
    if (!own && (event.visibility !== 'public' || !this.provider.shouldRefresh)) return
    const matches = <T>(token: PluginEventToken<T>, match?: (payload: T) => boolean) =>
      isDefinedPluginEvent(token) &&
      token.pluginId === event.pluginId &&
      token.event === event.event &&
      token.visibility === event.visibility &&
      (!match || match(event.payload as T))
    const affected = (target: SurfaceEventTarget) => {
      const { scope } = event
      if (scope?.sessionId && scope.sessionId !== target.scope?.sessionId) return false
      if (scope?.workspaceId && scope.workspaceId !== target.scope?.workspaceId) return false
      if (scope?.workspacePath && scope.workspacePath !== target.scope?.workspacePath) return false
      try {
        return this.provider.shouldRefresh?.(target, matches) ?? (own && !!event.source)
      } catch (error) {
        logger.warn('Plugin event filter failed', error as Error)
        return own
      }
    }
    for (const view of this.views.values()) {
      if (
        affected({
          scope: view.scope,
          actions: view.revision && !view.pending ? [...view.bindings.values()] : undefined
        })
      )
        refresh(view.owner)
    }
    for (const { request, notify } of this.openPages.values()) if (affected(request)) notify()
  }

  get hasPages() {
    return this.openPages.size > 0
  }

  async openPage(windowId: WindowId, source: PageRoute, signal: AbortSignal) {
    await this.identify(AbortSignal.any([signal, this.lifetime.signal]))
    let request: SurfacePageRequest
    if (source.kind !== 'launchpad' && this.declaration.panel?.requiresWorkspace && !source.scope.workspacePath)
      throw new Error('Workspace required')
    if (source.kind === 'selection') {
      const { scope, token } = source
      const selection = this.selections.get(surfaceSelectionKey(scope, windowId))
      if (!selection || selection.token !== token) throw new Error('Unknown selection')
      const { route, target } = selection.action
      request = { route, target, scope, locale: scope.locale }
    } else if (source.kind === 'header') {
      const header = this.declaration.header
      if (!header?.route) throw new Error('Missing header')
      request = { route: header.route, scope: source.scope, locale: source.scope.locale, target: {} }
    } else {
      if (!this.declaration.launchpad.some((item) => item.route === source.route))
        throw new Error('Unknown launchpad route')
      request = { route: source.route, locale: source.locale, target: {} }
    }
    const lifetime = AbortSignal.any([this.lifetime.signal, this.accountLifetime.signal])
    const read = async (signal: AbortSignal, query?: string, retry = false, reader?: SurfaceReader) => {
      signal = AbortSignal.any([signal, lifetime])
      await this.identify(signal)
      signal.throwIfAborted()
      if (retry) await this.provider.refreshPage?.(request)
      const data = await this.provider.readPage?.({ ...request, ...(query && { query }) }, signal, reader)
      await this.identify(signal)
      signal.throwIfAborted()
      return data
    }
    const revalidate = async (operation: AbortSignal, action?: PageWindowAction) => {
      const signal = AbortSignal.any([operation, lifetime])
      await this.identify(signal, undefined, true)
      signal.throwIfAborted()
      if (action && this.allows && action.kind !== 'link') {
        const permission = {
          workspace: 'workspace.register',
          conversation: 'agent.conversation.embed',
          'open-session': 'agent.sessions.get',
          'delete-session': 'agent.sessions.archive'
        }[action.kind]
        if (!this.allows(permission)) throw new Error('Page operation not granted')
        if (action.kind === 'conversation' && !this.allows('agent.context.provide'))
          return { ...action, context: undefined }
      }
      return action
    }
    const query = async (model: unknown, input: unknown, operation: AbortSignal, reader?: SurfaceReader) => {
      if (!this.provider.queryPage) throw new Error('Unsupported page query')
      const signal = AbortSignal.any([operation, lifetime])
      await revalidate(signal)
      const data = await this.provider.queryPage(request, model, input, signal, reader)
      await revalidate(signal)
      return data
    }
    const prepare = async (model: unknown, intent: unknown, signal: AbortSignal) => {
      if (!this.provider.preparePageAction) throw new Error('Read-only page')
      signal = AbortSignal.any([signal, lifetime])
      signal.throwIfAborted()
      const action = await this.provider.preparePageAction(request, model, intent, signal)
      signal.throwIfAborted()
      return action
    }
    const refresh = (model: unknown, focus?: string) => this.provider.refreshPage?.(request, model, focus)
    return { request, lifetime, html: this.pageHtml!, read, query, prepare, revalidate, refresh }
  }

  release(owner: Owner) {
    const view = this.views.get(owner.instance)
    if (view?.owner.windowId !== owner.windowId) return
    this.views.delete(owner.instance)
    view.controller.abort()
  }

  releaseWindow(windowId: WindowId) {
    this.workspace?.clear(windowId)
    for (const [key, selection] of this.selections) if (selection.windowId === windowId) this.selections.delete(key)
    for (const { owner } of this.views.values()) if (owner.windowId === windowId) this.release(owner)
  }

  dispose() {
    clearTimeout(this.workerExpiry)
    this.lifetime.abort()
    this.workspace?.clear()
    this.selections.clear()
    this.views.clear()
  }
}

function parseSurfaceSnapshot(declaration: PublishedDeclaration, source: unknown) {
  const snapshot = surfaceSnapshot.parse(source)
  const { header, summary, summaryCount, badge, actions } = snapshot
  if (
    (header && (!declaration.header || declaration.header.route)) ||
    (summary && !declaration.summary) ||
    (summaryCount !== undefined && !summary) ||
    (badge && !declaration.badge)
  )
    throw new Error('Undeclared contribution')
  const refs = new Set<string>()
  for (const slot of workerSlots) {
    const document = snapshot[slot]
    if (!document && snapshot.viewProps?.[slot]) throw new Error('Worker requires a fallback')
    if (!document) continue
    if (collectGenUiIssues(document, { localImages: false }).length) throw new Error('Invalid ' + slot)
    for (const node of document.elements) {
      if (node.type !== 'Button') continue
      if (!node.props.actionRef) throw new Error('A plugin surface cannot submit a chat message')
      refs.add(node.props.actionRef)
    }
  }
  const bound = new Set<string>()
  for (const action of actions) {
    if (!declaration.panel || !refs.has(action.ref) || bound.has(action.ref)) throw new Error('Invalid surface action')
    bound.add(action.ref)
  }
  return snapshot
}
