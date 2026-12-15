import type { CommandTarget } from '@cherrystudio/protocol/domain/command-target'
import type { MenuId } from '@cherrystudio/protocol/ui/menu'
import type { ContextReader } from '@shared/types/command'
import { evaluateContextExpr, extractReferencedKeys, parseContextExpr } from '@shared/utils/command'

interface Presentation {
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

type Leaf = Presentation & { type: 'command'; command: string; label: string; args?: unknown }
type Branch = Presentation & {
  type: 'submenu'
  submenu: MenuId
  label: string
  collapseSingle?: boolean
  children?: readonly MenuEntry[]
}
export type MenuEntry =
  | Leaf
  | Branch
  | (Presentation & { type: 'dynamic'; resolve: (target: CommandTarget) => readonly MenuEntry[] })
export type ProjectedItem = Leaf | (Omit<Branch, 'children'> & { children: ProjectedItem[] }) | { type: 'separator' }

export class MenuRegistryService {
  private readonly locations = new Map<MenuId, Set<() => MenuEntry>>()
  private readonly listeners = new Set<() => void>()
  private version = 0
  readonly getVersion = () => this.version
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private changed() {
    this.version++
    for (const listener of this.listeners) listener()
  }
  has(location: MenuId) {
    return this.locations.has(location)
  }

  register(location: MenuId, entry: MenuEntry, translate?: (key: string) => string) {
    for (const source of [entry.when, entry.precondition, entry.toggled])
      if (source !== undefined) parseContextExpr(source)
    const bucket = this.locations.get(location) ?? new Set<() => MenuEntry>()
    const snapshot = { ...entry }
    const registration = () => {
      if (!translate || snapshot.type === 'dynamic') return snapshot
      return {
        ...snapshot,
        label: translate(snapshot.label),
        disabledReason: snapshot.disabledReason ? translate(snapshot.disabledReason) : undefined
      }
    }
    bucket.add(registration)
    this.locations.set(location, bucket)
    this.changed()
    return () => {
      if (!bucket.delete(registration)) return
      if (!bucket.size) this.locations.delete(location)
      this.changed()
    }
  }

  resolve(location: MenuId, target: CommandTarget, context: ContextReader, entries: readonly MenuEntry[] = []) {
    const keys = new Set<string>()
    const evaluate = (source?: string) => {
      if (source === undefined) return true
      const expr = parseContextExpr(source)
      for (const key of extractReferencedKeys(expr)) keys.add(key)
      return evaluateContextExpr(expr, context)
    }
    const ancestors = new Set<MenuId>()
    const visit = (id: MenuId, local: readonly MenuEntry[], enabled: boolean, reason?: string): ProjectedItem[] => {
      if (ancestors.has(id) || ancestors.size >= 16) return []
      ancestors.add(id)
      const items: ProjectedItem[] = []
      const groups = new Map<string | undefined, ProjectedItem[]>()
      const flattened: (Leaf | Branch)[] = []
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
        } else flattened.push(entry)
      }
      for (const entry of local) expand(entry, 0)
      for (const registration of this.locations.get(id) ?? []) expand(registration(), 0)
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
export const menuRegistryService = new MenuRegistryService()
