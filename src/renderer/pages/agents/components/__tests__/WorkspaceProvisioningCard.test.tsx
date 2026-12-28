import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { ProvisioningActivity } from '@renderer/services/AgentWorkspaceProvisioningService'

import { WorkspaceProvisioningCard } from '../WorkspaceProvisioningCard'

const renderConfig = vi.hoisted(() => ({
  messageStyle: 'bubble' as 'bubble' | 'plain',
  presentation: 'standard' as 'standard' | 'simplified',
  userName: ''
}))

const listMeta = vi.hoisted(() => ({
  userProfile: { avatar: '🙂' }
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useMessageRenderConfig: () => renderConfig,
  useMessageListMeta: () => listMeta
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
    renderConfig.presentation = 'standard'
    renderConfig.userName = ''
    listMeta.userProfile = { avatar: '🙂' }
    await i18n.changeLanguage('en-US')
  })

  it('renders the pending prompt and image previews inside the shared user layout', () => {
    render(<WorkspaceProvisioningCard sessionId="session-1" activity={runningActivity} />)

    const imageBlock = screen.getByTestId('image-block')
    const text = screen.getByText('Fix CI')
    expect(imageBlock).toHaveTextContent('file:///tmp/shot.png')
    expect(imageBlock.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(text.className).toContain('rounded-[10px]')
    expect(text.className).not.toContain('ml-auto')
    expect(screen.queryByText('You')).not.toBeInTheDocument()
    expect(screen.queryByTestId('emoji-icon')).not.toBeInTheDocument()
  })

  it('follows the plain message layout preference with the user avatar and text before attachments', () => {
    renderConfig.messageStyle = 'plain'
    renderConfig.userName = 'Alice'
    render(<WorkspaceProvisioningCard sessionId="session-1" activity={runningActivity} />)

    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.getByTestId('emoji-icon')).toHaveTextContent('🙂')
    const text = screen.getByText('Fix CI')
    const imageBlock = screen.getByTestId('image-block')
    expect(text.className).not.toContain('rounded-[10px]')
    expect(text.compareDocumentPosition(imageBlock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('hides the user avatar and name in simplified plain presentation', () => {
    renderConfig.messageStyle = 'plain'
    renderConfig.presentation = 'simplified'
    renderConfig.userName = 'Alice'
    render(<WorkspaceProvisioningCard sessionId="session-1" activity={runningActivity} />)

    expect(screen.queryByText('Alice')).not.toBeInTheDocument()
    expect(screen.queryByTestId('emoji-icon')).not.toBeInTheDocument()
    expect(screen.getByText('Fix CI')).toBeInTheDocument()
  })

  it('omits the preview prompt and attachments when attached to a persisted first turn', () => {
    renderConfig.messageStyle = 'plain'
    render(
      <WorkspaceProvisioningCard
        sessionId="session-1"
        activity={{ ...runningActivity, status: 'completed' }}
        showPreview={false}
      />
    )

    expect(screen.queryByText('Fix CI')).not.toBeInTheDocument()
    expect(screen.queryByText('notes.pdf')).not.toBeInTheDocument()
    expect(screen.queryByTestId('image-block')).not.toBeInTheDocument()
    expect(
      screen.getByText(`${i18n.t('agent.session.derived_workspace.menu_title')} · ${i18n.t('common.completed')}`)
    ).toBeInTheDocument()
  })
})
