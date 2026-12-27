import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type { MenuId } from '@cherrystudio/protocol/ui/menu'
import type { ContextReader } from '@shared/types/command'
import {
  type CommandId,
  findCommandDefinition,
  evaluateContextExpr,
  extractReferencedKeys,
  parseContextExpr
} from '@shared/utils/command'

import type { CommandReference } from './CommandService'
import { type ContributionReader, windowContributions } from './contributions'

interface Presentation {
  /** Per-projection reference to view-owned presentation. Never serialized. */
  source?: symbol
  group?: string
  order?: number
  when?: string
  precondition?: string
  toggled?: string
  enabled?: boolean
  checked?: boolean
  disabledReason?: string
  iconKey?: string
  destructive?: boolean
  shortcutLabel?: string
  executeImmediately?: boolean
}

const builtinMenus: Partial<Record<MenuId, readonly { command: CommandId; group: string; order: number }[]>> = {
  'command.palette': [
    { command: 'app.search', group: 'navigation', order: 10 },
    { command: 'topic.create', group: 'topic', order: 10 }
  ],
  'chat.input.tools.context': [{ command: 'topic.create', group: 'chat', order: 10 }],
  'chat.input.toolbar': [{ command: 'topic.create', group: 'topic', order: 10 }]
}
type BuiltinState = { label: string; enabled: boolean; iconKey?: string; shortcutLabel?: string; accelerator?: string }
type CommandEntry = Presentation & { type: 'command'; label: string }
type Builtin = CommandEntry & BuiltinState & Extract<CommandReference, { builtin: true }>
type Leaf = CommandEntry & Exclude<CommandReference, { builtin: true }>
type Branch = Presentation & {
  type: 'submenu'
  submenu: MenuId | symbol
  label: string
  collapseSingle?: boolean
  children?: readonly MenuEntry[]
}
export type MenuEntry =
  | Leaf
  | Branch
  | (Presentation & { type: 'dynamic'; resolve: (target: CommandTarget) => readonly MenuEntry[] })
export type ProjectedItem =
  | Builtin
  | Leaf
  | (Omit<Branch, 'children'> & { children: ProjectedItem[] })
  | { type: 'separator' }

export class MenuRegistryService {
  constructor(private readonly contributions: ContributionReader) {}
  readonly getVersion = () => this.contributions.getVersion()
  readonly subscribe = (listener: () => void) => this.contributions.subscribe(listener)
  has(location: MenuId) {
    return !!builtinMenus[location]?.length || this.contributions.snapshot.menus.has(location)
  }

  resolve(
    location: MenuId,
    target: CommandTarget,
    context: ContextReader,
    entries: readonly MenuEntry[] = [],
    getState?: (command: CommandId, context: ContextReader) => BuiltinState
  ) {
    const { menus } = this.contributions.snapshot
    const keys = new Set<string>()
    const evaluate = (source?: string) => {
      if (source === undefined) return true
      const expr = parseContextExpr(source)
      for (const key of extractReferencedKeys(expr)) keys.add(key)
      return evaluateContextExpr(expr, context)
    }
    const ancestors = new Set<MenuId | symbol>()
    const visit = (
      id: MenuId | symbol,
      local: readonly MenuEntry[],
      enabled: boolean,
      reason?: string
    ): ProjectedItem[] => {
      if (ancestors.has(id) || ancestors.size >= 16) return []
      ancestors.add(id)
      const items: ProjectedItem[] = []
      const groups = new Map<string | undefined, ProjectedItem[]>()
      const flattened: (Builtin | Leaf | Branch)[] = []
      for (const entry of typeof id === 'symbol' ? [] : (builtinMenus[id] ?? [])) {
        const { command } = entry
        for (const key of extractReferencedKeys(findCommandDefinition(command)?.enablement)) keys.add(key)
        const state = getState?.(command, context) ?? { label: command, enabled: false }
        flattened.push({ ...entry, ...state, type: 'command', builtin: true })
      }
      const expand = (entry: MenuEntry, depth: number) => {
        if (depth >= 16 || !evaluate(entry.when)) return
        if (entry.type === 'dynamic') {
          const active = entry.enabled !== false && evaluate(entry.precondition)
          for (const child of entry.resolve(target))
            expand(
              {
                ...child,
                enabled: active && child.enabled !== false,
                disabledReason: active ? child.disabledReason : entry.disabledReason
              },
              depth + 1
            )
        } else flattened.push(entry.type === 'command' ? { ...entry, builtin: false } : entry)
      }
      for (const entry of local) expand(entry, 0)
      for (const registration of typeof id === 'symbol' ? [] : (menus.get(id) ?? [])) expand(registration(), 0)
      for (const entry of flattened.sort(
        (a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER)
      )) {
        const active = enabled && entry.enabled !== false && evaluate(entry.precondition)
        const disabledReason = active ? undefined : (reason ?? entry.disabledReason)
        const checked = entry.toggled === undefined ? entry.checked : evaluate(entry.toggled)
        let item: ProjectedItem
        if (entry.type === 'submenu') {
          const children = visit(entry.submenu, entry.children ?? [], active, disabledReason)
          if (!children.length) continue
          item =
            entry.collapseSingle && children.length === 1 && children[0].type !== 'separator'
              ? { ...children[0], label: entry.label, iconKey: entry.iconKey ?? children[0].iconKey }
              : { ...entry, enabled: active, disabledReason, children }
        } else {
          item = { ...entry, enabled: active, checked, disabledReason }
        }
        const group = groups.get(entry.group)
        if (group) group.push(item)
        else groups.set(entry.group, [item])
      }
      for (const group of groups.values()) {
        if (items.length) items.push({ type: 'separator' })
        items.push(...group)
      }
      ancestors.delete(id)
      return items
    }
    return { items: visit(location, entries, true), keys: [...keys] }
  }
}
export const menuRegistryService = new MenuRegistryService(windowContributions)
