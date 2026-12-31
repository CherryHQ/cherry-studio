import { afterEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { createHostPluginApi } from '@renderer/services/plugins/rendererPluginApi'

afterEach(() => vi.restoreAllMocks())

it('submits one snapshot as user content and does not carry it to the next turn', async () => {
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ ok: true, data: false })
  const agentTurns = createHostPluginApi(new AbortController().signal).agent.turns
  const page = [{ id: 'note-1', content: 'selected text' }]
  expect(await agentTurns.submit('a', 'Explain', page)).toBe(false)
  page[0].content = 'updated'
  await agentTurns.submit('a', 'Next')
  expect(request).toHaveBeenNthCalledWith(
    1,
    'plugin.host.call',
    expect.objectContaining({
      path: ['agent', 'turns', 'submit'],
      input: {
        sessionId: 'a',
        text: 'Explain',
        context: [{ id: 'note-1', content: 'selected text' }]
      },
      callId: expect.any(String)
    })
  )
  expect(request.mock.calls[0][1]).toHaveProperty('caller', { kind: 'host' })
  expect(request).toHaveBeenNthCalledWith(
    2,
    'plugin.host.call',
    expect.objectContaining({
      path: ['agent', 'turns', 'submit'],
      input: { sessionId: 'a', text: 'Next' },
      callId: expect.any(String)
    })
  )
})
