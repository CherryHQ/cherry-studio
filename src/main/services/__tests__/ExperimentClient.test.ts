import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { it, vi, expect } from 'vitest'

import { ExperimentFiles } from '../experiments/ExperimentFiles'

vi.mock('electron', () => ({ app: { isPackaged: false } }))
it('retries only revoked assignments after restart without resending installation IDs', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'study-'))
  try {
    const path = () => join(folder, 'state.json')
    const client = crypto.randomUUID()
    const key = 'experiments.v1/' + client + '/cherrystudio.layout'
    const id = crypto.randomUUID()
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ success: true }))
    vi.stubGlobal('fetch', fetch)
    const storage = new ExperimentFiles(path)
    storage.setItem(
      key,
      JSON.stringify({ id, revision: 2, subscriptions: { foreground: '2027-01-01' }, queued: [{ kind: 'foreground' }] })
    )
    await storage.sync(client)
    expect(fetch).not.toHaveBeenCalled()
    await storage.sync(null)
    const restored = new ExperimentFiles(path)
    expect(JSON.parse(restored.getItem(key) ?? 'null')).toEqual({ id, revision: 2, withdrawing: true })
    await restored.sync(client)
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe('http://127.0.0.1:39843/api/events?experiment_id=cherrystudio.layout')
      expect(JSON.parse(String(init?.body))).toEqual({ assignment_id: id, withdraw: true })
    }
    expect(new ExperimentFiles(path).getItem(key)).toBeNull()
  } finally {
    vi.unstubAllGlobals()
    rmSync(folder, { recursive: true, force: true })
  }
})

it('withdraws valid assignments even when a different local record is damaged', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'study-'))
  try {
    const storage = new ExperimentFiles(() => join(folder, 'state.json'))
    const prefix = 'experiments.v1/' + crypto.randomUUID() + '/cherrystudio.'
    const id = crypto.randomUUID()
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ success: true }))
    vi.stubGlobal('fetch', fetch)
    writeFileSync(
      join(folder, 'state.json'),
      JSON.stringify({
        [prefix + 'broken']: '{',
        [prefix + 'invalid']: null,
        [prefix + 'layout']: JSON.stringify({
          id,
          revision: 2,
          subscriptions: { foreground: '2027-01-01' },
          queued: [{ kind: 'foreground' }]
        })
      })
    )
    await expect(storage.sync(null)).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ assignment_id: id, withdraw: true })
    expect(storage.getItem(prefix + 'layout')).toBeNull()
  } finally {
    vi.unstubAllGlobals()
    rmSync(folder, { recursive: true, force: true })
  }
})
