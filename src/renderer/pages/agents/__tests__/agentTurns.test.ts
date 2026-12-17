import { afterEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { pluginApiService } from '@renderer/services/plugins/PluginApiService'

afterEach(() => vi.restoreAllMocks())

it('submits one snapshot as user content and does not carry it to the next turn', async () => {
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ mode: 'blocked' })
  const agentTurns = pluginApiService.host().agent.turns
  const page = [{ id: 'note-1', content: 'selected text' }]
  expect(await agentTurns.submit('a', 'Explain', page)).toBe(false)
  page[0].content = 'updated'
  await agentTurns.submit('a', 'Next')
  expect(request).toHaveBeenNthCalledWith(1, 'ai.stream.open', {
    trigger: 'submit-message',
    topicId: 'agent-session:a',
    userMessageParts: [
      { type: 'text', text: 'Explain' },
      { type: 'text', text: expect.stringContaining('selected text') }
    ]
  })
  expect(request).toHaveBeenNthCalledWith(
    2,
    'ai.stream.open',
    expect.objectContaining({ userMessageParts: [{ type: 'text', text: 'Next' }] })
  )
})
