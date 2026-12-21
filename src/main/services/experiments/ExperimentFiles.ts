import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

import * as z from 'zod'

import { requestExperiment } from '../experimentApi'

const slots = z.record(z.string(), z.string())
const record = z.object({ id: z.uuidv4(), withdrawing: z.boolean().optional() })

// The SDK owns enrollment. This adapter also delivers pending deletions when analytics is off.
export class ExperimentFiles {
  constructor(private readonly path: () => string) {}
  private read(): Record<string, string> {
    const file = this.path()
    return existsSync(file) ? slots.parse(JSON.parse(readFileSync(file, 'utf8'))) : {}
  }
  private write(data: Record<string, string>) {
    const file = this.path()
    writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600, flush: true })
    renameSync(file + '.tmp', file)
  }
  getItem(key: string): string | null {
    return this.read()[key] ?? null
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
    const pending: Promise<void>[] = []
    for (const [slot, raw] of Object.entries(this.read())) {
      const match = /^experiments\.v1\/([^/]+)\/(cherrystudio\.[a-z][a-z0-9_-]{0,47})$/.exec(slot)
      if (!match) continue
      const value = JSON.parse(raw)
      const { id, withdrawing } = record.parse(value)
      if (client === match[1] && !withdrawing) continue
      if (!withdrawing) this.setItem(slot, JSON.stringify({ ...value, withdrawing: true }))
      pending.push(this.erase(slot, match[2], id))
    }
    await Promise.allSettled(pending)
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
