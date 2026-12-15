// Each host owns its registry. Keep this module usable without Electron or the Main container.
export class ProcessRegistry<Id extends string, Entry extends object> {
  private readonly entries = new Map<Id, Entry>()
  private closed = false

  get sealed(): boolean {
    return this.closed
  }

  get(id: Id): Entry | undefined {
    return this.entries.get(id)
  }

  values() {
    return this.entries.values()
  }

  register(id: Id, entry: Entry): void {
    if (this.closed) throw new Error('ProcessManager is not accepting new processes')
    if (this.entries.has(id)) throw new Error(`Process '${id}' is already registered`)
    this.entries.set(id, entry)
  }

  release(id: Id, entry: Entry): boolean {
    return this.entries.get(id) === entry && this.entries.delete(id)
  }

  async seal(stop: (entry: Entry) => Promise<void>): Promise<void> {
    this.closed = true
    // A stop can release an entry synchronously. Each owner decides when cleanup is confirmed.
    await Promise.all([...this.entries.values()].map(stop))
  }
}
