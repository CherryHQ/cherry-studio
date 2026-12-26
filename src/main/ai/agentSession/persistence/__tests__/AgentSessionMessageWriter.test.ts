import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type * as ToolMediaStore from '@main/ai/contextBuild/toolMediaStore'
import { LocalInvariantError } from '@main/utils/LocalInvariantError'
import { MessagePartBody } from '@main/utils/MessagePartBody'
import type { CherryMessagePart } from '@shared/data/types/message'

const mediaMocks = vi.hoisted(() => ({
  externalizePersisted: vi.fn().mockResolvedValue(true)
}))

vi.mock('@main/ai/contextBuild/toolMediaStore', async (importOriginal) => {
  const actual = await importOriginal<typeof ToolMediaStore>()
  return {
    ...actual,
    externalizePersistedAgentSessionToolMedia: mediaMocks.externalizePersisted
  }
})

const writer = await import('../AgentSessionMessageWriter')

type SaveMessageParams = Parameters<typeof agentSessionMessageService.saveMessage>[0]

function inlineToolPart(): CherryMessagePart {
  return {
    type: 'dynamic-tool',
    toolName: 'read',
    toolCallId: 'call-1',
    state: 'output-available',
    input: {},
    output: { content: [{ type: 'image', mimeType: 'image/png', data: 'AQID' }] }
  }
}

function messageParams(parts: CherryMessagePart[]): SaveMessageParams {
  return {
    sessionId: 'session-1',
    partBody: MessagePartBody.fromFreshParts(parts),
    message: { role: 'assistant', status: 'success', data: {} }
  }
}

describe('AgentSessionMessageWriter', () => {
  afterEach(() => vi.restoreAllMocks())

  it('schedules externalization after a synchronous save without changing the return value', () => {
    const saved = { id: 'message-1' } as never
    const save = vi.spyOn(agentSessionMessageService, 'saveMessage').mockReturnValue(saved)
    mediaMocks.externalizePersisted.mockClear()

    expect(writer.saveMessageWithDeferredToolMedia(messageParams([inlineToolPart()]))).toBe(saved)
    expect(save).toHaveBeenCalledTimes(1)
    expect(mediaMocks.externalizePersisted).toHaveBeenCalledWith('session-1', 'message-1')
  })

  it('does not schedule externalization for messages without inline tool media', () => {
    const saved = { id: 'message-2' } as never
    vi.spyOn(agentSessionMessageService, 'saveMessage').mockReturnValue(saved)
    mediaMocks.externalizePersisted.mockClear()

    expect(writer.saveMessageWithDeferredToolMedia(messageParams([{ type: 'text', text: 'hello' }]))).toBe(saved)
    expect(mediaMocks.externalizePersisted).not.toHaveBeenCalled()
  })

  it('rejects deferred inline media inside a caller transaction', () => {
    expect(() =>
      writer.saveMessageWithDeferredToolMedia(messageParams([inlineToolPart()]), { db: {} as never })
    ).toThrow(LocalInvariantError)
  })

  it('rejects sync branding and transaction writes when inline tool media remains', () => {
    expect(() => writer.preparePersistedMessagePartsSync([inlineToolPart()])).toThrow(LocalInvariantError)
    expect(() =>
      writer.saveMessagesTxWithoutToolMedia({} as never, {
        sessionId: 'session-1',
        messages: [{ role: 'assistant', status: 'success', data: { parts: [inlineToolPart()] } }]
      })
    ).toThrow(LocalInvariantError)
  })

  it('schedules externalization after replaceMessageParts when inline tool media is present', () => {
    const saved = { id: 'message-3' } as never
    vi.spyOn(agentSessionMessageService, 'replaceMessageParts').mockReturnValue(saved)
    mediaMocks.externalizePersisted.mockClear()

    expect(writer.replaceMessagePartsWithDeferredToolMedia('session-1', 'message-3', [inlineToolPart()])).toBe(saved)
    expect(mediaMocks.externalizePersisted).toHaveBeenCalledWith('session-1', 'message-3')
  })
})
