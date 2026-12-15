import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import { loggerService } from '@logger'
import type { CommandId } from '@shared/utils/command'

const logger = loggerService.withContext('CommandService')
type Handler = (target: CommandTarget, args?: unknown) => unknown
interface CommandView {
  handler: (command: string, target: CommandTarget, args?: unknown) => unknown
  ids: readonly string[]
}
type Declaration = { label: string; activate: (event: string) => Promise<void>; pending?: Promise<void> }
type Replacement = { command: string; enabled: () => boolean }
const replaceable: ReadonlySet<string> = new Set<CommandId>(['app.search'])

function add<T>(map: Map<string, T>, id: string, value: T) {
  if (!/^plugin\.[\w.-]+\.[\w.-]+$/.test(id) || map.has(id))
    throw new Error(`Invalid or duplicate plugin command: ${id}`)
  map.set(id, value)
  return () => {
    if (map.get(id) === value) map.delete(id)
  }
}

export class CommandService {
  private readonly views = new Map<string, CommandView>()
  private readonly handlers = new Map<string, Handler>()
  private readonly declarations = new Map<string, Declaration>()
  private readonly replacements = new Map<string, Replacement[]>()
  private readonly running = new Set<string>()

  declare(id: string, label: string, activate: Declaration['activate']) {
    return add(this.declarations, id, { label, activate })
  }

  register(id: string, handler: Handler) {
    return add(this.handlers, id, handler)
  }

  registerView(viewId: string, handler: CommandView['handler'], ids: readonly string[]) {
    if (!viewId || this.views.has(viewId) || ids.some((id) => !id || id.startsWith('plugin.')))
      throw new Error('Invalid or duplicate command view: ' + viewId)
    const view = { handler, ids }
    this.views.set(viewId, view)
    return () => {
      if (this.views.get(viewId) === view) this.views.delete(viewId)
    }
  }

  has(id: string, target?: CommandTarget) {
    if (!id.startsWith('plugin.')) return !!target?.viewId && this.views.get(target.viewId)?.ids.includes(id) === true
    return this.handlers.has(id) || this.declarations.has(id)
  }

  async execute(id: string, target: CommandTarget = {}, args?: unknown, signal?: AbortSignal) {
    // oxlint-disable-next-line no-restricted-globals -- Isolate one small target and its arguments per command invocation, before lazy activation.
    const input = structuredClone({ target, args })
    if (!id.startsWith('plugin.')) {
      const viewId = input.target.viewId
      const view = viewId === undefined ? undefined : this.views.get(viewId)
      if (!view?.ids.includes(id)) throw new Error('Command unavailable in this view: ' + id)
      return view.handler(id, input.target, input.args)
    }
    if (input.target.viewId !== undefined) Reflect.deleteProperty(input.target, 'viewId')
    const declaration = this.declarations.get(id)
    if (!this.handlers.has(id) && declaration) {
      declaration.pending ??= declaration.activate('onCommand:' + id).finally(() => {
        declaration.pending = undefined
      })
      await declaration.pending
      if (this.declarations.get(id) !== declaration) throw new Error(`Command unloaded: ${id}`)
    }
    signal?.throwIfAborted()
    const handler = this.handlers.get(id)
    if (!handler) throw new Error(`Missing command handler: ${id}`)
    return handler(input.target, input.args)
  }

  replace(builtin: string, command: string, enabled: () => boolean) {
    if (!replaceable.has(builtin) || !command.startsWith('plugin.'))
      throw new Error(`Replacement not permitted: ${builtin}`)
    const entries = this.replacements.get(builtin) ?? []
    const entry = { command, enabled }
    entries.push(entry)
    this.replacements.set(builtin, entries)
    return () => {
      const index = entries.indexOf(entry)
      if (index >= 0) entries.splice(index, 1)
      if (!entries.length && this.replacements.get(builtin) === entries) this.replacements.delete(builtin)
    }
  }

  runBuiltin(id: CommandId, original: () => void, args?: unknown) {
    const replacement = this.replacements.get(id)?.find((entry) => entry.enabled() && this.has(entry.command))
    if (!replacement || this.running.has(id)) return original()
    this.running.add(id)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Cancel this invocation only. Other commands can share the pending activation.
        controller.abort()
        reject(new Error('Command replacement timed out'))
      }, 2000)
    })
    return Promise.race([this.execute(replacement.command, {}, args, controller.signal), timeout])
      .catch((error: unknown) => {
        logger.warn(`Falling back to ${id}`, error as Error)
        original()
      })
      .finally(() => {
        clearTimeout(timer)
        this.running.delete(id)
      })
  }
}
export const commandService = new CommandService()
