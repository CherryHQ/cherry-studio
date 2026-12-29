import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { MessageListActions, MessageListItem } from '@renderer/components/chat/messages/types'
import type { CherryMessagePart } from '@shared/data/types/message'

import Messages from '../Messages'

vi.mock('@cherrystudio/ui', () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageListRenderConfig', () => ({
  useMessageListRenderConfig: () => ({ renderConfig: {} })
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessagePlatformActions', () => ({
  useMessagePlatformActions: () => ({})
}))

vi.mock('@renderer/components/chat/messages/MessageContentProvider', () => ({
  MessageContentProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

vi.mock('@renderer/components/StreamText', () => ({
  chat: 'chat',
  writing: 'writing',
  StreamStyleContext: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  StreamWait: () => null,
  StreamFollow: () => null
}))

vi.mock('../Message', () => ({ default: () => null }))

const permissionProps = vi.hoisted(() => ({
  current: null as null | { request: { approvalId: string }; keyboardShortcuts?: boolean }
}))
vi.mock('@renderer/components/composer/variants/PermissionRequestComposer', () => ({
  default: ({
    request,
    onRespond,
    keyboardShortcuts
  }: {
    request: { approvalId: string; match: unknown }
    onRespond: (input: unknown) => void
    keyboardShortcuts?: boolean
  }) => {
    permissionProps.current = { request, keyboardShortcuts }
    return (
      <div data-testid="permission-request">
        <span>{request.approvalId}</span>
        <button type="button" onClick={() => onRespond({ match: request.match, approved: true })}>
          approve
        </button>
      </div>
    )
  }
}))

function makePart(state: string): CherryMessagePart {
  return {
    type: 'tool-Read',
    toolName: 'Read',
    toolCallId: 'call-1',
    state,
    input: { file_path: '/tmp/file.ts' },
    approval: { id: 'approval-1' },
    providerExecuted: true
  } as unknown as CherryMessagePart
}

const messages = [{ id: 'm1', role: 'assistant' }] as unknown as MessageListItem[]

function renderMessages(parts: CherryMessagePart[], respondToolApproval?: MessageListActions['respondToolApproval']) {
  return render(
    <Messages
      assistant={null}
      route="chat"
      isOutputted={true}
      messages={messages}
      partsByMessageId={{ m1: parts }}
      respondToolApproval={respondToolApproval}
    />
  )
}

describe('Quick Assistant Messages tool approval', () => {
  it('renders the permission composer for a pending approval and wires its response', () => {
    const respondToolApproval = vi.fn()
    renderMessages([makePart('approval-requested')], respondToolApproval)

    expect(screen.getByTestId('permission-request')).toBeTruthy()
    expect(screen.getByText('approval-1')).toBeTruthy()
    // Keyboard shortcuts stay off so the QA window's own Enter/Esc handling keeps the keys.
    expect(permissionProps.current?.keyboardShortcuts).toBe(false)

    fireEvent.click(screen.getByText('approve'))
    expect(respondToolApproval).toHaveBeenCalledWith(expect.objectContaining({ approved: true }))
  })

  it('renders no approval UI once the part is responded', () => {
    renderMessages([makePart('approval-responded')], vi.fn())

    expect(screen.queryByTestId('permission-request')).toBeNull()
  })

  it('renders no approval UI without a response bridge', () => {
    renderMessages([makePart('approval-requested')], undefined)

    expect(screen.queryByTestId('permission-request')).toBeNull()
  })
})
