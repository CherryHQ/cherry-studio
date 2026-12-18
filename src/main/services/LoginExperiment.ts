import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

import { app, dialog } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { t } from '@main/i18n'
import { isDataCollectionConsented } from '@main/utils/privacyConsent'
import { getClientId } from '@main/utils/systemInfo'

const experiment = z.enum(['login-aa-v1', 'login-ab-v1'])
const config = z.object({
  experiment,
  revision: z.number().int().nonnegative(),
  state: z.enum(['running', 'paused', 'rollback']),
  enrollment_bps: z.number().int().min(0).max(10000)
})
const assignment = z.object({
  experiment,
  arm: z.enum(['A', 'B']),
  attribution: z.boolean().optional(),
  assigned_at: z.iso.datetime({ offset: true }),
  assignment_id: z.uuidv4()
})
const stateSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('outside') }),
  z.object({ status: z.literal('withdraw'), id: z.uuidv4() }),
  z.object({
    status: z.literal('assigned'),
    client: z.uuid(),
    assignment,
    offset: z.number(),
    seen: z.array(z.string()),
    events: z.array(z.object({ kind: z.string(), route: z.string(), at: z.iso.datetime() }))
  })
])
type State = z.infer<typeof stateSchema>
type Action = 'prepare' | 'accept' | 'decline' | 'check'
type Decision = 'consent' | 'outside' | 'cherryin' | 'cherryai'
type EventKind =
  | 'exposure'
  | 'click'
  | 'authorized'
  | 'ready'
  | 'skip'
  | 'other_provider'
  | 'foreground'
  | 'activated'
  | 'fallback'
const day = 86400000

export function loginBucket(id: string, domain: 'admission' | 'arm', client: string) {
  const digest = createHash('sha256').update([id, domain, client.toLowerCase()].join('\n')).digest()
  return Number((digest.readBigUInt64BE() * 10000n) >> 64n)
}

function consented() {
  const prefs = application.get('PreferenceService')
  return isDataCollectionConsented(
    prefs.get('app.privacy.data_collection.enabled'),
    prefs.get('app.privacy.policy_version')
  )
}

// Stored outside SQLite so restoring an existing database does not enroll it on another device.
export class LoginExperiment {
  private state?: State
  private candidate?: { config: z.infer<typeof config>; client: string }
  private pending?: Promise<Decision>
  private sending = false
  private controller = new AbortController()
  private get file() {
    return application.getPath('app.userdata', 'login-experiment-v1.json')
  }
  private get base() {
    return import.meta.env.MAIN_VITE_LOGIN_EXPERIMENT === 'true' ? this.endpoint : null
  }
  private get endpoint() {
    return app.isPackaged
      ? 'https://analytics.cherry-ai.com/api/experiments/login'
      : 'http://127.0.0.1:39843/api/experiments/login'
  }
  private load() {
    if (!this.state && existsSync(this.file))
      this.state = stateSchema.parse(JSON.parse(readFileSync(this.file, 'utf8')))
    return this.state
  }
  private save(state: State) {
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    renameSync(tmp, this.file)
    this.state = state
  }
  private async request(path: string, body?: unknown) {
    const response = await fetch(this.endpoint + '/' + path, {
      method: body ? 'POST' : 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(1800)]),
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    })
    if (!response.ok) throw new Error('Experiment unavailable')
    return response.json()
  }
  decide(action: Action): Promise<Decision> {
    if (!this.base) return Promise.resolve('outside')
    return (this.pending ??= this.resolve(action)
      .catch(() => 'outside' as const)
      .finally(() => {
        this.pending = undefined
      }))
  }
  private async resolve(action: Action): Promise<Decision> {
    const saved = this.load()
    const prefs = application.get('PreferenceService')
    if (prefs.get('app.onboarding.provider_setup.status') !== 'pending') return 'outside'
    if (saved?.status === 'assigned') {
      if (!consented() || saved.client !== prefs.get('app.user.id')) return 'outside'
      if (saved.assignment.experiment === 'login-ab-v1' && saved.assignment.arm === 'B') {
        try {
          const remote = config.parse(await this.request('config'))
          if (remote.experiment === saved.assignment.experiment && remote.state !== 'rollback' && consented())
            return 'cherryai'
          this.track('fallback', 'rollback')
        } catch {
          this.track('fallback', 'offline')
        }
      }
      return 'cherryin'
    }
    if (action === 'decline') {
      this.candidate = undefined
      return 'outside'
    }
    if (action === 'prepare') {
      if (this.candidate) return 'consent'
      if (saved || !application.get('DbService').createdProfile) return 'outside'
      // Fail closed on disconnect, process death or a later ramp.
      this.save({ status: 'outside' })
      const remote = config.parse(await this.request('config'))
      if (remote.state !== 'running' || !remote.enrollment_bps) return 'outside'
      const client = getClientId()
      if (loginBucket(remote.experiment, 'admission', client) >= remote.enrollment_bps) return 'outside'
      this.candidate = { config: remote, client }
      return 'consent'
    }
    const candidate = this.candidate
    this.candidate = undefined
    if (action !== 'accept' || !candidate || !consented() || candidate.client !== prefs.get('app.user.id'))
      return 'outside'
    const { client, config: remote } = candidate
    const id = randomUUID()
    const body = {
      assignment_id: id,
      client_id: client,
      version: app.getVersion(),
      platform: process.platform,
      revision: remote.revision,
      usage_notice: 'login-usage-20261218',
      consented: true
    }
    let result: z.infer<typeof assignment>
    try {
      result = assignment.parse(await this.request('enroll', body))
    } catch {
      // A response may be lost after commit. Recover only existing assignments, never re-enroll.
      if (!consented()) {
        this.save({ status: 'withdraw', id })
        void this.flush()
        return 'outside'
      }
      try {
        result = assignment.parse(await this.request('enroll', { ...body, recover_only: true }))
      } catch {
        // Neither response arrived. Keep only the cancellation until the server acknowledges it.
        this.save({ status: 'withdraw', id })
        void this.flush()
        return 'outside'
      }
      if (result.assignment_id !== id) return 'outside'
      this.save({ status: 'assigned', client, assignment: result, offset: 0, seen: [], events: [] })
      if (!consented()) {
        this.syncConsent(false)
        return 'outside'
      }
      this.track('fallback', 'timeout')
      return 'cherryin'
    }
    const arm = loginBucket(remote.experiment, 'arm', client) < 5000 ? 'A' : 'B'
    if (result.assignment_id !== id || result.experiment !== remote.experiment || result.arm !== arm) return 'outside'
    if (!consented()) {
      this.save({ status: 'withdraw', id })
      void this.flush()
      return 'outside'
    }
    this.save({
      status: 'assigned',
      client,
      assignment: result,
      offset: Math.ceil(Date.parse(result.assigned_at)) + 1 - Date.now(),
      seen: [],
      events: []
    })
    return result.experiment === 'login-ab-v1' && arm === 'B' ? 'cherryai' : 'cherryin'
  }
  syncConsent(enabled: boolean) {
    try {
      const state = this.load()
      if (
        state?.status === 'assigned' &&
        (!enabled || state.client !== application.get('PreferenceService').get('app.user.id'))
      ) {
        this.controller.abort()
        this.controller = new AbortController()
        this.save({ status: 'withdraw', id: state.assignment.assignment_id })
      }
      // Upgrades that turn off recruitment must still honor existing withdrawals.
      if (this.base || this.hasWithdrawal()) void this.flush()
    } catch {
      /* Corrupt local state cannot enable an experiment. */
    }
  }
  track(kind: EventKind, route = '') {
    if (['exposure', 'click', 'authorized', 'ready'].includes(kind) && route !== 'cherryai' && route !== 'cherryin')
      return
    if (['skip', 'foreground', 'other_provider', 'activated'].includes(kind) && route) return
    if (!this.base) return
    try {
      const s = this.load()
      if (
        s?.status !== 'assigned' ||
        !consented() ||
        s.client !== application.get('PreferenceService').get('app.user.id')
      )
        return
      const at = new Date(Date.now() + s.offset)
      const age = at.getTime() - Date.parse(s.assignment.assigned_at)
      if (age < 0 || age >= 31 * day || (kind === 'activated' && age >= day)) return
      const key = kind === 'foreground' ? at.toISOString().slice(0, 10) : kind + '/' + route
      if (!s.seen.includes(key) && s.events.length < 64) {
        this.save({ ...s, seen: [...s.seen, key], events: [...s.events, { kind, route, at: at.toISOString() }] })
      }
      void this.flush()
    } catch {
      /* Telemetry must never interrupt login or message delivery. */
    }
  }
  // Ask independently after either provider login, including a later login on the other route.
  async offerAttribution(
    source: 'cherryai' | 'cherryin',
    send: (ticket: string, signal: AbortSignal) => Promise<Response>
  ) {
    try {
      if (!this.base) return
      const s = this.load()
      if (s?.status !== 'assigned' || !s.assignment.attribution) return
      const current = () => {
        const state = this.state
        return (
          state?.status === 'assigned' &&
          state.assignment.assignment_id === s.assignment.assignment_id &&
          state.client === application.get('PreferenceService').get('app.user.id') &&
          consented() &&
          Date.now() + state.offset < Date.parse(state.assignment.assigned_at) + 30 * day
        )
      }
      const marker = 'attribution/' + source
      if (!current() || s.seen.includes(marker)) return
      this.save({ ...s, seen: [...s.seen, marker] })
      const provider = source === 'cherryai' ? 'CherryAI' : 'CherryIN'
      const { response } = await dialog.showMessageBox({
        type: 'question',
        buttons: [t('remote.interaction.decline'), t('remote.interaction.allow')],
        defaultId: 0,
        cancelId: 0,
        message: t('dialog.login_attribution.message', { provider }),
        detail: t('dialog.login_attribution.detail', { provider })
      })
      if (response !== 1 || !current()) return
      // Keep retries inside this login callback. Its provider verifies the original session.
      const signal = this.controller.signal
      let ticket: string | undefined
      for (const wait of [0, 300, 1200]) {
        if (wait) await delay(wait, undefined, { signal })
        if (!current() || signal.aborted) return
        try {
          ticket ??= z.object({ ticket: z.string().min(1).max(512) }).parse(
            await this.request('ticket', {
              assignment_id: s.assignment.assignment_id,
              source,
              consent_version: 'login-attribution-v1'
            })
          ).ticket
          if (!current() || signal.aborted) return
          const result = await send(ticket, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
          if (result.ok || (result.status < 500 && result.status !== 429 && result.status !== 408)) return
        } catch {
          if (!current() || signal.aborted) return
        }
      }
    } catch {
      // Optional measurement must never interrupt sign-in or expose credentials in logs.
    }
  }

  private hasWithdrawal() {
    return this.state?.status === 'withdraw'
  }
  private async flush() {
    if (this.sending) return
    const initial = this.state?.status
    this.sending = true
    try {
      while (this.state) {
        const s: State = this.state
        if (s.status === 'withdraw') {
          await this.request('events', { assignment_id: s.id, withdraw: true })
          this.save({ status: 'outside' })
          return
        }
        if (s.status !== 'assigned' || !s.events.length || !consented()) return
        const events = s.events.slice(0, 32)
        await this.request('events', { assignment_id: s.assignment.assignment_id, events })
        const latest = this.load()
        if (latest?.status === 'assigned') this.save({ ...latest, events: latest.events.slice(events.length) })
      }
    } catch {
      /* Bounded durable queue retries on next foreground or startup. */
    } finally {
      this.sending = false
      if (initial !== 'withdraw' && this.hasWithdrawal()) void this.flush()
    }
  }
}
