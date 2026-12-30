import { Emitter } from '@main/core/lifecycle'

export type CoordinatorEvent =
  | { kind: 'resumed' }
  | { kind: 'input' | 'receipt' | 'schedule'; sessionId: string; ref: string }
  | { kind: 'idle' | 'released'; sessionId: string }

const events = new Emitter<CoordinatorEvent>()
export const onCoordinatorEvent = events.event

const outputs = new Emitter<{ sessionId?: string }>()
export const onPaOutput = outputs.event

/** Observers only schedule a fresh read. Message content and authority stay with the owner. */
export function publishCoordinatorEvent(event: CoordinatorEvent) {
  events.fire(event)
}

/** Signal newly committed public PA output (answer, progress, notice, artifacts) for Main observers. */
export function publishPaOutput(sessionId?: string) {
  outputs.fire({ sessionId })
}

/** Signal only a committed delivery. Its message remains the source of the payload and permissions. */
export function publishCoordinatorDelivery(kind: 'input' | 'receipt', message: { sessionId: string; id: string }) {
  publishCoordinatorEvent({ kind, sessionId: message.sessionId, ref: message.id })
}
