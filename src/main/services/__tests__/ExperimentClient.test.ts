import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { it, vi, expect } from 'vitest'

import { ExperimentClient } from '../experiments/ExperimentClient'

vi.mock('electron', () => ({ app: { isPackaged: true } }))
it('uses the current serve value on replay and preserves the original event capability', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'study-'))
  try {
    const path = () => join(folder, 'state.json')
    const subject = crypto.randomUUID()
    const at = new Date().toISOString()
    const fetch = vi
      .fn<(url: string, options: RequestInit) => Promise<Response>>(async () => Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ experiment: 'notes.editor', state: 'running', revision: 1 }))
      .mockResolvedValueOnce(Response.json({ arm: 'B', serve: 'B', assigned_at: at }))
      .mockResolvedValueOnce(Response.json({ arm: 'B', serve: 'A', assigned_at: at }))
    vi.stubGlobal('fetch', fetch)
    const create = () => new ExperimentClient('notes.editor', path, () => true)
    expect((await create().enroll(subject, 'v1'))?.serve).toBe('B')
    const id = JSON.parse(String(fetch.mock.calls[1][1].body)).assignment_id
    const restored = create()
    expect(await restored.enroll(subject, 'v1')).toMatchObject({ arm: 'B', serve: 'A' })
    expect(JSON.parse(String(fetch.mock.calls[2][1].body))).toMatchObject({ assignment_id: id, recover_only: true })
    restored.track('recharged')
    expect(fetch).toHaveBeenCalledTimes(3)
    restored.track('exposure')
    expect(JSON.parse(String(fetch.mock.calls[3][1].body))).toMatchObject({
      assignment_id: id,
      events: [{ kind: 'exposure' }]
    })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4))
    restored.withdraw()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5))
  } finally {
    vi.unstubAllGlobals()
    rmSync(folder, { recursive: true, force: true })
  }
})
