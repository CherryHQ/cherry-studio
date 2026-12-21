import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

import * as z from 'zod'

import { requestExperiment } from '../experimentApi'

const slots = z.record(z.string(), z.unknown())
const record = z.object({ id: z.uuidv4(), withdrawing: z.boolean().optional() })

// The SDK owns enrollment. This adapter also delivers pending deletions when analytics is off.
export class ExperimentFiles {
  constructor(private readonly path: () => string) {}
  private read(): Record<string, unknown> {
    const file = this.path()
    return existsSync(file) ? slots.parse(JSON.parse(readFileSync(file, 'utf8'))) : {}
  }
  private write(data: Record<string, unknown>) {
    const file = this.path()
    writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600, flush: true })
    renameSync(file + '.tmp', file)
  }
  getItem(key: string): string | null {
    const value = this.read()[key]
    return value === undefined ? null : z.string().parse(value)
  }
  setItem(key: string, value: string) {
    this.write({ ...this.read(), [key]: value })
  }
  removeItem(key: string) {
    const data = this.read()
    delete data[key]
    this.write(data)
  }
  async sync(client: string | null) {
    const data = this.read()
    const pending: [string, string, string][] = []
    let damaged = false
    let changed = false
    for (const [slot, raw] of Object.entries(data)) {
      const match = /^experiments\.v1\/([^/]+)\/(cherrystudio\.[a-z][a-z0-9_-]{0,47})$/.exec(slot)
      if (!match) continue
      try {
        const value = JSON.parse(z.string().parse(raw))
        const { id, withdrawing } = record.parse(value)
        if (client === match[1] && !withdrawing) continue
        if (!withdrawing) {
          data[slot] = JSON.stringify({ ...value, withdrawing: true })
          changed = true
        }
        pending.push([slot, match[2], id])
      } catch {
        // Preserve unreadable records without blocking erasure of other experiments.
        damaged = true
      }
    }
    if (changed) this.write(data)
    await Promise.allSettled(pending.map(([slot, key, id]) => this.erase(slot, key, id)))
    if (damaged) throw new Error('Invalid experiment storage record')
  }
  private async erase(slot: string, key: string, id: string) {
    const result = await requestExperiment(key, new AbortController().signal, 'events', {
      assignment_id: id,
      withdraw: true
    })
    z.object({ success: z.literal(true) }).parse(result)
    const current = this.getItem(slot)
    if (current && record.parse(JSON.parse(current)).id === id) this.removeItem(slot)
  }
}
