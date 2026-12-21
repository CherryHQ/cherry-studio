import type * as z from 'zod'

import { type ExperimentRequest, requestExperiment } from '../experimentApi'
import { recoverAssignment } from './ExperimentAssignment'
import { ExperimentEvents } from './ExperimentEvents'
import { type assignment, ExperimentStorage, type Pending } from './ExperimentStorage'

export const day = 86400000
export abstract class ExperimentSession {
  protected controller = new AbortController()
  protected readonly storage: ExperimentStorage
  private readonly events: ExperimentEvents
  private enrolling = false
  constructor(
    private readonly key: string,
    path: () => string,
    protected readonly authorized: (client: string) => boolean,
    protected readonly enabled: () => boolean = () => true
  ) {
    this.storage = new ExperimentStorage(path)
    this.events = new ExperimentEvents(
      this.storage,
      (body) => this.request('events', body),
      (s) => this.enabled() && this.authorized(s.client)
    )
  }
  protected request(...args: ExperimentRequest) {
    return requestExperiment(this.key, this.controller.signal, ...args)
  }
  protected load() {
    const s = this.storage.read()
    if (s?.status === 'assigned') {
      const start = Date.parse(s.assignment.assigned_at) - s.offset
      if (Date.now() - start >= 31 * day)
        this.storage.save({ status: 'expired', id: s.assignment.assignment_id, until: start + 186 * day })
    }
    const state = this.storage.read()
    if (state?.status === 'expired' && Date.now() >= state.until) this.storage.save({ status: 'outside' })
    return this.storage.read()
  }
  protected async assign(p: Pending, restart: boolean, parse: (raw: unknown) => z.infer<typeof assignment>) {
    if (this.enrolling || !this.enabled() || !this.authorized(p.body.client_id)) return
    if (!restart) this.storage.save(p)
    this.enrolling = true
    const current = () => this.storage.read() === p && this.authorized(p.body.client_id) && this.enabled()
    try {
      const result = await recoverAssignment(p, restart, (body) => this.request('enroll', body), parse, current)
      if (this.storage.read() !== p) return
      if (!current()) {
        this.withdraw()
        return
      }
      if (!result) {
        this.storage.save({ status: 'outside' })
        return
      }
      const a = result.value
      if (a.assignment_id !== p.body.assignment_id || a.experiment !== p.experiment)
        throw new Error('Assignment mismatch')
      this.storage.save({
        status: 'assigned',
        client: p.body.client_id,
        assignment: a,
        offset: result.recovered ? 0 : Date.parse(a.assigned_at) + 1 - Date.now(),
        seen: [],
        events: []
      })
      return result
    } catch {
      if (this.storage.read() === p) this.withdraw()
      return
    } finally {
      this.enrolling = false
    }
  }

  syncConsent(enabled: boolean) {
    try {
      const s = this.load()
      const client = s?.status === 'pending' ? s.body.client_id : s?.status === 'assigned' ? s.client : undefined
      if (
        (client && (!enabled || !this.authorized(client))) ||
        (s?.status === 'expired' && !enabled) ||
        (s?.status === 'pending' && (!this.enabled() || Date.now() - s.started >= 31 * day))
      ) {
        this.withdraw()
      } else if (this.enabled() || s?.status === 'withdraw') void this.events.flush()
    } catch {
      /* Fail closed on corrupt local state. */
    }
  }
  withdraw() {
    const s = this.storage.read()
    if (!s || s.status === 'outside') return
    if (s.status !== 'withdraw') {
      const id =
        s.status === 'pending' ? s.body.assignment_id : s.status === 'assigned' ? s.assignment.assignment_id : s.id
      this.controller.abort()
      this.controller = new AbortController()
      this.storage.save({ status: 'withdraw', id })
    }
    void this.events.flush()
  }
  track(kind: string, route = '') {
    try {
      const s = this.load()
      if (!this.enabled() || s?.status !== 'assigned' || s.assignment.arm === 'outside' || !this.authorized(s.client))
        return
      const at = new Date(Date.now() + s.offset)
      const age = at.getTime() - Date.parse(s.assignment.assigned_at)
      if (age < 0 || age >= 31 * day || (kind === 'activated' && age >= day)) return
      this.events.track(s, kind, route, at)
    } catch {
      /* Optional telemetry cannot block product actions. */
    }
  }
}
