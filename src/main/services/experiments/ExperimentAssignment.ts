import { createHash } from 'node:crypto'

import { ExperimentHTTPError } from '../experimentApi'
import type { Pending } from './ExperimentStorage'

export function bucket(id: string, domain: 'admission' | 'arm', client: string) {
  const digest = createHash('sha256').update([id, domain, client.toLowerCase()].join('\n')).digest()
  return Number((digest.readBigUInt64BE() * 10000n) >> 64n)
}

// Only a definite rejection of the FIRST write rules out an earlier commit.
// A recovery conflict can race a late commit and still needs cancellation.
export async function recoverAssignment<T>(
  pending: Pending,
  restart: boolean,
  request: (body: object) => Promise<unknown>,
  parse: (value: unknown) => T,
  current: () => boolean
) {
  if (!restart) {
    try {
      return { value: parse(await request(pending.body)), recovered: false }
    } catch (error) {
      if (error instanceof ExperimentHTTPError && [400, 409].includes(error.status)) return null
    }
  }
  if (!current()) return null
  return { value: parse(await request({ ...pending.body, recover_only: true })), recovered: true }
}
