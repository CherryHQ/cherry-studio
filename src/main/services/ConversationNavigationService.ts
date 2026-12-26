import { application } from '@application'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { type WindowInfo, WindowType } from '@main/core/window/types'
import { getFullChromeWindowInfos } from '@main/utils/fullChromeWindows'
import type { WindowId } from '@shared/ipc/types'
import type { ConversationDraft, ConversationNavigationTarget } from '@shared/types/navigation'
import { conversationRouteUrl } from '@shared/utils/conversationRoute'

import { openRouteInMainWindow } from './mainWindowNavigation'

const OWNERSHIP_RESPONSE_TIMEOUT_MS = 200
const OWNERSHIP_RETRY_DELAY_MS = 50
const NAVIGATION_DISCOVERY_TIMEOUT_MS = 10_000
const NAVIGATION_COMMAND_TIMEOUT_MS = 5_000

interface PendingOwnershipQuery {
  expectedWindowIds: Set<WindowId>
  ownerWindowIds: Set<WindowId>
  respondingWindowIds: Set<WindowId>
  resolve: (snapshot: OwnershipSnapshot | null) => void
  timer: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

interface OwnershipSnapshot {
  ownerWindowIds: WindowId[]
  respondingWindowIds: WindowId[]
}

type NavigationCommandOutcome = 'completed' | 'rejected' | 'timed_out' | 'aborted'

interface PendingNavigationCommand {
  destinationWindowId: WindowId
  resolve: (outcome: NavigationCommandOutcome) => void
  timer: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

function conversationTargetKey(target: ConversationNavigationTarget): string {
  return `${target.conversationType}:${target.conversationId}`
}

function focusExistingRequestKey(senderId: WindowId | null, requestId: string): string {
  return `${senderId ?? ''}:${requestId}`
}

function compareWindowPriority(left: WindowInfo, right: WindowInfo): number {
  if (left.isFocused !== right.isFocused) return left.isFocused ? -1 : 1
  if (left.isVisible !== right.isVisible) return left.isVisible ? -1 : 1
  if (left.type !== right.type) return left.type === WindowType.Main ? -1 : 1
  return left.createdAt - right.createdAt
}

/**
 * Main-owned coordinator for cross-window conversation navigation.
 *
 * Tabs stay renderer-owned. Instead of mirroring them into main, each focus-or-open operation asks
 * every full-chrome TabsProvider for its current ownership snapshot, waits for a complete snapshot,
 * then chooses exactly one destination. The destination confirms after its tab state commits;
 * concurrent requests for the same conversation share that whole operation, so notification clicks
 * cannot open duplicate tabs across windows.
 */
@Injectable('ConversationNavigationService')
@DependsOn(['WindowManager', 'MainWindowService'])
@ServicePhase(Phase.WhenReady)
export class ConversationNavigationService extends BaseService {
  private readonly pendingQueries = new Map<string, PendingOwnershipQuery>()
  private readonly pendingCommands = new Map<string, PendingNavigationCommand>()
  private readonly activeFocusExistingRequests = new Map<string, AbortController>()
  private readonly inFlightTargets = new Map<
    string,
    {
      mode: 'focusOrOpen' | 'focusExisting'
      messageId?: string | null
      excludeWindowId?: WindowId | null
      promise: Promise<unknown>
    }
  >()
  private nextRequestId = 0
  private isStopping = false

  protected onInit(): void {
    this.isStopping = false
  }

  public focusOrOpen(
    target: ConversationNavigationTarget,
    title: string,
    requestingWindowId: WindowId | null = null,
    draft?: ConversationDraft,
    messageId?: string | null
  ): Promise<void> {
    if (this.isStopping) return Promise.resolve()

    const targetKey = conversationTargetKey(target)
    const existing = this.inFlightTargets.get(targetKey)
    if (existing && existing.mode === 'focusOrOpen' && !draft && existing.messageId === messageId) {
      return existing.promise as Promise<void>
    }

    const navigate = () => this.focusOrOpenDirect(target, title, requestingWindowId, draft, messageId)
    const operation = (existing ? existing.promise.then(navigate, navigate) : navigate()).finally(() => {
      if (this.inFlightTargets.get(targetKey)?.promise === operation) this.inFlightTargets.delete(targetKey)
    })
    this.inFlightTargets.set(targetKey, { mode: 'focusOrOpen', messageId, promise: operation })
    return operation
  }

  public focusExisting(
    target: ConversationNavigationTarget,
    title: string,
    messageId?: string | null,
    excludeWindowId: WindowId | null = null,
    clientRequestId?: string
  ): Promise<boolean> {
    if (this.isStopping) return Promise.resolve(false)

    const targetKey = conversationTargetKey(target)
    const existing = this.inFlightTargets.get(targetKey)
    if (
      !clientRequestId &&
      existing &&
      existing.mode === 'focusExisting' &&
      existing.messageId === messageId &&
      existing.excludeWindowId === excludeWindowId
    ) {
      return existing.promise as Promise<boolean>
    }

    const requestKey = clientRequestId ? focusExistingRequestKey(excludeWindowId, clientRequestId) : null
    if (requestKey) this.activeFocusExistingRequests.get(requestKey)?.abort()
    const controller = requestKey ? new AbortController() : undefined
    if (requestKey && controller) this.activeFocusExistingRequests.set(requestKey, controller)

    const navigate = () => {
      if (controller?.signal.aborted) return Promise.resolve(false)
      return this.focusExistingDirect(target, title, messageId, excludeWindowId, controller?.signal)
    }
    const operation = (existing ? existing.promise.then(navigate, navigate) : navigate()).finally(() => {
      if (requestKey && this.activeFocusExistingRequests.get(requestKey) === controller) {
        this.activeFocusExistingRequests.delete(requestKey)
      }
      if (this.inFlightTargets.get(targetKey)?.promise === operation) this.inFlightTargets.delete(targetKey)
    })
    this.inFlightTargets.set(targetKey, { mode: 'focusExisting', messageId, excludeWindowId, promise: operation })

    if (!controller) return operation

    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => resolve(false)
      if (controller.signal.aborted) {
        resolve(false)
        return
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      operation.then(
        (result) => {
          controller.signal.removeEventListener('abort', onAbort)
          resolve(result)
        },
        (error) => {
          controller.signal.removeEventListener('abort', onAbort)
          if (controller.signal.aborted) resolve(false)
          else reject(error)
        }
      )
    })
  }

  public cancelFocusExisting(clientRequestId: string, senderId: WindowId | null = null): void {
    const requestKey = focusExistingRequestKey(senderId, clientRequestId)
    const controller = this.activeFocusExistingRequests.get(requestKey)
    if (!controller) return
    this.activeFocusExistingRequests.delete(requestKey)
    controller.abort()
  }

  public reportOwnership(requestId: string, windowId: WindowId, ownsTarget: boolean): void {
    const pending = this.pendingQueries.get(requestId)
    if (pending?.expectedWindowIds.delete(windowId)) {
      pending.respondingWindowIds.add(windowId)
      if (ownsTarget) pending.ownerWindowIds.add(windowId)
      if (pending.expectedWindowIds.size === 0) this.settleOwnershipQuery(requestId)
      return
    }

    const command = this.pendingCommands.get(requestId)
    if (command?.destinationWindowId === windowId) {
      this.settleNavigationCommand(requestId, ownsTarget ? 'completed' : 'rejected')
    }
  }

  public async isActiveInFocusedWindow(target: ConversationNavigationTarget): Promise<boolean> {
    const focused = getFullChromeWindowInfos().find((window) => window.isFocused)
    if (!focused || this.isStopping) return false
    const deadline = Date.now() + NAVIGATION_DISCOVERY_TIMEOUT_MS
    while (!this.isStopping && Date.now() < deadline) {
      const snapshot = await this.queryOwners([focused], target, true)
      if (!snapshot || !getFullChromeWindowInfos().some((window) => window.id === focused.id && window.isFocused))
        return false
      if (snapshot.respondingWindowIds.includes(focused.id)) return snapshot.ownerWindowIds.includes(focused.id)
      if (Date.now() >= deadline) return false
      await this.waitBeforeOwnershipRetry(deadline, target)
    }
    return false
  }

  protected onStop(): void {
    this.isStopping = true
    this.cancelFocusExistingRequests()
    this.cancelOwnershipQueries()
    this.cancelNavigationCommands()
  }

  protected onDestroy(): void {
    this.isStopping = true
    this.cancelFocusExistingRequests()
    this.cancelOwnershipQueries()
    this.cancelNavigationCommands()
  }

  private async focusOrOpenDirect(
    target: ConversationNavigationTarget,
    title: string,
    requestingWindowId: WindowId | null,
    draft?: ConversationDraft,
    messageId?: string | null
  ): Promise<void> {
    const discoveryDeadline = Date.now() + NAVIGATION_DISCOVERY_TIMEOUT_MS
    let coldRouteOpened = false

    while (!this.isStopping) {
      const windows = getFullChromeWindowInfos()
      if (windows.length === 0) {
        if (!coldRouteOpened) {
          openRouteInMainWindow(conversationRouteUrl(target))
          coldRouteOpened = true
        }
        await this.waitBeforeOwnershipRetry(discoveryDeadline, target)
        continue
      }

      const query = await this.queryOwners(windows, target)
      if (!query || this.isStopping) return

      const liveWindows = getFullChromeWindowInfos()
      const windowById = new Map(liveWindows.map((window) => [window.id, window]))
      const respondingWindowIds = new Set(query.respondingWindowIds)

      // A timeout is an unknown ownership state, not a negative response. Retry until every
      // currently-live full-chrome renderer answers (or disappears) so a busy owner can never be
      // mistaken for an absent one and duplicated in another window.
      if (liveWindows.some((window) => !respondingWindowIds.has(window.id))) {
        await this.waitBeforeOwnershipRetry(discoveryDeadline, target)
        continue
      }

      const owners = query.ownerWindowIds
        .map((windowId) => windowById.get(windowId))
        .filter((window): window is WindowInfo => window !== undefined)
        .sort(compareWindowPriority)

      // `openRouteInMainWindow` used durable init data because no Main window existed. Wait until
      // that new Main renderer reports the target as committed; sending another force-open command
      // while its init-data route is still mounting could create a duplicate.
      const coldMainOwner = coldRouteOpened ? owners.find((window) => window.type === WindowType.Main) : undefined
      if (coldRouteOpened && !coldMainOwner) {
        await this.waitBeforeOwnershipRetry(discoveryDeadline, target)
        continue
      }
      if (coldMainOwner && !draft && messageId === undefined) {
        this.focusWindow(coldMainOwner)
        return
      }

      const owner = owners[0]
      const requester =
        requestingWindowId && respondingWindowIds.has(requestingWindowId)
          ? windowById.get(requestingWindowId)
          : undefined
      const respondingMainWindow = liveWindows
        .filter((window) => window.type === WindowType.Main && respondingWindowIds.has(window.id))
        .sort(compareWindowPriority)[0]
      const destination = coldMainOwner ?? owner ?? requester ?? respondingMainWindow

      if (!destination) {
        openRouteInMainWindow(conversationRouteUrl(target))
        coldRouteOpened = true
        await this.waitBeforeOwnershipRetry(discoveryDeadline, target)
        continue
      }

      await this.commitFocusOrOpen(destination, query.requestId, target, title, draft, messageId)
      return
    }
  }

  private async focusExistingDirect(
    target: ConversationNavigationTarget,
    title: string,
    messageId?: string | null,
    excludeWindowId: WindowId | null = null,
    signal?: AbortSignal
  ): Promise<boolean> {
    const discoveryDeadline = Date.now() + NAVIGATION_DISCOVERY_TIMEOUT_MS
    const candidateWindows = () => getFullChromeWindowInfos().filter((window) => window.id !== excludeWindowId)

    while (!this.isStopping && !signal?.aborted) {
      const windows = candidateWindows()
      if (windows.length === 0) return false

      const query = await this.queryOwners(windows, target, false, signal)
      if (!query || this.isStopping || signal?.aborted) return false

      const liveWindows = candidateWindows()
      const windowById = new Map(liveWindows.map((window) => [window.id, window]))
      const respondingWindowIds = new Set(query.respondingWindowIds)

      if (liveWindows.some((window) => !respondingWindowIds.has(window.id))) {
        await this.waitBeforeOwnershipRetry(discoveryDeadline, target, signal)
        continue
      }

      const owners = query.ownerWindowIds
        .map((windowId) => windowById.get(windowId))
        .filter((window): window is WindowInfo => window !== undefined)
        .sort(compareWindowPriority)

      if (owners.length === 0) return false

      for (const [index, owner] of owners.entries()) {
        if (this.isStopping || signal?.aborted) return false
        if (index > 0 && !candidateWindows().some((window) => window.id === owner.id)) continue
        const commandRequestId = index === 0 ? query.requestId : `conversation-navigation:${this.nextRequestId++}`
        const outcome = await this.sendFocusOrOpenCommand(owner, commandRequestId, target, title, {
          messageId,
          existingOnly: true,
          signal
        })
        if (outcome === 'completed') {
          if (this.isStopping || signal?.aborted) return false
          this.focusWindow(owner)
          return true
        }
        if (outcome === 'aborted') return false
        if (outcome === 'timed_out') {
          if (!candidateWindows().some((window) => window.id === owner.id)) continue
          if (!this.isStopping) {
            throw new Error(`Conversation navigation was not completed: ${conversationTargetKey(target)}`)
          }
          return false
        }
      }

      return false
    }

    return false
  }

  private async commitFocusOrOpen(
    destination: WindowInfo,
    requestId: string,
    target: ConversationNavigationTarget,
    title: string,
    draft: ConversationDraft | undefined,
    messageId?: string | null
  ): Promise<void> {
    const outcome = await this.sendFocusOrOpenCommand(destination, requestId, target, title, { draft, messageId })
    if (outcome !== 'completed' && !this.isStopping) {
      throw new Error(`Conversation navigation was not completed: ${conversationTargetKey(target)}`)
    }
  }

  private sendFocusOrOpenCommand(
    destination: WindowInfo,
    requestId: string,
    target: ConversationNavigationTarget,
    title: string,
    options: {
      draft?: ConversationDraft
      messageId?: string | null
      existingOnly?: boolean
      signal?: AbortSignal
    } = {}
  ): Promise<NavigationCommandOutcome> {
    const { draft, messageId, existingOnly = false, signal } = options
    if (signal?.aborted) return Promise.resolve('aborted')

    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleNavigationCommand(requestId, 'timed_out'),
        NAVIGATION_COMMAND_TIMEOUT_MS
      )
      timer.unref()
      const onAbort = () => this.settleNavigationCommand(requestId, 'aborted')
      signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = signal ? () => signal.removeEventListener('abort', onAbort) : undefined
      this.pendingCommands.set(requestId, { destinationWindowId: destination.id, resolve, timer, cleanup })

      application.get('IpcApiService').send(destination.id, 'navigation.conversation_focus_or_open_requested', {
        requestId,
        target,
        title,
        ...(draft && { draft }),
        ...(messageId !== undefined ? { messageId } : {}),
        ...(existingOnly ? { existingOnly: true } : {})
      })
      // Existing-only commands wait for owner confirmation so a former owner cannot steal focus.
      if (!existingOnly) this.focusWindow(destination)
    })
  }

  private async waitBeforeOwnershipRetry(
    discoveryDeadline: number,
    target: ConversationNavigationTarget,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) return
    const remainingMs = discoveryDeadline - Date.now()
    if (remainingMs <= 0) {
      throw new Error(`Timed out waiting for conversation owners: ${conversationTargetKey(target)}`)
    }

    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(
        () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
        Math.min(OWNERSHIP_RETRY_DELAY_MS, remainingMs)
      )
      timer.unref()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private queryOwners(
    windows: WindowInfo[],
    target: ConversationNavigationTarget,
    activeOnly = false,
    signal?: AbortSignal
  ): Promise<({ requestId: string } & OwnershipSnapshot) | null> {
    if (signal?.aborted) return Promise.resolve(null)
    const requestId = `conversation-navigation:${this.nextRequestId++}`
    if (windows.length === 0) {
      return Promise.resolve({ requestId, ownerWindowIds: [], respondingWindowIds: [] })
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settleOwnershipQuery(requestId), OWNERSHIP_RESPONSE_TIMEOUT_MS)
      timer.unref()
      const onAbort = () => this.abortOwnershipQuery(requestId)
      signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = signal ? () => signal.removeEventListener('abort', onAbort) : undefined
      this.pendingQueries.set(requestId, {
        expectedWindowIds: new Set(windows.map((window) => window.id)),
        ownerWindowIds: new Set(),
        respondingWindowIds: new Set(),
        resolve: (snapshot) => resolve(snapshot ? { requestId, ...snapshot } : null),
        timer,
        cleanup
      })

      for (const window of windows) {
        application.get('IpcApiService').send(window.id, 'navigation.conversation_ownership_requested', {
          requestId,
          target,
          ...(activeOnly ? { activeOnly: true } : {})
        })
      }
    })
  }

  private abortOwnershipQuery(requestId: string): void {
    const pending = this.pendingQueries.get(requestId)
    if (!pending) return

    clearTimeout(pending.timer)
    pending.cleanup?.()
    this.pendingQueries.delete(requestId)
    pending.resolve(null)
  }

  private settleOwnershipQuery(requestId: string): void {
    const pending = this.pendingQueries.get(requestId)
    if (!pending) return

    clearTimeout(pending.timer)
    pending.cleanup?.()
    this.pendingQueries.delete(requestId)
    pending.resolve({
      ownerWindowIds: [...pending.ownerWindowIds],
      respondingWindowIds: [...pending.respondingWindowIds]
    })
  }

  private settleNavigationCommand(requestId: string, outcome: NavigationCommandOutcome): void {
    const pending = this.pendingCommands.get(requestId)
    if (!pending) return

    clearTimeout(pending.timer)
    pending.cleanup?.()
    this.pendingCommands.delete(requestId)
    pending.resolve(outcome)
  }

  private cancelFocusExistingRequests(): void {
    for (const [requestKey, controller] of this.activeFocusExistingRequests) {
      this.activeFocusExistingRequests.delete(requestKey)
      controller.abort()
    }
  }

  private cancelOwnershipQueries(): void {
    for (const [requestId, pending] of this.pendingQueries) {
      clearTimeout(pending.timer)
      pending.cleanup?.()
      this.pendingQueries.delete(requestId)
      pending.resolve(null)
    }
  }

  private cancelNavigationCommands(): void {
    for (const [requestId, pending] of this.pendingCommands) {
      clearTimeout(pending.timer)
      pending.cleanup?.()
      this.pendingCommands.delete(requestId)
      pending.resolve('aborted')
    }
  }

  private focusWindow(windowInfo: WindowInfo): void {
    if (windowInfo.type === WindowType.Main) {
      application.get('MainWindowService').showMainWindow()
      return
    }

    const window = application.get('WindowManager').getWindow(windowInfo.id)
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
}
