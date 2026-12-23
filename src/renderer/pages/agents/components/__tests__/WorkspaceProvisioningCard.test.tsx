import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { ProvisioningActivity } from '@renderer/services/AgentWorkspaceProvisioningService'

import { WorkspaceProvisioningCard } from '../WorkspaceProvisioningCard'

const renderConfig = vi.hoisted(() => ({
  messageStyle: 'bubble' as 'bubble' | 'plain',
  userName: ''
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useMessageRenderConfig: () => renderConfig
}))

vi.mock('@renderer/components/chat/messages/blocks/MessageImageBlock', () => ({
  default: ({ sources }: { sources: Array<{ url: string }> }) => (
    <div data-testid="image-block">{sources.map((source) => source.url).join(',')}</div>
  )
}))

const runningActivity: ProvisioningActivity = {
  text: 'Fix CI',
  files: ['notes.pdf'],
  images: [{ url: 'file:///tmp/shot.png' }],
  pluginId: 'vcs',
  logs: [],
  stages: [],
  status: 'running'
}

describe('WorkspaceProvisioningCard', () => {
  beforeEach(async () => {
    renderConfig.messageStyle = 'bubble'
    await i18n.changeLanguage('en-US')
  })

  it('renders the pending prompt and image previews inside the shared user layout', () => {
    render(<WorkspaceProvisioningCard sessionId="session-1" activity={runningActivity} />)

    expect(screen.getByTestId('image-block')).toHaveTextContent('file:///tmp/shot.png')
    const text = screen.getByText('Fix CI')
    expect(text.className).toContain('rounded-[10px]')
    expect(text.className).not.toContain('ml-auto')
    expect(screen.queryByText('You')).not.toBeInTheDocument()
  })

  it('follows the plain message layout preference', () => {
    renderConfig.messageStyle = 'plain'
    render(<WorkspaceProvisioningCard sessionId="session-1" activity={runningActivity} />)

    expect(screen.getByText('You')).toBeInTheDocument()
    expect(screen.getByText('Fix CI').className).not.toContain('rounded-[10px]')
  })
})
