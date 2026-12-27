import { createHash, randomUUID } from 'node:crypto'

import { application } from '@application'
import type { AgentWorkspaceRow } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { isSameOrInside } from '@main/utils/file'
import { AGENT_WORKSPACE_TYPE, parseWorkspaceIcon } from '@shared/data/api/schemas/agentWorkspaces'
import {
  workspaceBitmapPath,
  type WorkspaceIconPreview,
  type WorkspaceIconQuery,
  type WorkspaceIconSnapshot
} from '@shared/ipc/schemas/workspaceIcon'
import type { InputFor, OutputFor, WindowId } from '@shared/ipc/types'
import type { AbsoluteFilePath } from '@shared/types/file'
import { isIconComposerPath } from '@shared/utils/workspaceIcon'

import { iconFiles, inspectIconRoot } from './iconFiles'
import type { IconRoot } from './types'
import { watchWorkspaceIconDocument, workspaceIconAccess } from './workspaceIconAccess'
import { type CachedIcon, WorkspaceIconCache } from './WorkspaceIconCache'
import { WorkspaceIconQueue, type WorkspaceIconPriority } from './WorkspaceIconQueue'

const MINUTE = 60_000
const RECHECK_MS = 15 * MINUTE
const REDISCOVER_MS = 24 * 60 * MINUTE
const MISSING_MS = 30 * MINUTE
const RETRY_MS = 30_000

interface Connection {
  subscriptions: Set<string>
  previewKey: string
  preview?: { requestId: string; workspaceId?: string }
  latestSelection?: string
  folder?: { selectionId: string; path: AbsoluteFilePath }
  unwatch: () => void
}

type WorkspaceVersion = Pick<AgentWorkspaceRow, 'path' | 'createdAt' | 'updatedAt' | 'icon'>

interface Project extends WorkspaceVersion {
  check?: Promise<IconRoot | null | undefined>
  lockedPath?: string
  directory?: { root: IconRoot; cacheIdentity: string }
  retryAt: number
  failure?: 'unavailable' | 'incomplete'
}

function matches(project: WorkspaceVersion, row: AgentWorkspaceRow | undefined) {
  return (
    row?.createdAt === project.createdAt &&
    row.updatedAt === project.updatedAt &&
    row.path === project.path &&
    row.icon === project.icon
  )
}

function cacheIdentity(root: IconRoot, project: Project) {
  // The choice may have switched away from automatic and back while no view was subscribed.
  const identity = [root.identity, project.createdAt, project.updatedAt].join(':')
  // A lock never restores a previously discovered winner or another pinned file.
  return project.lockedPath ? identity + ':' + createHash('sha256').update(project.lockedPath).digest('hex') : identity
}

function cachePath(filename?: string) {
  return application.getPath('feature.agents.workspace_icon_cache', filename)
}

async function projectRoot(path: string, signal: AbortSignal) {
  const root = await inspectIconRoot(path, signal)
  // A portable or custom profile may put the cache inside a selected project.
  const cache = cachePath()
  if (!root || isSameOrInside(cache, root.path) || isSameOrInside(root.path, cache)) return null
  return root
}

function workspace(id: string) {
  try {
    const row = agentWorkspaceService.getRowById(id)
    return row.type === AGENT_WORKSPACE_TYPE.USER ? row : undefined
  } catch {
    // A late request can race deletion. Do not include paths or database errors in this channel.
    return undefined
  }
}

function needsScan(icon: CachedIcon | undefined, now: number) {
  if (!icon || now < icon.checkedAt || now - icon.discoveredAt >= REDISCOVER_MS) return true
  if (icon.status === 'found') return now - icon.checkedAt >= RECHECK_MS
  return now - icon.checkedAt >= (icon.status === 'missing' ? MISSING_MS : RETRY_MS)
}

/** One instance owned by the active profile's AgentWorkspaceStorageService. */
export class WorkspaceIconCoordinator {
  private readonly connections = new Map<WindowId, Connection>()
  private readonly projects = new Map<string, Project>()
  private readonly jobs = new WorkspaceIconQueue()
  private readonly roots = new WorkspaceIconQueue()
  private cache?: WorkspaceIconCache
  private revision = 0

  private get storage() {
    return (this.cache ??= new WorkspaceIconCache(cachePath))
  }

  private connect(windowId: WindowId) {
    let connection = this.connections.get(windowId)
    if (!connection) {
      connection = {
        subscriptions: new Set(),
        previewKey: randomUUID(),
        unwatch: watchWorkspaceIconDocument(windowId, () => this.disconnect(windowId))
      }
      this.connections.set(windowId, connection)
    }
    return connection
  }

  private changed(workspaceId: string) {
    const revision = ++this.revision
    for (const [id, connection] of this.connections) {
      if (connection.subscriptions.has(workspaceId) && workspaceIconAccess(id, workspaceId)) {
        application.get('IpcApiService').send(id, 'ai.agent.workspace.icon.changed', { workspaceId, revision })
      }
    }
  }

  disconnect(id: WindowId) {
    const connection = this.connections.get(id)
    this.connections.delete(id)
    if (!connection) return
    this.jobs.cancel(connection.previewKey)
    this.roots.cancel(connection.previewKey)
    connection.unwatch()
    for (const id of connection.subscriptions) this.cancelIfUnused(id)
  }

  forget(senderId: WindowId | null, ids: string[]) {
    if (!senderId) return
    const connection = this.connections.get(senderId)
    if (!connection) return
    for (const id of ids) {
      if (connection.subscriptions.delete(id)) this.cancelIfUnused(id)
    }
  }

  private cancelIfUnused(id: string) {
    for (const [window, connection] of this.connections) {
      if (connection.subscriptions.has(id) && workspaceIconAccess(window, id)) return false
    }
    this.cancelProject(id)
    return true
  }

  private cancelProject(id: string) {
    this.roots.cancel(id)
    this.projects.delete(id)
    this.jobs.cancel(id)
  }

  dispose() {
    for (const connection of this.connections.values()) connection.unwatch()
    this.connections.clear()
    this.roots.dispose()
    this.projects.clear()
    this.jobs.dispose()
  }

  revoke(id: string) {
    for (const connection of this.connections.values()) {
      if (connection.preview?.workspaceId === id) this.jobs.cancel(connection.previewKey)
    }
    this.clearSavedIcon(id)
  }

  // An explicit save can replace the pixels without changing the stored path or mode.
  // Evict even if the project is offscreen. Only interested views will request new pixels.
  invalidate(senderId: WindowId | null, id: string) {
    if (!senderId || workspaceIconAccess(senderId, id) !== 'editor') return
    const row = workspace(id)
    if (row && (row.icon == null || parseWorkspaceIcon(row.icon)?.kind === 'project')) this.clearSavedIcon(id)
  }

  private clearSavedIcon(id: string) {
    this.cancelProject(id)
    void this.storage.remove(id)
    this.changed(id)
  }

  // Share the in-flight root check. Each subscriber still checks its own access before receiving bytes.
  private inspect(id: string, project: Project) {
    project.check ??= this.roots
      .runOnce(id, async (signal) => (this.cancelIfUnused(id) ? undefined : inspectIconRoot(project.path, signal)))
      .finally(() => {
        project.check = undefined
      })
    return project.check
  }

  private state(workspaceId: string, status: WorkspaceIconSnapshot['status']): WorkspaceIconSnapshot {
    return { workspaceId, status, revision: this.revision }
  }

  // Only the host picker can supply a new folder. The renderer gets an opaque, document-scoped reference.
  async selectFolder(
    senderId: WindowId | null,
    choose: () => Promise<AbsoluteFilePath | null>
  ): Promise<OutputFor<'ai.agent.workspace.select_folder'>> {
    const editor = senderId && workspaceIconAccess(senderId) === 'editor' ? this.connect(senderId) : undefined
    const selectionId = randomUUID()
    if (editor) editor.latestSelection = selectionId
    const path = await choose()
    if (!path) return null
    // Preserve ordinary folder selection in windows that cannot preview local files.
    if (!senderId || !editor) return { path }
    if (
      editor.latestSelection !== selectionId ||
      this.connections.get(senderId) !== editor ||
      workspaceIconAccess(senderId) !== 'editor'
    )
      return null
    if (editor.folder) this.forgetFolder(senderId, editor.folder.selectionId)
    editor.folder = { selectionId, path }
    return editor.folder
  }

  forgetFolder(senderId: WindowId | null, selectionId: string) {
    if (!senderId) return
    const editor = this.connections.get(senderId)
    if (editor?.folder?.selectionId !== selectionId) return
    editor.folder = undefined
    this.roots.cancel(editor.previewKey)
    if (editor.preview && !editor.preview.workspaceId) this.cancelPreview(senderId, editor.preview.requestId)
  }

  cancelPreview(senderId: WindowId | null, requestId: string) {
    if (!senderId) return
    const editor = this.connections.get(senderId)
    if (editor?.preview?.requestId !== requestId) return
    editor.preview = undefined
    this.jobs.cancel(editor.previewKey)
  }

  private editorTarget(
    senderId: WindowId | null,
    target: InputFor<'ai.agent.workspace.icon.can_pin' | 'ai.agent.workspace.icon.preview'>
  ) {
    const workspaceId = 'workspaceId' in target ? target.workspaceId : undefined
    if (!senderId || workspaceIconAccess(senderId, workspaceId) !== 'editor') return
    const row = workspaceId ? workspace(workspaceId) : undefined
    const connection = row ? this.connect(senderId) : this.connections.get(senderId)
    if (!connection) return
    const folder =
      'selectionId' in target && connection.folder?.selectionId === target.selectionId ? connection.folder : undefined
    const path = row?.path ?? folder?.path
    if (!path) return

    const authorized = () =>
      this.connections.get(senderId) === connection &&
      workspaceIconAccess(senderId, workspaceId) === 'editor' &&
      (row ? matches(row, workspace(row.id)) : connection.folder === folder)
    return { connection, workspaceId, path, authorized }
  }

  matchesPin(senderId: WindowId | null, id: string, icon: string) {
    return (
      workspaceIconAccess(senderId, id) === 'editor' &&
      parseWorkspaceIcon(icon)?.kind === 'project' &&
      workspace(id)?.icon === icon
    )
  }

  async canPin(senderId: WindowId | null, target: InputFor<'ai.agent.workspace.icon.can_pin'>): Promise<boolean> {
    const relative = workspaceBitmapPath(target.icon)
    if (!relative) return false
    const editor = this.editorTarget(senderId, target)
    if (!editor) return false
    const { connection, path, authorized: current } = editor
    const valid = await this.roots.runOnce(connection.previewKey, async (signal) => {
      if (!current()) return false
      const root = await projectRoot(path, signal)
      if (!root || signal.aborted || !current()) return false
      const fingerprint = await iconFiles(root, signal).fingerprint(relative)
      if (!fingerprint || signal.aborted || !current()) return false
      const checked = await inspectIconRoot(path, signal)
      return checked?.identity === root.identity && checked.path === root.path
    })
    return valid === true && current()
  }

  /** Discover within the usual limits without touching saved choices, subscribers or cache. */
  async preview(
    senderId: WindowId | null,
    target: InputFor<'ai.agent.workspace.icon.preview'>
  ): Promise<WorkspaceIconPreview> {
    const unavailable = { status: 'unavailable' } as const
    const editor = this.editorTarget(senderId, target)
    if (!editor) return unavailable
    const { connection, path, workspaceId, authorized } = editor
    const preview = { requestId: target.requestId, workspaceId }
    connection.preview = preview
    const result = await this.jobs.runOnce<WorkspaceIconPreview>(connection.previewKey, async (signal) => {
      const current = () => !signal.aborted && authorized()
      if (!current()) return unavailable
      const root = await projectRoot(path, signal)
      if (!root || !current()) return unavailable
      const { resolveWorkspaceIcon } = await import('./resolveWorkspaceIcon')
      if (!current()) return unavailable
      const match = await resolveWorkspaceIcon(root, signal)
      if (!current()) return unavailable
      const checked = await inspectIconRoot(path, signal)
      if (!current() || checked?.identity !== root.identity || checked.path !== root.path) return unavailable
      if (match.status !== 'found') return { status: match.status }
      return {
        status: 'found',
        source: match.path,
        thumbnail: 'data:image/webp;base64,' + match.thumbnail.toString('base64')
      }
    })
    if (connection.preview !== preview) return unavailable
    connection.preview = undefined
    return result ?? { status: 'incomplete' }
  }

  async refresh(senderId: WindowId | null, id: string): Promise<WorkspaceIconSnapshot> {
    if (!senderId || workspaceIconAccess(senderId, id) !== 'editor') return this.state(id, 'unavailable')
    return this.snapshot(
      senderId,
      this.connect(senderId),
      { workspaceId: id, current: true, includeSource: true },
      true
    )
  }

  async query(senderId: WindowId | null, items: WorkspaceIconQuery[]) {
    return Promise.all(
      items.map(async (item) => {
        if (!senderId || !workspaceIconAccess(senderId, item.workspaceId))
          return this.state(item.workspaceId, 'unavailable')
        return this.snapshot(senderId, this.connect(senderId), item, false)
      })
    )
  }

  private async snapshot(senderId: WindowId, connection: Connection, item: WorkspaceIconQuery, shouldRefresh: boolean) {
    const { workspaceId: id } = item
    const row = workspace(id)
    if (!row) return this.state(id, 'unavailable')
    const choice = parseWorkspaceIcon(row.icon)
    if (row.icon != null && choice?.kind !== 'project') {
      this.cancelProject(id)
      return this.state(id, 'fixed')
    }

    connection.subscriptions.add(id)
    let project = this.projects.get(id)
    if (!project || !matches(project, row)) {
      this.cancelProject(id)
      project = {
        path: row.path,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        icon: row.icon,
        lockedPath: choice?.kind === 'project' ? choice.path : undefined,
        retryAt: 0
      }
      this.projects.set(id, project)
    }

    // A saved pin is still editable if the image is missing or the thumbnail isn't ready.
    const state = (status: WorkspaceIconSnapshot['status']) => {
      const snapshot = this.state(id, status)
      if (project.lockedPath && item.includeSource && workspaceIconAccess(senderId, id) === 'editor') {
        snapshot.source = project.lockedPath
        snapshot.pinned = true
      }
      return snapshot
    }

    // Even the first root check belongs to the bounded job. Registration and startup never scan.
    const priority = shouldRefresh ? 'refresh' : item.current ? 'current' : 'visible'
    const directory = project.directory
    if (shouldRefresh || !directory || !this.storage.hasLoaded(id, directory.cacheIdentity)) {
      if (!shouldRefresh && !this.jobs.status(id) && project.retryAt > Date.now())
        return state(project.failure ?? 'incomplete')
      return state(this.schedule(id, project, priority))
    }
    const accessForCheck = () =>
      this.connections.get(senderId) === connection &&
      connection.subscriptions.has(id) &&
      this.projects.get(id) === project &&
      project.directory === directory &&
      workspaceIconAccess(senderId, id)
    const root = await this.inspect(id, project)
    const access = accessForCheck()
    if (!access || !matches(project, workspace(id))) return this.state(id, 'unavailable')
    if (root === undefined) return state('incomplete')
    if (root?.identity !== directory.root.identity || root.path !== directory.root.path) {
      this.revoke(id)
      return this.state(id, 'unavailable')
    }

    const cached = this.storage.peek(id, directory.cacheIdentity)
    const now = Date.now()
    const retryPending = project.retryAt > 0
    const shouldScan = retryPending ? project.retryAt <= now : needsScan(cached, now)
    const status =
      this.jobs.status(id) || shouldScan
        ? this.schedule(id, project, priority)
        : retryPending
          ? 'incomplete'
          : (cached?.status ?? 'incomplete')
    const snapshot = state(status)
    if (cached?.status === 'found') {
      snapshot.thumbnail = 'data:image/webp;base64,' + cached.thumbnail.toString('base64')
      if (!project.lockedPath && access === 'editor' && item.includeSource) snapshot.source = cached.path
    }
    return snapshot
  }

  private schedule(id: string, project: Project, priority: WorkspaceIconPriority) {
    const current = () => {
      if (this.projects.get(id) !== project || this.cancelIfUnused(id)) return false
      if (matches(project, workspace(id))) return true
      // Even an automatic → fixed → automatic edit between two reads invalidates this generation.
      this.cancelProject(id)
      this.changed(id)
      return false
    }
    const failed = (status: 'incomplete' | 'unavailable') => {
      if (!current()) return
      project.failure = status
      project.retryAt = Date.now() + RETRY_MS
      if (project.directory) this.cache?.deferRetry(id, project.directory.cacheIdentity, project.retryAt)
      this.changed(id)
    }
    const incomplete = () => failed('incomplete')
    return this.jobs.schedule(
      id,
      priority,
      async (signal) => {
        const live = () => !signal.aborted && current()
        if (!live()) return
        const root = await projectRoot(project.path, signal)
        if (!live()) return
        if (!root) {
          project.directory = undefined
          failed('unavailable')
          return
        }
        const identity = cacheIdentity(root, project)
        project.directory = { root, cacheIdentity: identity }
        const verify = async () => {
          if (!live()) return false
          const checked = await inspectIconRoot(project.path, signal)
          if (!live()) return false
          if (checked?.identity === root.identity && checked.path === root.path) return true
          this.revoke(id)
          return false
        }
        const job = { signal, isCurrent: live, verify }
        const cached = await this.storage.get(id, identity, signal)
        if (!(await verify())) return
        const now = Date.now()
        // A fresh subscription can recover a previous retry deadline from the memory cache.
        if (cached?.retryAt) {
          project.retryAt = cached.retryAt
          if (priority !== 'refresh' && now < project.retryAt) {
            this.changed(id)
            return
          }
        }
        // An incomplete refresh leaves the old entry available for display, not as proof of freshness.
        const rediscover = priority === 'refresh' || project.retryAt > 0
        if (!rediscover && !needsScan(cached, now)) {
          this.changed(id)
          return
        }
        let next: CachedIcon | undefined
        let recompose: string | undefined
        // A forced search can also fail. Keep only a verified fallback, never unverified layers.
        let invalidWinner = false
        const winner = cached?.status === 'found' ? cached : undefined
        if (winner) {
          // Unreadable old artwork must not block a new declaration.
          const fingerprint = await iconFiles(root, signal)
            .fingerprint(winner.path)
            .catch(() => null)
          const unchanged = fingerprint === winner.fingerprint
          const layered = isIconComposerPath(winner.path)
          invalidWinner = !unchanged || layered
          if (unchanged && !rediscover && now >= winner.checkedAt && now - winner.discoveredAt < REDISCOVER_MS) {
            if (layered) recompose = winner.path
            else next = { ...winner, checkedAt: now }
          }
        }
        if (!next) {
          if (!live()) return
          // A previous winner must not be restorable on disk if this scan reports ambiguity.
          await this.storage.retire(id, job, invalidWinner)
          if (!live()) return
          const { resolveWorkspaceIcon } = await import('./resolveWorkspaceIcon')
          if (!live()) return
          const selection = project.lockedPath ?? (recompose ? { recheck: recompose } : undefined)
          const result = await resolveWorkspaceIcon(root, signal, winner ? 1 : 0, selection)
          if (!live()) return
          if (result.status === 'incomplete') {
            incomplete()
            return
          }
          const completed = Date.now()
          const sameBundle = cached && result.status === 'found' && result.path === recompose
          const meta = { identity, discoveredAt: sameBundle ? cached.discoveredAt : completed, checkedAt: completed }
          next = result.status === 'found' ? { ...meta, ...result } : { ...meta, status: result.status }
        }
        if (!live()) return
        await this.storage.put(id, next, job)
        if (live()) {
          project.retryAt = 0
          project.failure = undefined
          this.changed(id)
        }
      },
      incomplete
    )
  }
}
