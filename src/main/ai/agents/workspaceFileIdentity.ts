import type { BigIntStats } from 'node:fs'

/** Compare an entry across asynchronous operations, including recreation at the same path. */
export function workspaceFileIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}
