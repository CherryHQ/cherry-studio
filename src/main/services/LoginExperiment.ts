import { createHash, randomUUID } from 'node:crypto'

import { app } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import {
  experimentDayMs,
  ExperimentSession,
  type ExperimentTransport,
  type PendingExperiment
} from '@cherrystudio/analytics-client'
import { sessionFile } from '@cherrystudio/analytics-client/node'
import { isDataCollectionConsented } from '@main/utils/privacyConsent'
import { getClientId } from '@main/utils/systemInfo'
import type { LoginDecision as Decision } from '@shared/ipc/schemas/app'

import { getCommunityConfigs } from './communityConfig'
import { desktopRegionService } from './DesktopRegionService'
import { experimentOrigin } from './experimentApi'
import { sessionSchema } from './experiments/ExperimentStorage'
function loginBucket(id: string, domain: 'admission' | 'arm', client: string) {
  const digest = createHash('sha256').update([id, domain, client.toLowerCase()].join('\n')).digest()
  return Number((digest.readBigUInt64BE() * 10000n) >> 64n)
}

export { loginBucket }

const loginKey = 'cherrystudio.onboarding-login'
const phases = { calibration: 'login-aa-v1', treatment: 'login-ab-v1' } as const
const experiment = z.enum([phases.calibration, phases.treatment])
const config = z.object({
  experiment,
  revision: z.number().int().nonnegative(),
  state: z.enum(['running', 'paused', 'rollback']),
  enrollment_bps: z.number().int().min(0).max(10000)
})
const PREVIEW_WAIT_MS = 500
const PREFETCH_TTL_MS = 30_000
const loginShare = 5000
const loginHint = config.extend({
  variants: z.object({ A: z.literal(loginShare), B: z.literal(loginShare) })
})
const assignment = z.object({
  experiment,
  arm: z.enum(['A', 'B']),
  serve: z.enum(['A', 'B']),
  payload: z.object({ provider: z.enum(['cherryai', 'cherryin']) }),
  attribution: z.boolean().optional(),
  assigned_at: z.iso.datetime({ offset: true }),
  assignment_id: z.uuidv4()
})
type Action = 'prepare' | 'accept' | 'decline' | 'check'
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

const enabled = () => import.meta.env.CHERRY_ANALYTICS_LOGIN_EXPERIMENT === 'true'
const authorized = (client: string) => consented() && client === application.get('PreferenceService').get('app.user.id')

type Candidate = { config: z.infer<typeof config>; client: string }

type LoginHint = z.infer<typeof loginHint>

async function loadHint(): Promise<LoginHint> {
  const { experiments } = await getCommunityConfigs()
  return loginHint.parse(z.record(z.string(), z.unknown()).parse(experiments)[loginKey])
}

export class LoginExperiment extends ExperimentSession {
  private prefetched?: { expires: number; hint: Promise<LoginHint | undefined> }
  private candidate?: Candidate
  private pending?: Promise<Decision>
  constructor(transport?: () => ExperimentTransport | undefined) {
    super(
      loginKey,
      sessionFile(() => application.getPath('app.userdata', 'login-experiment-v1.json'), sessionSchema.parse),
      experimentOrigin,
      authorized,
      enabled,
      transport
    )
  }
  // Start only the anonymous read alongside window startup. Do not decide eligibility
  // or persist an attempt until the welcome page actually requests a preview.
  prefetch() {
    if (!enabled()) return
    try {
      if (
        !application.get('DbService').createdProfile ||
        application.get('PreferenceService').get('app.onboarding.provider_setup.status') !== 'pending' ||
        desktopRegionService.getEdition() !== 'cn' ||
        this.load() ||
        this.prefetched
      )
        return
      this.prefetched = { expires: Date.now() + PREFETCH_TTL_MS, hint: loadHint().catch(() => undefined) }
    } catch {
      // A startup optimization must never block launch.
    }
  }

  private async readHint() {
    const warm = this.prefetched
    this.prefetched = undefined
    const hint = warm && Date.now() < warm.expires ? warm.hint : loadHint()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        hint,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), PREVIEW_WAIT_MS)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  decide(action: Action): Promise<Decision> {
    if (!enabled()) return Promise.resolve('outside')
    return (this.pending ??= this.resolve(action)
      .catch(() => 'outside' as const)
      .finally(() => {
        this.pending = undefined
      }))
  }
  // A preview only chooses the button. No assignment ID or events exist until the user acts.
  private preview({ config, client }: Candidate): Decision {
    return config.experiment === phases.treatment && loginBucket(config.experiment, 'arm', client) >= loginShare
      ? 'preview_cherryai'
      : 'preview_cherryin'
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
        Date.now() - saved.started >= 31 * experimentDayMs
      ) {
        this.withdraw()
        return 'outside'
      }
      return this.join(saved, true)
    }
    if (prefs.get('app.onboarding.provider_setup.status') !== 'pending') return 'outside'
    if (saved?.status === 'assigned') {
      if (!consented() || saved.client !== prefs.get('app.user.id')) return 'outside'
      if (saved.assignment.experiment === phases.treatment && saved.assignment.arm === 'B') {
        try {
          const remote = config.parse(await this.request('decide', { check_only: true }))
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
      if (this.candidate) return this.preview(this.candidate)
      if (saved || !application.get('DbService').createdProfile) return 'outside'
      // Fail closed on disconnect, process death or a later ramp.
      this.storage.save({ status: 'outside' })
      const hint = await this.readHint()
      if (!hint || prefs.get('app.onboarding.provider_setup.status') !== 'pending') return 'outside'
      const remote = config.parse(hint)
      if (remote.state !== 'running' || !remote.enrollment_bps) return 'outside'
      const client = getClientId()
      if (loginBucket(remote.experiment, 'admission', client) >= remote.enrollment_bps) return 'outside'
      this.candidate = { config: remote, client }
      return this.preview(this.candidate)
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
  private async join(p: PendingExperiment, restart: boolean): Promise<Decision> {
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
    if (result.value.experiment !== phases.treatment || arm !== 'B') return 'cherryin'
    if (result.value.serve === 'B') return result.value.payload.provider
    this.track('fallback', 'rollback')
    return 'cherryin'
  }
  override track(kind: EventKind, route = '') {
    if (['exposure', 'click', 'authorized', 'ready'].includes(kind) && route !== 'cherryai' && route !== 'cherryin')
      return
    if (['skip', 'foreground', 'other_provider', 'activated'].includes(kind) && route) return
    super.track(kind, route)
  }
  offerAttribution(source: 'cherryai' | 'cherryin', send: (ticket: string, signal: AbortSignal) => Promise<Response>) {
    return this.bindProvider('login-attribution-v1', 30, source, send)
  }
}
