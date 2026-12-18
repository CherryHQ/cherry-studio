export interface Candidate {
  readonly ref: string
  readonly source: 'user' | 'user_work' | 'schedule' | 'scheduled_delivery'
  readonly wake?: true
  readonly readyAt: number
  readonly order: number
}

export interface WaitMs {
  readonly user_work: number
  readonly schedule: number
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

    const deadline =
      candidate.readyAt + waitMs[candidate.source === 'scheduled_delivery' ? 'schedule' : candidate.source]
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
