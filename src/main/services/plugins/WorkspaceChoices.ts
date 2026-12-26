import { randomUUID } from 'node:crypto'

import type { SurfaceWorkspaceChoice, SurfaceWorkspaceSource, WorkspaceProgress } from '@cherrystudio/plugin-sdk/server'
import type { EventPayload, InputFor, OutputFor, WindowId } from '@shared/ipc/types'
import { workspaceChoice, workspaceProgress } from '@shared/utils/pluginSurfaces'

type Operation = InputFor<'plugin.workspace.resolve'>
type Choice = { owner: WindowId; value: SurfaceWorkspaceChoice }

/** The wizard receives a handle. Only the issuing activation holds the provider callbacks. */
export class WorkspaceChoices {
  private readonly choices = new Map<string, Choice>()
  private readonly running = new Map<string, { owner: WindowId; controller: AbortController }>()
  private epoch = 0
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
    const epoch = this.epoch
    const { items, next } = await this.source.list(cursor, signal)
    await this.identify(signal)
    signal.throwIfAborted()
    if (epoch !== this.epoch || items.length > 100) throw new Error('Invalid workspace list')
    const entries = items.map((value) => {
      const { label, description, name, path } = value
      return workspaceChoice.parse({ token: randomUUID(), label, description, name, path })
    })
    for (const [index, entry] of entries.entries()) {
      while (this.choices.size >= 1000) this.choices.delete(this.choices.keys().next().value!)
      this.choices.set(entry.token, { owner: windowId, value: items[index] })
    }
    return { items: entries, next }
  }

  async resolve(
    windowId: WindowId,
    { pluginId, generation, token, operationId, phase }: Operation,
    signal: AbortSignal,
    send: (event: EventPayload<'plugin.workspace.progress'>) => void
  ): Promise<OutputFor<'plugin.workspace.resolve'>> {
    const key = JSON.stringify([windowId, operationId])
    const choice = this.choices.get(token)
    if (!choice || choice.owner !== windowId || this.running.has(key)) throw new Error('Invalid workspace operation')
    const controller = new AbortController()
    this.running.set(key, { owner: windowId, controller })
    signal = AbortSignal.any([signal, controller.signal])
    try {
      await this.identify(signal)
      signal.throwIfAborted()
      const reportProgress = (progress: WorkspaceProgress) => {
        if (!signal.aborted && this.running.get(key)?.controller === controller)
          send({ pluginId, generation, operationId, progress: workspaceProgress.parse(progress) })
      }
      const result =
        phase === 'preflight'
          ? await choice.value.preflight(signal)
          : { status: 'ready' as const, path: await choice.value.prepare({ operationId, signal, reportProgress }) }
      signal.throwIfAborted()
      return result
    } finally {
      this.running.delete(key)
    }
  }

  cancel(windowId: WindowId, operationId: string) {
    this.running.get(JSON.stringify([windowId, operationId]))?.controller.abort()
  }

  clear(windowId?: WindowId) {
    if (windowId === undefined) this.epoch++
    for (const [token, choice] of this.choices)
      if (windowId === undefined || choice.owner === windowId) this.choices.delete(token)
    for (const op of this.running.values()) if (windowId === undefined || op.owner === windowId) op.controller.abort()
  }
}
