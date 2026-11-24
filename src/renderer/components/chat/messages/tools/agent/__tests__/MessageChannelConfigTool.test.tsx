import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { McpToolResponse } from '@renderer/types/mcpTool'

vi.mock('../AgentExecutionTimeline', () => ({
  AgentExecutionTimeline: ({ toolResponse }: { toolResponse: McpToolResponse }) => (
    <div data-testid="tool-details">{JSON.stringify(toolResponse.response)}</div>
  )
}))

vi.mock('@renderer/components/chat/messages/blocks/ImageBlock', () => ({
  default: ({ images }: { images: string[] }) => <img alt="channel authentication QR code" src={images[0]} />
}))

const { MessageChannelConfigTool } = await import('../MessageChannelConfigTool')

function response(output: unknown): McpToolResponse {
  return {
    id: 'config-call',
    toolCallId: 'config-call',
    tool: {
      id: 'mcp__cherry-tools__config',
      name: 'mcp__cherry-tools__config',
      type: 'mcp',
      serverId: 'cherry-tools',
      serverName: 'Cherry Tools',
      inputSchema: { type: 'object' }
    },
    arguments: { action: 'add_channel', type: 'wechat', name: 'WeChat', auth_mode: 'qr' },
    response: output,
    status: 'done'
  }
}

describe('MessageChannelConfigTool', () => {
  it('renders a channel authentication QR code outside the tool details', () => {
    render(
      <MessageChannelConfigTool
        toolResponse={response({
          content: [
            { type: 'text', text: 'Scan this QR code' },
            { type: 'image', data: 'BASE64', mimeType: 'image/png' }
          ]
        })}
      />
    )

    expect(screen.getByRole('img', { name: 'channel authentication QR code' })).toHaveAttribute(
      'src',
      'data:image/png;base64,BASE64'
    )
    expect(screen.getByTestId('tool-details')).not.toHaveTextContent('BASE64')
  })

  it('renders a resource-backed QR code outside the tool details', () => {
    const uri = 'cherry-media://tool-result/topic/message/config/0'
    render(
      <MessageChannelConfigTool
        toolResponse={response({
          content: [
            { type: 'text', text: 'Scan this QR code' },
            { type: 'resource_link', uri, name: 'image', mimeType: 'image/png' }
          ]
        })}
      />
    )
    expect(screen.getByRole('img', { name: 'channel authentication QR code' })).toHaveAttribute('src', uri)
    expect(screen.getByTestId('tool-details')).not.toHaveTextContent(uri)
  })

  it('uses the standard config tool renderer when no QR code is returned', () => {
    render(
      <MessageChannelConfigTool
        toolResponse={response({
          content: [{ type: 'text', text: 'Channel updated' }]
        })}
      />
    )

    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByTestId('tool-details')).toHaveTextContent('Channel updated')
  })
})
