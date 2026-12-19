// Catches a port that no adapter can implement through the public barrel: a member type the barrel does not export,
// or a signature no implementation can satisfy. Checked by the package typecheck.
import type { BoundPorts, HostPorts, BehaviorHandlers } from '../../src'

const unused = (): Promise<never> => Promise.reject(new Error('unused'))

export const harness: BoundPorts = {
  ledger: { read: unused, transact: unused, modelContext: unused },
  turns: { start: unused, retract: unused, stop: unused },
  helpers: { message: unused, awaitAnswer: unused, stop: unused },
  waits: { untilIdle: unused, untilDone: unused },
  memory: { remember: unused },
  clock: { now: () => 0 }
}
export const host: HostPorts = {
  forThread: () => ({
    approvals: { authorize: unused },
    questions: { ask: unused },
    models: { find: unused, current: unused },
    verifier: { verify: unused },
    observation: { emit: () => {} },
    permissionMode: () => 'default'
  }),
  outputStore: { save: unused },
  settings: {
    goalDefaults: { maxGoalRounds: 1, maxGoalRoundsCeiling: 1, blockedAfter: 1 },
    autonomy: 'auto',
    maxBackground: 0,
    offloadThreshold: 0
  }
}
// `after` gets the call's `nested` flag, as `before` does.
export const gate: BehaviorHandlers['gate'] = {
  before: unused,
  after: async (call, result) => (call.nested ? undefined : result)
}
