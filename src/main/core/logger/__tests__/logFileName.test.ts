import { describe, expect, it } from 'vitest'

import { compareLogFileNames, type LogFileName, parseLogFileName } from '../logFileName'

describe('parseLogFileName', () => {
  it('reads the family, day and shard of current and legacy shard names', () => {
    expect(parseLogFileName('app.2026-12-05.log')).toEqual({
      family: 'app',
      date: '2026-12-05',
      generation: 0,
      shard: 0
    })
    expect(parseLogFileName('app-error.2026-12-05.12.log')).toEqual({
      family: 'app-error',
      date: '2026-12-05',
      generation: 1,
      shard: 12
    })
    expect(parseLogFileName('app.2026-12-05.log.3')).toEqual({
      family: 'app',
      date: '2026-12-05',
      generation: 0,
      shard: 3
    })
  })

  it('rejects files the rotating transports do not write', () => {
    for (const name of ['activity.2026-12-05.log', 'app.2026-12-05.log.gz', 'app.log', 'app.2026-12-05.1.log.2']) {
      expect(parseLogFileName(name)).toBeUndefined()
    }
  })
})

describe('compareLogFileNames', () => {
  it('orders by day, then legacy shards before current ones, then numerically', () => {
    const names = [
      'app.2026-12-05.10.log',
      'app.2026-12-05.log.10',
      'app.2026-12-04.2.log',
      'app.2026-12-05.2.log',
      'app.2026-12-05.log',
      'app.2026-12-05.log.2'
    ]
    const sorted = names
      .map((name) => [name, parseLogFileName(name) as LogFileName] as const)
      .sort(([, a], [, b]) => compareLogFileNames(a, b))
      .map(([name]) => name)

    expect(sorted).toEqual([
      'app.2026-12-04.2.log',
      'app.2026-12-05.log',
      'app.2026-12-05.log.2',
      'app.2026-12-05.log.10',
      'app.2026-12-05.2.log',
      'app.2026-12-05.10.log'
    ])
  })
})
