export const workerProtocol = 1
export const workerProtocolV2 = 2
export const maxWorkerViews = 8
export const workerViewIdPattern = /^[a-zA-Z][\w-]{0,95}$/

// Protocol order is part of the capability digest in signed catalogs.
export const workerSlots = Object.freeze(['summary', 'header'] as const)
export type WorkerSlot = (typeof workerSlots)[number]

export function mapWorkerSlots<T>(value: (slot: WorkerSlot) => T) {
  return Object.fromEntries(workerSlots.map((slot) => [slot, value(slot)])) as Record<WorkerSlot, T>
}
