import type { Assigned, ExperimentStorage } from './ExperimentStorage'

type EventBatch = { assignment_id: string } & ({ events: Assigned['events'] } | { withdraw: true })

export class ExperimentEvents {
  private sending = false
  private exposureTimer?: NodeJS.Timeout
  constructor(
    private readonly storage: ExperimentStorage,
    private readonly send: (body: EventBatch) => Promise<unknown>,
    private readonly active: (state: Assigned) => boolean
  ) {}
  track(s: Assigned, kind: string, route: string, at: Date) {
    const key = kind === 'foreground' ? at.toISOString().slice(0, 10) : kind + '/' + route
    if (!s.seen.includes(key) && s.events.length < 64) {
      this.storage.save({ ...s, seen: [...s.seen, key], events: [...s.events, { kind, route, at: at.toISOString() }] })
    }
    // Give the following click, skip or provider choice a chance to join the durable exposure.
    if (kind === 'exposure') this.exposureTimer ??= setTimeout(() => void this.flush(), 80).unref()
    else void this.flush()
  }
  async flush() {
    clearTimeout(this.exposureTimer)
    this.exposureTimer = undefined
    if (this.sending) return
    this.sending = true
    let withdrawing = false
    try {
      for (;;) {
        const s = this.storage.read()
        if (s?.status === 'withdraw') {
          withdrawing = true
          await this.send({ assignment_id: s.id, withdraw: true })
          this.storage.save({ status: 'outside' })
          return
        }
        if (s?.status !== 'assigned' || !s.events.length || !this.active(s)) return
        const events = s.events.slice(0, 32)
        await this.send({ assignment_id: s.assignment.assignment_id, events })
        const latest = this.storage.read()
        if (latest?.status === 'assigned' && latest.assignment.assignment_id === s.assignment.assignment_id)
          this.storage.save({ ...latest, events: latest.events.slice(events.length) })
      }
    } catch {
      // Durable events are retried on foreground/startup.
    } finally {
      this.sending = false
      if (!withdrawing && this.storage.read()?.status === 'withdraw') void this.flush()
    }
  }
}
