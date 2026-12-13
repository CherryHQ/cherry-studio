import { MockMainFileManagerExport } from '@test-mocks/main/FileManager'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TemporaryChatService } from '@data/services/TemporaryChatService'
import type { FileEntryId } from '@shared/data/types/file'
import type { MessageData } from '@shared/data/types/message'

function fieldsOf(err: unknown): Record<string, string[]> {
  const details = (err as { details?: { fieldErrors?: Record<string, string[]> } }).details
  return details?.fieldErrors ?? {}
}

function mainText(content: string): MessageData {
  return { parts: [{ type: 'text', text: content }] }
}

describe('TemporaryChatService', () => {
  let service: TemporaryChatService

  beforeEach(() => {
    MockMainFileManagerExport.fileManager.retainTemporaryEntry.mockClear()
    service = new TemporaryChatService()
  })

  it('selects a user-aligned context window before copying message payloads and keeps it detached', () => {
    const topic = service.createTopic({ name: 'windowed' })
    const old = mainText('discarded')
    service.appendMessage(topic.id, { role: 'user', data: old })
    service.appendMessage(topic.id, { role: 'assistant', data: mainText('old reply') })
    service.appendMessage(topic.id, { role: 'user', data: mainText('current') })
    service.appendMessage(topic.id, { role: 'assistant', data: mainText('current reply') })
    let oldPayloadReads = 0
    Object.defineProperty(old, 'parts', {
      enumerable: true,
      get() {
        oldPayloadReads++
        return []
      }
    })
    const selected = service.listMessages(topic.id, 1)
    expect(selected.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(oldPayloadReads).toBe(0)
    selected[0].data.parts = []
    expect(service.listMessages(topic.id, 1)[0].data.parts).toEqual(mainText('current').parts)
    expect(service.listMessages(topic.id)).toHaveLength(4)
  })

  describe('appendMessage — input validation', () => {
    let topicId: string
    beforeEach(async () => {
      const topic = service.createTopic({ name: 'T' })
      topicId = topic.id
    })

    it('rejects parentId', () => {
      let err: unknown
      try {
        service.appendMessage(topicId, { role: 'user', data: mainText('hi'), parentId: 'some-msg' })
      } catch (e) {
        err = e
      }
      expect(fieldsOf(err).parentId).toBeDefined()
    })

    it('rejects non-zero siblingsGroupId', () => {
      let err: unknown
      try {
        service.appendMessage(topicId, { role: 'user', data: mainText('hi'), siblingsGroupId: 1 })
      } catch (e) {
        err = e
      }
      expect(fieldsOf(err).siblingsGroupId).toBeDefined()
    })

    it('accepts siblingsGroupId === 0', () => {
      expect(service.appendMessage(topicId, { role: 'user', data: mainText('hi'), siblingsGroupId: 0 })).toBeDefined()
    })

    it('rejects setAsActive', () => {
      let err: unknown
      try {
        service.appendMessage(topicId, { role: 'user', data: mainText('hi'), setAsActive: true })
      } catch (e) {
        err = e
      }
      expect(fieldsOf(err).setAsActive).toBeDefined()
    })

    it('rejects status=pending', () => {
      let err: unknown
      try {
        service.appendMessage(topicId, { role: 'user', data: mainText('hi'), status: 'pending' })
      } catch (e) {
        err = e
      }
      expect(fieldsOf(err).status).toBeDefined()
    })

    it('rejects unknown role', () => {
      let err: unknown
      try {
        service.appendMessage(topicId, { role: 'bogus' as never, data: mainText('hi') })
      } catch (e) {
        err = e
      }
      expect(fieldsOf(err).role).toBeDefined()
    })

    it('rejects append to unknown topicId with notFound', () => {
      expect(() => service.appendMessage('no-such-topic', { role: 'user', data: mainText('hi') })).toThrow(/not found/i)
    })
  })

  describe('deleteTopic / listMessages — notFound', () => {
    it('deleteTopic on unknown id throws notFound', () => {
      expect(() => service.deleteTopic('missing')).toThrow(/not found/i)
    })

    it('listMessages on unknown id throws notFound', () => {
      expect(() => service.listMessages('missing')).toThrow(/not found/i)
    })
  })

  describe('return shape', () => {
    it('createTopic returns Topic with activeNodeId=null and ISO timestamps', async () => {
      // Note: we do NOT set assistantId here because FK enforcement is ON
      // and the assistant table starts empty.
      const topic = service.createTopic({ name: 'hello' })
      expect(topic.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(topic.name).toBe('hello')
      expect(topic.activeNodeId).toBeUndefined()

      expect(typeof topic.createdAt).toBe('string')
      expect(new Date(topic.createdAt).getTime()).toBeGreaterThan(0)
    })

    it('appendMessage preserves supplied snapshots in a linear conversation', async () => {
      const topic = service.createTopic({ name: 'T' })
      const snapshot = {
        id: 'a1',
        name: 'GPT Assistant',
        emoji: '🤖',
        model: { id: 'mdl-1', name: 'GPT', provider: 'openai' }
      }
      const msg = service.appendMessage(topic.id, {
        role: 'assistant',
        data: mainText('world'),
        modelId: 'mdl-1',
        messageSnapshot: snapshot
      })
      expect(msg.parentId).toBeNull()
      expect(msg.siblingsGroupId).toBe(0)

      expect(msg.topicId).toBe(topic.id)
      expect(msg.modelId).toBe('mdl-1')
      expect(msg.messageSnapshot).toEqual(snapshot)

      expect(typeof msg.createdAt).toBe('string')
    })

    it('uses a caller-provided stable message id', () => {
      const topic = service.createTopic({ name: 'T' })
      const msg = service.appendMessage(
        topic.id,
        { role: 'assistant', data: mainText('world') },
        'assistant-message-id'
      )

      expect(msg.id).toBe('assistant-message-id')
      expect(service.listMessages(topic.id)[0].id).toBe('assistant-message-id')
    })
  })

  describe('listMessages — deep-clone isolation', () => {
    it('mutating the returned array does not affect internal store', async () => {
      const topic = service.createTopic({ name: 'T' })
      service.appendMessage(topic.id, { role: 'user', data: mainText('a') })
      const list1 = service.listMessages(topic.id)
      list1.push({ ...list1[0], id: 'external' })
      const list2 = service.listMessages(topic.id)
      expect(list2).toHaveLength(1)
    })

    it('mutating nested data on the returned array does not affect store', async () => {
      const topic = service.createTopic({ name: 'T' })
      service.appendMessage(topic.id, { role: 'user', data: mainText('a') })
      const list1 = service.listMessages(topic.id)
      expect(list1).toHaveLength(1)
      const part = list1[0].data.parts![0]
      if (part.type === 'text') part.text = 'mutated'
      const list2 = service.listMessages(topic.id)
      expect(list2).toHaveLength(1)
      const fresh = list2[0].data.parts![0]
      expect(fresh.type).toBe('text')
      if (fresh.type === 'text') {
        expect(fresh.text).toBe('a')
      }
    })
  })

  describe('frozen avatar retention', () => {
    const fileId = '019606a0-0000-7000-8000-00000000aa04' as FileEntryId

    it('releases retained avatar entries on temporary topic deletion', () => {
      const dispose = vi.fn()
      MockMainFileManagerExport.fileManager.retainTemporaryEntry.mockReturnValueOnce({ dispose })
      const topic = service.createTopic({ name: 'Temporary' })
      service.retainAvatar(topic.id, fileId)
      expect(MockMainFileManagerExport.fileManager.retainTemporaryEntry).toHaveBeenCalledExactlyOnceWith(fileId)
      expect(dispose).not.toHaveBeenCalled()

      service.deleteTopic(topic.id)

      expect(dispose).toHaveBeenCalledTimes(1)
    })
  })
})
