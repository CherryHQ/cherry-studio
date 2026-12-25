import { AsyncLocalStorage } from 'node:async_hooks'

type CoordinatorToolScope = {
  sessionId: string
  isCurrent(): boolean
} & ({ deliveryId: string; inputRefs?: never } | { inputRefs: readonly string[]; deliveryId?: never })

const currentTool = new AsyncLocalStorage<CoordinatorToolScope>()

export function getLiveCoordinatorToolScope(sessionId: string): CoordinatorToolScope | undefined {
  const scope = currentTool.getStore()
  return scope?.sessionId === sessionId && scope.isCurrent() ? scope : undefined
}

/** The in-process MCP call may await work, but inherited callbacks cannot keep its grant after it settles. */
export async function runWithCoordinatorToolScope<T>(scope: CoordinatorToolScope, run: () => Promise<T>): Promise<T> {
  let active = true
  try {
    return await currentTool.run({ ...scope, isCurrent: () => active && scope.isCurrent() }, run)
  } finally {
    active = false
  }
}
