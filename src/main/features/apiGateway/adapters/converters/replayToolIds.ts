/** A client can restart its call counter after a result. Message rules deduplicate IDs across the entire request. */
export class ReplayToolIds {
  private readonly current = new Map<string, { id: string; completed: boolean }>()
  private readonly used = new Set<string>()
  private readonly assigned = new Map<object, string>()
  private next = 0

  call(block: object, id: string): string {
    let call = this.current.get(id)
    if (!call || call.completed) {
      let resolved = id
      while (this.used.has(resolved)) resolved = `call_replay_${this.next++}`
      this.used.add(resolved)
      call = { id: resolved, completed: false }
      this.current.set(id, call)
    }
    this.assigned.set(block, call.id)
    return call.id
  }

  result(block: object, id: string): string {
    const call = this.current.get(id)
    if (call) call.completed = true
    const resolved = call?.id ?? id
    this.assigned.set(block, resolved)
    return resolved
  }

  get(block: object): string {
    return this.assigned.get(block)!
  }
}
