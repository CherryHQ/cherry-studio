import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import { loggerService } from '@logger'
import type { CommandId } from '@shared/utils/command'

import { type ContributionReader, windowContributions } from './contributions'

export type CommandReference =
  | { builtin: true; command: CommandId; args?: never }
  | { builtin?: false; command: string; args?: unknown }

const logger = loggerService.withContext('CommandService')
type Schedule = (run: () => void) => void
interface CommandView {
  handler: (command: string, target: CommandTarget, args?: unknown, schedule?: Schedule) => unknown
  accepts: (id: string) => boolean
}
export class CommandService {
  constructor(private readonly contributions: ContributionReader) {}
  private readonly views = new Map<string, CommandView>()
  private readonly running = new Set<string>()

  registerView(viewId: string, handler: CommandView['handler'], ids: readonly string[] | CommandView['accepts']) {
    if (
      !viewId ||
      this.views.has(viewId) ||
      (typeof ids !== 'function' && ids.some((id) => !id || id.startsWith('plugin.')))
    )
      throw new Error('Invalid or duplicate command view: ' + viewId)
    const view = { handler, accepts: typeof ids === 'function' ? ids : (id: string) => ids.includes(id) }
    this.views.set(viewId, view)
    return () => {
      if (this.views.get(viewId) === view) this.views.delete(viewId)
    }
  }

  has(id: string, target?: CommandTarget) {
    if (!id.startsWith('plugin.')) return !!target?.viewId && this.views.get(target.viewId)?.accepts(id) === true
    return this.contributions.snapshot.commands.has(id)
  }

  bind(item: CommandReference, target: CommandTarget, executeFocused: (command: CommandId) => void) {
    return (schedule?: Schedule) => {
      if (item.builtin) return executeFocused(item.command)
      void this.execute(item.command, target, item.args, { schedule }).catch((error: unknown) =>
        logger.error('Command failed', error as Error)
      )
    }
  }

  async execute(
    id: string,
    target: CommandTarget = {},
    args?: unknown,
    options?: { signal?: AbortSignal; schedule?: Schedule; onDispatch?: () => void }
  ) {
    // oxlint-disable-next-line no-restricted-globals -- Isolate one small target and its arguments per command invocation, before lazy activation.
    const input = structuredClone({ target, args })
    if (!id.startsWith('plugin.')) {
      const viewId = input.target.viewId
      const view = viewId === undefined ? undefined : this.views.get(viewId)
      if (!view?.accepts(id)) throw new Error('Command unavailable in this view: ' + id)
      return options?.schedule
        ? view.handler(id, input.target, input.args, options.schedule)
        : view.handler(id, input.target, input.args)
    }
    if (input.target.viewId !== undefined) Reflect.deleteProperty(input.target, 'viewId')
    const handler = this.contributions.snapshot.commands.get(id)
    if (!handler) throw new Error('Missing command handler: ' + id)
    options?.signal?.throwIfAborted()
    if (handler.activate) {
      await handler.activate('onCommand:' + id)
      if (this.contributions.snapshot.commands.get(id) !== handler) throw new Error('Command unloaded: ' + id)
    }
    options?.signal?.throwIfAborted()
    options?.onDispatch?.()
    return options?.signal
      ? handler.run(input.target, input.args, options.signal)
      : handler.run(input.target, input.args)
  }

  runBuiltin(id: CommandId, original: () => void, args?: unknown) {
    const replacement = this.contributions.snapshot.replacements.find(
      (entry) => entry.builtin === id && entry.enabled() && this.has(entry.command)
    )
    if (!replacement || this.running.has(id)) return original()
    this.running.add(id)
    const controller = new AbortController()
    let dispatched = false
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Cancel this invocation only. Other commands can share the pending activation.
        controller.abort()
        reject(new Error('Command replacement timed out'))
      }, 2000)
    })
    return Promise.race([
      this.execute(replacement.command, {}, args, {
        signal: controller.signal,
        onDispatch: () => {
          dispatched = true
        }
      }),
      timeout
    ])
      .catch((error: unknown) => {
        if (dispatched) {
          logger.warn(`Replacement for ${id} failed after dispatch`, error as Error)
          return
        }
        logger.warn(`Falling back to ${id}`, error as Error)
        original()
      })
      .finally(() => {
        clearTimeout(timer)
        this.running.delete(id)
      })
  }
}
export const commandService = new CommandService(windowContributions)
