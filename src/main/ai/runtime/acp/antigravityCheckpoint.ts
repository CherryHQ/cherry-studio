import Database from 'better-sqlite3'

function bytesField(blob: Buffer | undefined, field: number): Buffer | undefined {
  if (!blob) return undefined
  let offset = 0
  function readSize(data: Buffer): number {
    let value = 0
    for (let multiplier = 1; multiplier <= 2 ** 28; multiplier *= 128) {
      const byte = data.readUInt8(offset++)
      value += (byte & 127) * multiplier
      if (byte < 128) return value
    }
    throw new Error('Invalid Antigravity protobuf field')
  }
  while (offset < blob.length) {
    const tag = readSize(blob)
    switch (tag % 8) {
      case 0:
        while (blob.readUInt8(offset++) >= 128) {
          // The high bit indicates that the varint continues.
        }
        break
      case 1:
        offset += 8
        break
      case 2: {
        const size = readSize(blob)
        const end = offset + size
        if (end > blob.length) throw new Error('Truncated Antigravity protobuf field')
        if (Math.floor(tag / 8) === field) return blob.subarray(offset, end)
        offset = end
        break
      }
      case 5:
        offset += 4
        break
      default:
        throw new Error('Unsupported Antigravity protobuf wire type')
    }
  }
  return undefined
}

type Step = { idx: number; step_type: number; status: number; step_payload: Buffer }

export function readAntigravityCheckpoint(
  filename: string,
  sessionId: string,
  after?: number
): { index: number; summary?: string } | undefined {
  let db: Database.Database | undefined
  try {
    const connection = (db = new Database(filename, { readonly: true, fileMustExist: true, timeout: 100 }))
    return connection.transaction(() => {
      const owner = connection.prepare(
        'SELECT 1 FROM trajectory_meta WHERE cascade_id = ? OR trajectory_id = ? LIMIT 1'
      )
      if (!owner.get(sessionId, sessionId)) return
      if (after === undefined) {
        const latest = connection.prepare<[], { idx: number }>('SELECT coalesce(max(idx), -1) AS idx FROM steps').get()
        return latest && { index: latest.idx }
      }
      const [input, checkpoint] = connection
        .prepare<[number], Step>(
          `SELECT idx, step_type, status, step_payload FROM (
          SELECT idx, step_type, status, step_format, step_payload FROM steps WHERE idx > ? ORDER BY idx LIMIT 2
        ) WHERE step_format = 0 AND length(step_payload) <= 16777216 ORDER BY idx`
        )
        .all(after)
      // Antigravity 1.5 writes a user input (14) and a completed summary step (23).
      if (input?.step_type !== 14 || checkpoint?.step_type !== 23 || checkpoint.status !== 3) return
      if (
        checkpoint.idx !== input.idx + 1 ||
        bytesField(bytesField(input.step_payload, 19), 2)?.toString() !== '/compact'
      )
        return
      const payload = bytesField(bytesField(checkpoint.step_payload, 30), 5)
      if (!payload?.length) return
      const summary = payload
        .toString('utf8')
        .trim()
        .replace(/^<summary>\s*|\s*<\/summary>$/g, '')
      return { index: checkpoint.idx, ...(summary && { summary }) }
    })()
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}
