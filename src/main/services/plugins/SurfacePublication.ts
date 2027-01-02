import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { mapWorkerSlots, workerSlots } from '@cherrystudio/agent-plugin-format/workerSlots'
import { isDefinedPluginEvent } from '@cherrystudio/plugin-sdk'
import type {
  PageWindowAction,
  PluginEventToken,
  SurfaceAction,
  SurfaceEventTarget,
  SurfaceProvider,
  SurfaceReader,
  SurfaceScope,
  SurfaceSlot,
  SurfacePageRequest
} from '@cherrystudio/plugin-sdk/server'
import { loggerService } from '@logger'
import type { EventPayload, WindowId } from '@shared/ipc/types'
import {
  type SurfaceInvocation,
  type SurfaceBadgePresentation,
  type SurfaceResult,
  commandResult,
  type PageRoute,
  type SurfaceWorkers,
  matchesWorkerSlots,
  surfaceStatus,
  surfaceDeclaration,
  surfaceSelectionKey
} from '@shared/utils/pluginSurfaces'
import { validateSubmission } from '@shared/utils/surfaceForm'

import { type Binding, bindingKey, bindSurface } from './surfaceBindings'
import { WorkspaceChoices } from './WorkspaceChoices'

const logger = loggerService.withContext('SurfacePublication')

function samePageAction(left: SurfaceAction, right: SurfaceAction) {
  return left.route === right.route && isDeepStrictEqual(left.target, right.target)
}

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
  bindings: Map<string, Binding>
}

interface BadgeCache {
  epoch(): number
  restore(owner: Owner, key: string | undefined, requestId: string | undefined): void
  save(key: string, badge: SurfaceBadgePresentation | undefined): void
}

interface BadgeReadOrder {
  active: number
  started: number
  lastWrite: Map<string, number>
}

/** Owned by one plugin activation. Neither targets nor account identities cross the renderer boundary. */
export class SurfacePublication {
  readonly declaration
  readonly workspace?: WorkspaceChoices
  private readonly views = new Map<string, View>()
  private readonly badgeReads = new Map<string, BadgeReadOrder>()
  private readonly lifetime = new AbortController()
  private accountLifetime = new AbortController()
  private readonly submitting = new Set<string>()
  private readonly selecting = new Map<string, AbortController>()
  private readonly selections = new Map<string, { token: string; windowId: WindowId; action: SurfaceAction }>()
  private readonly openPages = new Map<AbortSignal, { request: SurfacePageRequest; notify: () => void }>()
  private account?: string
  private sequence = 0
  private observed = 0

  constructor(
    private readonly provider: SurfaceProvider,
    private readonly pageHtml?: string,
    readonly workers?: SurfaceWorkers,
    private readonly onReset: () => void = () => {},
    private readonly allows?: (operation: string) => boolean,
    private readonly onChange?: (owner: Owner) => void,
    private readonly badgeCache?: BadgeCache
  ) {
    this.declaration = surfaceDeclaration.parse(provider.declaration)
    if (workers && !matchesWorkerSlots(this.declaration, workers)) throw new Error('Wrong Worker contribution')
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

  async read(
    owner: Owner,
    scope: SurfaceScope,
    signal: AbortSignal,
    demand: readonly SurfaceSlot[] = ['badge', ...workerSlots],
    requestId?: string
  ) {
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
    for (const [ref, binding] of view.bindings) if (!demand.includes(binding.slot)) view.bindings.delete(ref)
    // A refresh supersedes the previous request, but the displayed revision is still interactive.
    view.pending?.abort()
    view.subscription?.abort()
    const request = new AbortController()
    view.pending = request
    signal = AbortSignal.any([signal, this.lifetime.signal, view.controller.signal, request.signal])
    const cache = this.declaration.badge && demand.includes('badge') ? this.badgeCache : undefined
    const cacheEpoch = cache?.epoch()
    const cacheScope = cache ? JSON.stringify(view.scope) : undefined
    let badgeOrder: BadgeReadOrder | undefined
    let badgeRead = 0
    if (cacheScope !== undefined) {
      badgeOrder = this.badgeReads.get(cacheScope) ?? { active: 0, started: 0, lastWrite: new Map() }
      this.badgeReads.set(cacheScope, badgeOrder)
      badgeOrder.active++
      badgeRead = ++badgeOrder.started
    }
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
      const supportsBadgeAction =
        demand.includes('badge') &&
        !!this.declaration.panel &&
        (!this.declaration.panel.requiresWorkspace || !!scope.workspacePath)
      let badgeKey: string | undefined
      const setBadgeCacheKey = cache
        ? (identity: string | undefined) => {
            if (signal.aborted || view.pending !== request || cache.epoch() !== cacheEpoch) return
            const key =
              identity &&
              createHash('sha256')
                .update(JSON.stringify([view.scope, identity]))
                .digest('hex')
            if (key !== badgeKey) cache.restore(owner, key || undefined, requestId)
            badgeKey = key || undefined
          }
        : undefined
      const result = await this.provider.read(view.scope, signal, {
        signal: visible,
        demand: Object.freeze([...demand]),
        setBadgeCacheKey,
        supportsBadgeAction,
        supportsBadgeSummary: supportsBadgeAction && !!this.declaration.summary,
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
      const { bound, pageActions, viewProps, reading } = bindSurface(this.declaration, result, demand)
      const workers = this.workers
      const props =
        viewProps &&
        workers &&
        mapWorkerSlots((slot) => (demand.includes(slot) ? workers[slot] && viewProps[slot] : undefined))
      const selection = this.selections.get(surfaceSelectionKey(view.scope, owner.windowId))
      const matched =
        selection?.windowId === owner.windowId
          ? pageActions.find((action) => samePageAction(action, selection.action))
          : undefined
      view.bindings = bound
      view.revision = ++this.sequence
      if (
        badgeKey &&
        cache &&
        badgeOrder &&
        cache.epoch() === cacheEpoch &&
        !reading.badgeUnavailable &&
        badgeRead > (badgeOrder.lastWrite.get(badgeKey) ?? 0)
      ) {
        // A newer success or deletion wins even when two windows share the same cache key.
        badgeOrder.lastWrite.set(badgeKey, badgeRead)
        const { label, tone, icon, content } = reading.badge ?? {}
        cache.save(
          badgeKey,
          label && tone ? { label, tone, ...(icon && { icon }), ...(content && { content }) } : undefined
        )
      }
      return {
        ...reading,
        viewProps: props,
        revision: view.revision,
        ...(selection && matched && { selectedTab: { token: selection.token, tab: matched.tab ?? null } })
      }
    } catch (error) {
      if (this.views.get(instance) === view && view.pending === request) {
        // Retire the failed reading's actions, but the mounted slot can still recover on a later event.
        view.bindings.clear()
        view.revision = 0
      }
      throw error
    } finally {
      if (view.pending === request) view.pending = undefined
      if (cacheScope !== undefined && badgeOrder && --badgeOrder.active === 0) this.badgeReads.delete(cacheScope)
    }
  }

  async invoke(owner: Owner, input: SurfaceInvocation, signal: AbortSignal): Promise<SurfaceResult> {
    const { revision, slot, ref, form } = input
    const view = this.views.get(owner.instance)
    const keyForBinding = bindingKey(slot, ref)
    const binding = view?.bindings.get(keyForBinding)
    if (
      !view ||
      view.owner.windowId !== owner.windowId ||
      !binding ||
      binding.slot !== slot ||
      view.revision !== revision
    )
      throw new Error('Unknown surface action')
    signal = AbortSignal.any([signal, this.lifetime.signal, view.controller.signal, this.accountLifetime.signal])
    const verify = () => {
      signal.throwIfAborted()
      if (view.revision !== revision || view.bindings.get(keyForBinding) !== binding) throw new Error('Stale action')
      if (binding.kind === 'command' && binding.permission && !this.allows?.(binding.permission))
        throw new Error('Command permission revoked')
    }
    if (binding.kind === 'command') {
      if (binding.disabled || !form || form.id !== binding.form || this.submitting.has(binding.form))
        throw new Error('Unavailable command')
      const values = validateSubmission(binding.inputs, form.values)
      this.submitting.add(binding.form)
      try {
        await this.identify(signal, undefined, true)
        verify()
        const run = await binding.prepare(values, signal)
        await this.identify(signal, undefined, true)
        verify()
        // After admission a new reading may replace the controls, but cannot cancel or repeat a write.
        const result = commandResult.parse(await run(signal))
        await this.identify(signal, undefined, true)
        signal.throwIfAborted()
        return { kind: 'command', result }
      } finally {
        this.submitting.delete(binding.form)
      }
    }
    if (form) throw new Error('Unexpected command input')
    if (binding.kind === 'host') {
      if (!view.scope.workspacePath) throw new Error('Workspace required')
      await this.identify(signal, undefined, true)
      verify()
      return { kind: 'host', request: binding.request }
    }
    const key = surfaceSelectionKey(view.scope, owner.windowId)
    this.selecting.get(key)?.abort()
    const pending = new AbortController()
    this.selecting.set(key, pending)
    signal = AbortSignal.any([signal, pending.signal])
    try {
      await this.identify(signal, undefined, true)
      verify()
      if (binding.kind === 'summary') {
        this.selections.delete(key)
        return { kind: 'summary' }
      }
      const { action } = binding
      if (this.provider.rememberSelection) {
        await this.provider.rememberSelection(view.scope.sessionId, action, signal)
        signal.throwIfAborted()
        if (view.bindings.get(keyForBinding) !== binding) throw new Error('Stale action')
      }
      const existing = this.selections.get(key)
      if (existing && existing.windowId === owner.windowId && samePageAction(existing.action, action)) {
        return { kind: 'page', token: existing.token, ...(action.tab && { tab: action.tab }) }
      }
      const token = randomUUID()
      this.selections.set(key, { token, windowId: owner.windowId, action })
      return { kind: 'page', token, ...(action.tab && { tab: action.tab }) }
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
          actions:
            view.revision && !view.pending
              ? [...view.bindings.values()].flatMap((binding) => (binding.kind === 'page' ? [binding.action] : []))
              : undefined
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
    this.lifetime.abort()
    this.workspace?.clear()
    this.selections.clear()
    this.views.clear()
  }
}
