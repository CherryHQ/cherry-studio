import { act, render, waitFor } from '@testing-library/react'
import { Activity } from 'react'
import { beforeEach, describe, expect, it } from 'vitest'

import { messageEditingSessionService } from '@renderer/services/MessageEditingSessionService'

import { MessageEditingProvider, MessageEditingSlotBoundary, useMessageEditing } from '../MessageEditingContext'

const createMessage = (id: string, topicId: string) =>
  ({
    id,
    role: 'user',
    topicId,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success'
  }) as any

function ContextProbe({ onValue }: { onValue: (value: ReturnType<typeof useMessageEditing>) => void }) {
  const ctx = useMessageEditing()
  onValue(ctx)
  return null
}

describe('MessageEditingContext', () => {
  beforeEach(() => {
    messageEditingSessionService.clearAll()
  })

  it('persists and restores active edit sessions per topic across provider remounts', () => {
    let ctx!: ReturnType<typeof useMessageEditing>

    const topic1View = render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'Hello' }] as any)
    })

    const sessionId = ctx.editingMessage!.editingSessionId
    messageEditingSessionService.updateDraft('topic-1', sessionId, {
      draft: {
        text: 'Unsent edit draft 123',
        draftTokens: [],
        files: [],
        knowledgeBaseIds: [],
        reasoningDraft: '',
        originalFilePartsByTokenId: new Map()
      }
    })

    topic1View.unmount()

    // Switching to another topic starts clean.
    const topic2View = render(
      <MessageEditingProvider scopeKey="topic-2">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )
    expect(ctx.editingMessage).toBeNull()
    expect(ctx.editingMessageId).toBeNull()

    // Topic 2 can hold its own independent edit session.
    act(() => {
      ctx.startEditing(createMessage('msg-2', 'topic-2'), [{ type: 'text', text: 'Topic 2' }] as any)
    })
    expect(ctx.editingMessageId).toBe('msg-2')
    topic2View.unmount()

    // Returning to topic 1 restores its snapshot and unsent draft.
    const returnedView = render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )
    expect(ctx.editingMessageId).toBe('msg-1')
    expect(ctx.editingMessage?.editingSessionId).toBe(sessionId)
    expect(messageEditingSessionService.getSession('topic-1')?.draft?.text).toBe('Unsent edit draft 123')

    // Explicit cancel clears only topic 1, leaving topic 2 intact.
    act(() => {
      ctx.cancelEditing()
    })
    expect(ctx.editingMessage).toBeNull()
    expect(messageEditingSessionService.getSession('topic-1')).toBeUndefined()
    expect(messageEditingSessionService.getSession('topic-2')?.snapshot.message.id).toBe('msg-2')

    returnedView.unmount()
  })

  it('switches active topic via syncTopic without discarding the previous topic session', async () => {
    let ctx!: ReturnType<typeof useMessageEditing>

    render(
      <MessageEditingProvider>
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'Hello' }] as any)
    })
    expect(ctx.editingMessageId).toBe('msg-1')

    act(() => {
      ctx.syncTopic('topic-2')
    })
    await waitFor(() => expect(ctx.editingMessage).toBeNull())
    expect(messageEditingSessionService.getSession('topic-1')?.snapshot.message.id).toBe('msg-1')

    act(() => {
      ctx.syncTopic('topic-1')
    })
    await waitFor(() => expect(ctx.editingMessageId).toBe('msg-1'))
  })

  it('propagates in-flight save state and completion across provider remounts', async () => {
    let ctx!: ReturnType<typeof useMessageEditing>

    const firstView = render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'Hello' }] as any)
    })
    const sessionId = ctx.editingMessage!.editingSessionId

    act(() => {
      expect(messageEditingSessionService.beginSave('topic-1', sessionId)).toBe(true)
      expect(messageEditingSessionService.beginSave('topic-1', sessionId)).toBe(false)
    })
    expect(ctx.isSavingEditing).toBe(true)

    firstView.unmount()

    render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )
    expect(ctx.editingMessageId).toBe('msg-1')
    expect(ctx.isSavingEditing).toBe(true)

    act(() => {
      messageEditingSessionService.clearSession('topic-1', sessionId)
    })
    await waitFor(() => expect(ctx.editingMessage).toBeNull())
    expect(ctx.isSavingEditing).toBe(false)
  })

  it('invalidates cached edit sessions when the edited message is deleted', async () => {
    let ctx!: ReturnType<typeof useMessageEditing>

    const topic1View = render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'Hello' }] as any)
    })
    topic1View.unmount()

    const topic2View = render(
      <MessageEditingProvider scopeKey="topic-2">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )
    act(() => {
      ctx.startEditing(createMessage('msg-2', 'topic-2'), [{ type: 'text', text: 'World' }] as any)
    })

    act(() => {
      messageEditingSessionService.invalidateMessages(['msg-1'], 'topic-1')
    })
    expect(messageEditingSessionService.getSession('topic-1')).toBeUndefined()
    expect(ctx.editingMessageId).toBe('msg-2')
    topic2View.unmount()

    render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )
    expect(ctx.editingMessage).toBeNull()
  })

  it('guards draft writes and clears against stale editingSessionId values', () => {
    let ctx!: ReturnType<typeof useMessageEditing>

    render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
      </MessageEditingProvider>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'First' }] as any)
    })
    const firstSessionId = ctx.editingMessage!.editingSessionId

    act(() => {
      ctx.startEditing(createMessage('msg-2', 'topic-1'), [{ type: 'text', text: 'Second' }] as any)
    })
    const secondSessionId = ctx.editingMessage!.editingSessionId

    // Stale draft write for firstSessionId must be ignored.
    act(() => {
      messageEditingSessionService.updateDraft('topic-1', firstSessionId, {
        draft: {
          text: 'stale draft',
          draftTokens: [],
          files: [],
          knowledgeBaseIds: [],
          reasoningDraft: '',
          originalFilePartsByTokenId: new Map()
        }
      })
    })
    expect(messageEditingSessionService.getSession('topic-1')?.draft).toBeUndefined()

    // Stale clear for firstSessionId must not clear secondSessionId.
    act(() => {
      messageEditingSessionService.clearSession('topic-1', firstSessionId)
    })
    expect(messageEditingSessionService.getSession('topic-1')?.snapshot.editingSessionId).toBe(secondSessionId)

    // Matching clear removes the session.
    act(() => {
      messageEditingSessionService.clearSession('topic-1', secondSessionId)
    })
    expect(messageEditingSessionService.getSession('topic-1')).toBeUndefined()
  })

  it('preserves and restores edit sessions when scopeKey changes in place and isolates inactive slot boundaries', () => {
    let ctx!: ReturnType<typeof useMessageEditing>
    let inactiveSlotCtx!: ReturnType<typeof useMessageEditing>

    const view = render(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
        <MessageEditingSlotBoundary active={false}>
          <ContextProbe onValue={(value) => (inactiveSlotCtx = value)} />
        </MessageEditingSlotBoundary>
      </MessageEditingProvider>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'Hello' }] as any)
    })
    expect(ctx.editingMessageId).toBe('msg-1')
    expect(inactiveSlotCtx.editingMessage).toBeNull()

    // Switch scopeKey in place (reused ChatContent): topic-2 starts clean without discarding topic-1.
    view.rerender(
      <MessageEditingProvider scopeKey="topic-2">
        <ContextProbe onValue={(value) => (ctx = value)} />
        <MessageEditingSlotBoundary active={false}>
          <ContextProbe onValue={(value) => (inactiveSlotCtx = value)} />
        </MessageEditingSlotBoundary>
      </MessageEditingProvider>
    )
    expect(ctx.editingMessage).toBeNull()
    expect(messageEditingSessionService.getSession('topic-1')?.snapshot.message.id).toBe('msg-1')

    // Return scopeKey in place to topic-1: active edit session is restored immediately.
    view.rerender(
      <MessageEditingProvider scopeKey="topic-1">
        <ContextProbe onValue={(value) => (ctx = value)} />
        <MessageEditingSlotBoundary active={false}>
          <ContextProbe onValue={(value) => (inactiveSlotCtx = value)} />
        </MessageEditingSlotBoundary>
      </MessageEditingProvider>
    )
    expect(ctx.editingMessageId).toBe('msg-1')
    expect(inactiveSlotCtx.editingMessage).toBeNull()
  })

  it('resynchronizes saving state when a hidden Activity tab becomes visible after a failed save completes', () => {
    let ctx!: ReturnType<typeof useMessageEditing>

    const view = render(
      <Activity mode="visible">
        <MessageEditingProvider scopeKey="topic-1">
          <ContextProbe onValue={(value) => (ctx = value)} />
        </MessageEditingProvider>
      </Activity>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'Hello' }] as any)
    })
    const sessionId = ctx.editingMessage!.editingSessionId
    act(() => {
      expect(messageEditingSessionService.beginSave('topic-1', sessionId)).toBe(true)
    })
    expect(ctx.isSavingEditing).toBe(true)

    view.rerender(
      <Activity mode="hidden">
        <MessageEditingProvider scopeKey="topic-1">
          <ContextProbe onValue={(value) => (ctx = value)} />
        </MessageEditingProvider>
      </Activity>
    )
    act(() => {
      messageEditingSessionService.finishSave('topic-1', sessionId)
    })

    view.rerender(
      <Activity mode="visible">
        <MessageEditingProvider scopeKey="topic-1">
          <ContextProbe onValue={(value) => (ctx = value)} />
        </MessageEditingProvider>
      </Activity>
    )
    expect(ctx.isSavingEditing).toBe(false)
    expect(ctx.editingMessageId).toBe('msg-1')
  })

  it('rejects stale draftRevision writes and resynchronizes editingDraftRevision across Activity hide/reveal', () => {
    let ctx!: ReturnType<typeof useMessageEditing>

    const view = render(
      <Activity mode="visible">
        <MessageEditingProvider scopeKey="topic-1">
          <ContextProbe onValue={(value) => (ctx = value)} />
        </MessageEditingProvider>
      </Activity>
    )

    act(() => {
      ctx.startEditing(createMessage('msg-1', 'topic-1'), [{ type: 'text', text: 'Original' }] as any)
    })
    const sessionId = ctx.editingMessage!.editingSessionId
    expect(ctx.editingDraftRevision).toBe(0)

    view.rerender(
      <Activity mode="hidden">
        <MessageEditingProvider scopeKey="topic-1">
          <ContextProbe onValue={(value) => (ctx = value)} />
        </MessageEditingProvider>
      </Activity>
    )

    // Tab B writes a newer draft at revision 0 -> advances to revision 1.
    const nextRevision = messageEditingSessionService.updateDraft('topic-1', sessionId, {
      expectedDraftRevision: 0,
      draft: {
        text: 'Tab B newer draft',
        draftTokens: [],
        files: [],
        knowledgeBaseIds: [],
        reasoningDraft: '',
        originalFilePartsByTokenId: new Map()
      }
    })
    expect(nextRevision).toBe(1)

    // A stale writer still holding revision 0 must be rejected without overwriting Tab B's draft.
    const staleWrite = messageEditingSessionService.updateDraft('topic-1', sessionId, {
      expectedDraftRevision: 0,
      draft: {
        text: 'Tab A stale draft',
        draftTokens: [],
        files: [],
        knowledgeBaseIds: [],
        reasoningDraft: '',
        originalFilePartsByTokenId: new Map()
      }
    })
    expect(staleWrite).toBeUndefined()
    expect(messageEditingSessionService.getSession('topic-1')?.draft?.text).toBe('Tab B newer draft')

    // Revealing Tab A resynchronizes editingDraftRevision to 1.
    view.rerender(
      <Activity mode="visible">
        <MessageEditingProvider scopeKey="topic-1">
          <ContextProbe onValue={(value) => (ctx = value)} />
        </MessageEditingProvider>
      </Activity>
    )
    expect(ctx.editingDraftRevision).toBe(1)
  })
})
