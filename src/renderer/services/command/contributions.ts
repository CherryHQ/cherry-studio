import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type { MenuId } from '@cherrystudio/protocol/ui/menu'
import { loggerService } from '@logger'
import { type KeybindingCandidate, REGISTERED_KEYBINDINGS, parseContextExpr } from '@shared/utils/command'
import { isValidShortcut, normalizeShortcutBinding } from '@shared/utils/shortcut'

import type { MenuEntry } from './MenuRegistryService'

export interface CommandHandler {
  activate?: (event: string) => Promise<void>
  run: (target: CommandTarget, args?: unknown, signal?: AbortSignal) => unknown
}
export interface CommandBatch {
  pluginId?: string
  commands?: readonly (readonly [string, CommandHandler])[]
  menus?: readonly (readonly [MenuId, () => MenuEntry])[]
  bindings?: readonly KeybindingCandidate[]
  replacements?: readonly { builtin: string; command: string; enabled: () => boolean }[]
}

export function compileBinding({
  command,
  key,
  when
}: {
  command: string
  key: string
  when?: string
}): KeybindingCandidate {
  const tokens = key.split('+').map((value) => value.trim())
  const binding = normalizeShortcutBinding(tokens)
  if (!command.startsWith('plugin.') || tokens.length !== binding.length || !isValidShortcut(binding))
    throw new Error('Invalid binding for ' + command)
  return { command, scope: 'renderer', binding, when: when ? parseContextExpr(when) : undefined }
}

export function compileMenu(entry: MenuEntry, translate?: (key: string) => string) {
  for (const source of [entry.when, entry.precondition, entry.toggled])
    if (source !== undefined) parseContextExpr(source)
  const snapshot = { ...entry }
  return (): MenuEntry =>
    !translate || snapshot.type === 'dynamic'
      ? snapshot
      : {
          ...snapshot,
          label: translate(snapshot.label),
          disabledReason: snapshot.disabledReason ? translate(snapshot.disabledReason) : undefined
        }
}

export function buildIndex(batches: Iterable<CommandBatch>): Readonly<{
  commands: ReadonlyMap<string, Readonly<CommandHandler>>
  menus: ReadonlyMap<MenuId, readonly (() => MenuEntry)[]>
  bindings: readonly KeybindingCandidate[]
  replacements: NonNullable<CommandBatch['replacements']>
}> {
  const commands = new Map<string, CommandHandler>()
  const menus = new Map<MenuId, (() => MenuEntry)[]>()
  const bindings: KeybindingCandidate[] = [...REGISTERED_KEYBINDINGS]
  const replacements: NonNullable<CommandBatch['replacements']>[number][] = []
  const usage = new Map<string, { commands: number; menus: number; bindings: number }>()
  for (const batch of batches) {
    if (batch.pluginId) {
      const count = usage.get(batch.pluginId) ?? { commands: 0, menus: 0, bindings: 0 }
      count.commands += batch.commands?.length ?? 0
      count.menus += batch.menus?.length ?? 0
      count.bindings += batch.bindings?.length ?? 0
      if (count.commands > 64 || count.menus > 160 || count.bindings > 64)
        throw new Error('Exceeded command contribution quota')
      usage.set(batch.pluginId, count)
    }
    for (const [id, handler] of batch.commands ?? []) {
      if (!/^plugin\.[\w.-]+\.[\w.-]+$/.test(id) || commands.has(id))
        throw new Error('Invalid or duplicate plugin command: ' + id)
      commands.set(id, handler)
    }
    for (const [id, entry] of batch.menus ?? []) {
      const group = menus.get(id) ?? []
      group.push(entry)
      menus.set(id, group)
    }
    bindings.push(...(batch.bindings ?? []))
    for (const rule of batch.replacements ?? []) {
      if (rule.builtin !== 'app.search' || !rule.command.startsWith('plugin.'))
        throw new Error('Replacement not permitted: ' + rule.builtin)
      replacements.push(rule)
    }
  }
  return { commands, menus, bindings, replacements }
}

/** Build every lookup before exposing a new window snapshot to synchronous observers. */
export class CommandContributions {
  private readonly listeners = new Set<() => void>()
  private version = 0
  private current = buildIndex([])
  get snapshot() {
    return this.current
  }
  readonly getVersion = () => this.version
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  replace(next: ReturnType<typeof buildIndex>) {
    this.current = next
    this.version++
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (error) {
        logger.error('Contribution listener failed', error as Error)
      }
    }
  }
}

const logger = loggerService.withContext('CommandContributions')
export type ContributionReader = Pick<CommandContributions, 'snapshot' | 'getVersion' | 'subscribe'>
const owner = new CommandContributions()
export const windowContributions: ContributionReader = owner
export const pluginCommandHost: Pick<CommandContributions, 'replace'> = owner
