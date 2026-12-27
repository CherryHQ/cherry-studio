export interface Candidate {
  readonly ref: string
  readonly source: 'user' | 'user_work' | 'manual_schedule' | 'schedule' | 'scheduled_delivery'
  readonly readyAt: number
  readonly order: number
}

export interface WaitMs {
  readonly user_work: number
  readonly schedule: number
}

// Compare first-ready deadlines only while the inputs remain eligible.
export const COORDINATOR_WAIT_MS: WaitMs = { user_work: 5000, schedule: 30000 }

export function isScheduledCandidateSource(
  source: Candidate['source'] | undefined
): source is 'schedule' | 'manual_schedule' {
  return source === 'schedule' || source === 'manual_schedule'
}

/** Selects from one target's ready inputs that Pi has yet to accept. */
export function pickNext(eligible: readonly Candidate[], waitMs: WaitMs): Candidate | null {
  let nextUser: Candidate | null = null
  let nextBackground: Candidate | null = null
  let nextDeadline = Infinity

  for (const candidate of eligible) {
    if (candidate.source === 'user') {
      if (!nextUser || candidate.order < nextUser.order) {
        nextUser = candidate
      }
      continue
    }

    const allowance =
      candidate.source === 'user_work' || candidate.source === 'manual_schedule' ? waitMs.user_work : waitMs.schedule
    const deadline = candidate.readyAt + allowance
    if (
      !nextBackground ||
      deadline < nextDeadline ||
      (deadline === nextDeadline && candidate.order < nextBackground.order)
    ) {
      nextBackground = candidate
      nextDeadline = deadline
    }
  }

  return nextUser ?? nextBackground
}
