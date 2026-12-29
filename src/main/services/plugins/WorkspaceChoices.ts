import { randomUUID } from 'node:crypto'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { SurfaceWorkspaceChoice, SurfaceWorkspaceSource, WorkspaceProgress } from '@cherrystudio/plugin-sdk/server'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { EventPayload, InputFor, OutputFor, WindowId } from '@shared/ipc/types'
import { workspaceChoice, workspaceProgress } from '@shared/utils/pluginSurfaces'

type Operation = InputFor<'plugin.workspace.resolve'>
type Choice = { token: string; value: SurfaceWorkspaceChoice }

/** The wizard receives a handle. Only the issuing activation holds the provider callbacks. */
export class WorkspaceChoices {
  private readonly choices = new Map<WindowId, Map<string, Choice>>()
  private readonly running = new Map<string, { owner: WindowId; controller: AbortController }>()
  constructor(
    private readonly source: SurfaceWorkspaceSource,
    private readonly identify: (signal: AbortSignal) => Promise<void>
  ) {}

  async list(
    windowId: WindowId,
    cursor: string | undefined,
    signal: AbortSignal
  ): Promise<OutputFor<'plugin.workspace.list'>> {
    await this.identify(signal)
    signal.throwIfAborted()
    const choices = this.choices.get(windowId) ?? new Map<string, Choice>()
    this.choices.set(windowId, choices)
    const { items, next } = await this.source.list(cursor, signal)
    await this.identify(signal)
    signal.throwIfAborted()
    if (choices !== this.choices.get(windowId) || items.length > 100) throw new Error('Invalid workspace list')
    // A visible row or failed task may outlive many pages. Reuse its handle only within this window and login.
    const pending = new Map<string, Choice>()
    const entries = items.map((value) => {
      const { label, description, name, path, avatarUrl, suggestAvatarAsIcon, badgeKey } = value
      const key = JSON.stringify([path, name, label])
      if (pending.has(key)) throw new Error('Duplicate workspace choice')
      const token = choices.get(key)?.token ?? randomUUID()
      pending.set(key, { token, value })
      return workspaceChoice.parse({ token, label, description, name, path, avatarUrl, suggestAvatarAsIcon, badgeKey })
    })
    for (const [key, choice] of pending) choices.set(key, choice)
    return { items: entries, next }
  }

  async resolve(
    windowId: WindowId,
    { pluginId, generation, token, operationId, phase }: Operation,
    signal: AbortSignal,
    send: (event: EventPayload<'plugin.workspace.progress'>) => void
  ): Promise<OutputFor<'plugin.workspace.resolve'>> {
    const key = JSON.stringify([windowId, operationId])
    const choice = this.choices
      .get(windowId)
      ?.values()
      .find((entry) => entry.token === token)
    if (!choice) throw new IpcError(PluginErrorCode.UNAVAILABLE)
    if (this.running.has(key)) throw new IpcError(PluginErrorCode.CONFLICT)
    const controller = new AbortController()
    this.running.set(key, { owner: windowId, controller })
    signal = AbortSignal.any([signal, controller.signal])
    try {
      await this.identify(signal)
      signal.throwIfAborted()
      const reportProgress = (progress: WorkspaceProgress) => {
        if (signal.aborted || this.running.get(key)?.controller !== controller) return
        const parsed = workspaceProgress.safeParse(progress)
        if (parsed.success) send({ pluginId, generation, operationId, progress: parsed.data })
      }
      const result =
        phase === 'preflight'
          ? await choice.value.preflight(signal)
          : { status: 'ready' as const, path: await choice.value.prepare({ operationId, signal, reportProgress }) }
      signal.throwIfAborted()
      return result
    } catch (error) {
      if (signal.aborted || (error instanceof PluginError && error.code === PluginErrorCode.CANCELLED))
        throw new IpcError(PluginErrorCode.CANCELLED)
      throw error
    } finally {
      this.running.delete(key)
    }
  }

  cancel(windowId: WindowId, operationId: string) {
    this.running.get(JSON.stringify([windowId, operationId]))?.controller.abort()
  }

  clear(windowId?: WindowId) {
    if (windowId === undefined) this.choices.clear()
    else this.choices.delete(windowId)
    for (const op of this.running.values()) if (windowId === undefined || op.owner === windowId) op.controller.abort()
  }
}
