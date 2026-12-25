import { readFileSync } from 'node:fs'

import { check, type Value } from 'tla'

const read = (extension: string) =>
  readFileSync(new URL(`../fixtures/approval/Approval.${extension}`, import.meta.url), 'utf8')

function pair(value: Value) {
  if (typeof value !== 'object' || value.kind !== 'Function' || value.range.length !== 2)
    throw new Error('INCOMPLETE expected two calls in Approval')
  return value.range.join(',')
}

// Use the model's actual transitions. Runtime observations must never add edges.
async function explore() {
  const initial = new Map<string, bigint>()
  const edges = new Map<bigint, Map<string, bigint>>()
  const phases = new Map<bigint, string>()
  const result = await check({
    source: read('tla'),
    config: read('cfg'),
    stateGraph: {
      addInitialState(state) {
        initial.set(pair(state.getRecord().automatic), state.fingerprint)
      },
      addStep(from, to, action) {
        if (!action) throw new Error('INCOMPLETE unlabelled transition')
        let next = edges.get(from.fingerprint)
        if (!next) {
          next = new Map()
          edges.set(from.fingerprint, next)
          phases.set(from.fingerprint, pair(from.getRecord().phase))
        }
        next.set(action.signature, to.fingerprint)
      }
    }
  })
  if (result.status !== 'success' || result.queuedStates || initial.size !== 4 || edges.size !== result.distinctStates)
    throw new Error(`INCOMPLETE Approval graph: ${result.status}, ${edges.size}/${result.distinctStates} states`)
  return { initial, edges, phases }
}

let graph: ReturnType<typeof explore> | undefined

// Slot 1 represents the original binding. Slot 2 can be a concurrent call or a substituted target.
export async function checkApprovalTrace(
  steps: string[],
  end: 'sent' | 'dead' | 'sent,sent' | 'sent,dead',
  automatic = false
) {
  const { initial, edges, phases } = await (graph ??= explore())
  const start = initial.get(`${automatic},false`)
  if (start === undefined || !steps.length) throw new Error('INCOMPLETE missing approval trace')
  let state: bigint = start
  for (const [index, step] of steps.entries()) {
    const next: bigint | undefined = edges.get(state)?.get(step)
    if (next === undefined) throw new Error(`FAIL ${phases.get(state)} at ${steps.slice(0, index + 1).join(' → ')}`)
    state = next
  }
  const actual = phases.get(state)
  if (actual !== (end.includes(',') ? end : end + ',new'))
    throw new Error(`INCOMPLETE expected ${end}, saw ${actual} after ${steps.join(' → ')}`)
}
