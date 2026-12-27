import { render, waitFor } from '@testing-library/react'
import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'
import type { OutputFor } from '@shared/ipc/types'

import { McpAppResultCards } from '../McpAppResultCards'

const mocks = vi.hoisted(() => ({
  openMcpApp: vi.fn<(...args: any[]) => Promise<OutputFor<'mcp.app.open'>>>(),
  ipcRequest: vi.fn(async () => undefined)
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest },
  useIpcOn: () => {}
}))

vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ openMcpApp: mocks.openMcpApp })
}))

vi.mock('../../../list/MessageMountLeaseContext', () => ({
  useOptionalMessageMountLease: () => undefined
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, onClick, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" onClick={onClick} {...props}>
      {children}
    </button>
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const parts = [
  {
    type: 'tool-github_issue_write',
    toolCallId: 'call-1',
    state: 'output-available',
    input: {},
    output: {
      content: [],
      metadata: {
        type: 'mcp',
        app: {
          serverId: 'server-1',
          toolName: 'issue_write',
          serverKey: 'key-1',
          resourceUri: 'ui://github/issue'
        },
        appInput: {}
      }
    }
  }
] as unknown as CherryMessagePart[]

describe('McpAppResultCards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as never)
        }
        disconnect() {}
      }
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // MCP Apps `_meta.ui.prefersBorder` explicitly contracts whether the host frames the view with a visible border and card surface.
  it('wraps the webview in a bordered card container when prefersBorder is true', async () => {
    mocks.openMcpApp.mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      src: 'cherry-mcp-app://view/shell',
      partition: 'mcp-app:1',
      origins: [],
      prefersBorder: true
    })

    const { container } = render(<McpAppResultCards messageId="msg-1" parts={parts} />)

    await waitFor(() => expect(container.querySelector('webview')).not.toBeNull())
    const frame = container.querySelector('webview')!.parentElement!
    expect(frame.className).toContain('border-border')
    expect(frame.className).toContain('bg-card')
  })

  it('omits the card border and surface when prefersBorder is false', async () => {
    mocks.openMcpApp.mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222',
      src: 'cherry-mcp-app://view/shell',
      partition: 'mcp-app:2',
      origins: [],
      prefersBorder: false
    })

    const { container } = render(<McpAppResultCards messageId="msg-1" parts={parts} />)

    await waitFor(() => expect(container.querySelector('webview')).not.toBeNull())
    const frame = container.querySelector('webview')!.parentElement!
    expect(frame.className).not.toContain('border-border')
    expect(frame.className).not.toContain('bg-card')
  })
})
