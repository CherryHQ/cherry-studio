import type { ContextValue } from '@shared/types/command'

type Listener = () => void
type Values = Readonly<Record<string, ContextValue>>

export class ContextKeyStore {
  private readonly stacks = new Map<string, { value: ContextValue }[]>()
  private readonly listeners = new Map<string | undefined, Set<Listener>>()
  private readonly revisions = new Map<string, number>()
  private version = 0
  private cached?: ReadonlyMap<string, ContextValue>

  constructor(
    private readonly base = new Map<string, ContextValue>(),
    private readonly parent?: ContextKeyStore
  ) {}

  readonly get = (key: string): ContextValue => {
    const entry = this.stacks.get(key)?.at(-1)
    if (entry) return entry.value
    return this.base.has(key) ? this.base.get(key) : this.parent?.get(key)
  }

  has(key: string) {
    return this.base.has(key) || this.stacks.has(key)
  }

  createOverlay(values: Values) {
    return new ContextKeyStore(new Map(Object.entries(values)), this)
  }

  snapshot(): ReadonlyMap<string, ContextValue> {
    if (!this.parent && this.cached) return this.cached
    const result = new Map(this.parent?.snapshot())
    for (const key of [...this.base.keys(), ...this.stacks.keys()]) {
      const value = this.get(key)
      if (value === undefined) result.delete(key)
      else result.set(key, value)
    }
    return (this.cached = result)
  }

  set(key: string, value: ContextValue) {
    const previous = this.get(key)
    this.base.set(key, value)
    this.notify(key, previous)
  }

  readonly register = (key: string, value: ContextValue) => {
    const previous = this.get(key)
    const stack = this.stacks.get(key) ?? []
    const entry = { value }
    stack.push(entry)
    this.stacks.set(key, stack)
    this.notify(key, previous)
    return () => {
      const index = stack.indexOf(entry)
      if (index < 0) return
      const current = this.get(key)
      stack.splice(index, 1)
      if (!stack.length) this.stacks.delete(key)
      this.notify(key, current)
    }
  }

  private notify(key: string, previous: ContextValue) {
    if (Object.is(previous, this.get(key))) return
    this.cached = undefined
    this.revisions.set(key, ++this.version)
    for (const listener of this.listeners.get(key) ?? []) listener()
    for (const listener of this.listeners.get(undefined) ?? []) listener()
  }

  revision(keys?: readonly string[]): number {
    if (!keys) return this.version + (this.parent?.revision() ?? 0)
    let result = 0
    for (const key of keys) {
      result += this.revisions.get(key) ?? 0
      if (!this.base.has(key) && !this.stacks.has(key)) result += this.parent?.revision([key]) ?? 0
    }
    return result
  }

  subscribe(keys: readonly string[] | undefined, listener: Listener) {
    const watched = new Set(keys ?? [undefined])
    for (const key of watched) {
      const set = this.listeners.get(key) ?? new Set()
      set.add(listener)
      this.listeners.set(key, set)
    }
    const release = this.parent?.subscribe(
      keys?.filter((key) => !this.base.has(key)),
      listener
    )
    return () => {
      release?.()
      for (const key of watched) {
        const set = this.listeners.get(key)
        set?.delete(listener)
        if (!set?.size) this.listeners.delete(key)
      }
    }
  }
}
