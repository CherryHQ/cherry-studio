import { Emitter } from '@main/core/lifecycle'

export type CoordinatorEvent =
  | { kind: 'resumed' }
  | { kind: 'input' | 'receipt' | 'schedule'; sessionId: string; ref: string }
  | { kind: 'idle' | 'released'; sessionId: string }

const events = new Emitter<CoordinatorEvent>()
export const onCoordinatorEvent = events.event

/** Observers only schedule a fresh read. Message content and authority stay with the owner. */
export function publishCoordinatorEvent(event: CoordinatorEvent) {
  events.fire(event)
}
