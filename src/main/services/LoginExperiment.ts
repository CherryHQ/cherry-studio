import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { app, dialog } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { t } from '@main/i18n'
import { isDataCollectionConsented } from '@main/utils/privacyConsent'
import { getClientId } from '@main/utils/systemInfo'

import { getCommunityConfigs } from './communityConfig'
import { bucket as loginBucket } from './experiments/ExperimentAssignment'
import { day, ExperimentSession } from './experiments/ExperimentClient'
import type { Pending } from './experiments/ExperimentStorage'

export { loginBucket }

const experiment = z.enum(['login-aa-v1', 'login-ab-v1'])
const config = z.object({
  experiment,
  revision: z.number().int().nonnegative(),
  state: z.enum(['running', 'paused', 'rollback']),
  enrollment_bps: z.number().int().min(0).max(10000)
})
const loginShare = 5000
const publicExperiments = z.object({
  onboarding_login: config.omit({ experiment: true }).extend({
    id: experiment,
    variants: z.object({ A: z.literal(loginShare), B: z.literal(loginShare) })
  })
})
const assignment = z.object({
  experiment,
  arm: z.enum(['A', 'B']),
  attribution: z.boolean().optional(),
  assigned_at: z.iso.datetime({ offset: true }),
  assignment_id: z.uuidv4()
})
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
function consented() {
  const prefs = application.get('PreferenceService')
  return isDataCollectionConsented(
    prefs.get('app.privacy.data_collection.enabled'),
    prefs.get('app.privacy.policy_version')
  )
}

const enabled = () => import.meta.env.MAIN_VITE_LOGIN_EXPERIMENT === 'true'
const authorized = (client: string) => consented() && client === application.get('PreferenceService').get('app.user.id')

export class LoginExperiment extends ExperimentSession {
  private candidate?: { config: z.infer<typeof config>; client: string }
  private pending?: Promise<Decision>
  constructor() {
    super(
      'cherrystudio.onboarding-login',
      () => application.getPath('app.userdata', 'login-experiment-v1.json'),
      authorized,
      enabled
    )
  }
  decide(action: Action): Promise<Decision> {
    if (!enabled()) return Promise.resolve('outside')
    return (this.pending ??= this.resolve(action)
      .catch(() => 'outside' as const)
      .finally(() => {
        this.pending = undefined
      }))
  }
  private async resolve(action: Action): Promise<Decision> {
    const saved = this.load()
    const prefs = application.get('PreferenceService')
    if (action === 'decline') {
      this.candidate = undefined
      if (saved?.status === 'pending' || saved?.status === 'assigned') this.withdraw()
      return 'outside'
    }
    if (saved?.status === 'pending') {
      if (
        !authorized(saved.body.client_id) ||
        prefs.get('app.onboarding.provider_setup.status') !== 'pending' ||
        Date.now() - saved.started >= 31 * day
      ) {
        this.withdraw()
        return 'outside'
      }
      return this.join(saved, true)
    }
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
    if (action === 'prepare') {
      if (this.candidate) return 'consent'
      if (saved || !application.get('DbService').createdProfile) return 'outside'
      // Fail closed on disconnect, process death or a later ramp.
      this.storage.save({ status: 'outside' })
      const { experiments } = await getCommunityConfigs()
      const { id, revision, state, enrollment_bps } = publicExperiments.parse(experiments).onboarding_login
      const remote = { experiment: id, revision, state, enrollment_bps }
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

    return this.join(
      { status: 'pending', started: Date.now(), body: { ...body, consented: true }, experiment: remote.experiment },
      false
    )
  }
  private async join(p: Pending, restart: boolean): Promise<Decision> {
    const arm = loginBucket(p.experiment, 'arm', p.body.client_id) < loginShare ? 'A' : 'B'
    const result = await this.assign(p, restart, (raw) => {
      const a = assignment.parse(raw)
      if (a.arm !== arm) throw new Error('Assignment mismatch')
      return a
    })
    if (!result) return 'outside'
    if (result.recovered) {
      this.track('fallback', 'timeout')
      return 'cherryin'
    }
    return result.value.experiment === 'login-ab-v1' && arm === 'B' ? 'cherryai' : 'cherryin'
  }
  override track(kind: EventKind, route = '') {
    if (['exposure', 'click', 'authorized', 'ready'].includes(kind) && route !== 'cherryai' && route !== 'cherryin')
      return
    if (['skip', 'foreground', 'other_provider', 'activated'].includes(kind) && route) return
    super.track(kind, route)
  }
  // Ask independently after either provider login, including a later login on the other route.
  async offerAttribution(
    source: 'cherryai' | 'cherryin',
    send: (ticket: string, signal: AbortSignal) => Promise<Response>
  ) {
    try {
      if (!enabled()) return
      const s = this.load()
      if (s?.status !== 'assigned' || !s.assignment.attribution) return
      const current = () => {
        const state = this.load()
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
      this.storage.save({ ...s, seen: [...s.seen, marker] })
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
}
