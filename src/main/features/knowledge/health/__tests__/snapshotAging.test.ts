import { describe, expect, it } from 'vitest'

import { serializeOkfFrontmatter } from '../../pipeline/sources/okfFrontmatter'
import { readSnapshotTimestamp } from '../snapshotAging'

describe('readSnapshotTimestamp', () => {
  it('parses the timestamp written by the snapshot serializer', () => {
    const file =
      serializeOkfFrontmatter({
        type: 'URL',
        title: 'T',
        resource: 'https://x',
        timestamp: '2026-01-01T00:00:00.000Z'
      }) + 'body\n'
    expect(readSnapshotTimestamp(file)).toBe('2026-01-01T00:00:00.000Z')
  })

  it('returns undefined for text without a leading block or without a timestamp key', () => {
    expect(readSnapshotTimestamp('# no frontmatter')).toBeUndefined()
    expect(readSnapshotTimestamp('---\ntype: "URL"\n---\nbody')).toBeUndefined()
  })

  it('is not fooled by a later duplicate key outside the block', () => {
    const file = serializeOkfFrontmatter({ type: 'URL', timestamp: '2026-02-02T00:00:00.000Z' }) + 'timestamp: "9999"\n'
    expect(readSnapshotTimestamp(file)).toBe('2026-02-02T00:00:00.000Z')
  })

  it('rejects a non-ISO value instead of trusting it', () => {
    const file = '---\ntype: "URL"\ntimestamp: "yesterday"\n---\nbody\n'
    expect(readSnapshotTimestamp(file)).toBeUndefined()
  })
})
