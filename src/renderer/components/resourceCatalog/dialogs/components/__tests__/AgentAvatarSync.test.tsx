import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import MessageAvatar from '@renderer/components/chat/messages/frame/MessageAvatar'
import { renderAgentEntityIcon } from '@renderer/components/chat/resourceList/base/resourceEntityIcon'
import { AgentAvatarPicker } from '@renderer/components/resourceCatalog/dialogs/components/AgentAvatarPicker'
import { useAgent, useAgents } from '@renderer/hooks/agent/useAgent'
import { ipcApi } from '@renderer/ipc'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { DataApiDataChangeEffect, GetMethodApiPaths } from '@shared/data/api/types'
import { deriveCherryIpAvatar, parseCherryIpAvatarSpec, tagCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

// Exercise the REAL useDataApi / SWR cache invalidation + useDataChange wiring.
vi.unmock('@data/hooks/useDataApi')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' }
  })
}))

vi.mock('@renderer/components/EmojiPicker', () => ({
  EmojiPicker: ({ onEmojiClick }: { onEmojiClick: (emoji: string) => void }) => (
    <button type="button" onClick={() => onEmojiClick('🦊')}>
      pick-fox
    </button>
  )
}))

type DataChangeListener = (effects: DataApiDataChangeEffect[]) => void

describe('Agent avatar change sync across profile pane, task list, and chat box', () => {
  let agentRecord: AgentEntity
  const dataChangeListeners = new Map<DataChangeListener, Set<GetMethodApiPaths>>()

  const emitDataChange = (effects: DataApiDataChangeEffect[]) => {
    for (const [listener, endpoints] of dataChangeListeners.entries()) {
      const matched = effects.filter((e) => endpoints.has(e.endpoint))
      if (matched.length > 0) listener(matched)
    }
  }

  beforeEach(() => {
    dataChangeListeners.clear()
    agentRecord = {
      id: 'agent-sync-1',
      name: 'Sync Agent',
      type: 'claude-code',
      model: null,
      mcps: [],
      knowledgeBaseIds: [],
      configuration: { avatar: tagCherryIpAvatar('sprout') },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as unknown as AgentEntity

    vi.spyOn(dataApiService, 'get').mockImplementation((async (path: string) => {
      if (path === '/agents') {
        return { items: [{ ...agentRecord, configuration: { ...agentRecord.configuration } }], total: 1 }
      }
      if (path === `/agents/${agentRecord.id}`) {
        return { ...agentRecord, configuration: { ...agentRecord.configuration } }
      }
      throw new Error(`Unexpected GET ${path}`)
    }) as typeof dataApiService.get)

    vi.spyOn(dataApiService, 'onDataChanged').mockImplementation((endpoints, listener) => {
      const list = Array.isArray(endpoints) ? endpoints : [endpoints]
      dataChangeListeners.set(listener, new Set(list))
      return () => {
        dataChangeListeners.delete(listener)
      }
    })

    vi.spyOn(ipcApi, 'request').mockImplementation((async (channel: string, input: any) => {
      if (channel === 'agent.set_avatar') {
        if (input.avatar.kind === 'preset') {
          agentRecord = {
            ...agentRecord,
            avatarSrc: undefined,
            configuration: {
              ...agentRecord.configuration,
              avatar: tagCherryIpAvatar(input.avatar.preset, input.avatar.color)
            }
          }
        } else if (input.avatar.kind === 'emoji') {
          agentRecord = {
            ...agentRecord,
            avatarSrc: undefined,
            configuration: { ...agentRecord.configuration, avatar: input.avatar.emoji }
          }
        }
        emitDataChange([
          { endpoint: '/agents', kind: 'projection', entityIds: [agentRecord.id] },
          { endpoint: '/agents/:agentId', entityIds: [agentRecord.id] }
        ])
        return undefined
      }
      throw new Error(`Unexpected IPC ${channel}`)
    }) as typeof ipcApi.request)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function derivedAvatarSelector() {
    const { outfit, color } = parseCherryIpAvatarSpec(deriveCherryIpAvatar(agentRecord.id))!
    return `[data-cherry-ip-outfit="${outfit}"][data-cherry-ip-color="${color}"]`
  }

  function Harness({ children }: { children?: ReactNode }) {
    const { agent } = useAgent(agentRecord.id)
    const { agents } = useAgents()
    const listAgent = agents.find((a) => a.id === agentRecord.id)
    const chatAvatar = agent
      ? getAgentAvatarFromConfiguration(agent.configuration, agent.avatarSrc, agent.id)
      : undefined

    return (
      <div>
        <div data-testid="profile-pane">
          {agent ? (
            <AgentAvatarPicker
              agentId={agent.id}
              emoji={getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id)}
              avatarSrc={agent.avatarSrc}
              ariaLabel="Change Avatar"
              portalContainer={null}
              size="lg"
            />
          ) : null}
        </div>
        <div data-testid="task-list">{listAgent ? renderAgentEntityIcon('emoji', listAgent, null) : null}</div>
        <div data-testid="chat-box">
          <MessageAvatar avatar={chatAvatar} fallback={tagCherryIpAvatar('sprout')} cherryState="idle" />
        </div>
        {children}
      </div>
    )
  }

  it('synchronizes profile pane, task list, and chat box immediately across consecutive outfit & emoji changes', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <Harness />
      </SWRConfig>
    )

    // Initial state: the untouched default "sprout" shows the same ID-derived avatar on all three surfaces
    await waitFor(() => {
      expect(screen.getByTestId('profile-pane').querySelector(derivedAvatarSelector())).not.toBeNull()
      expect(screen.getByTestId('task-list').querySelector(derivedAvatarSelector())).not.toBeNull()
      expect(screen.getByTestId('chat-box').querySelector(derivedAvatarSelector())).not.toBeNull()
    })

    // 1st change: click color swatch "Cobalt" (keeps popover open), then switch shape to "Splash"
    fireEvent.click(screen.getByRole('button', { name: 'Change Avatar' }))
    fireEvent.click(await screen.findByRole('button', { name: 'library.config.dialogs.create.avatar_colors.cobalt' }))

    await waitFor(() => {
      expect(screen.getByTestId('profile-pane').querySelector('[data-cherry-ip-color="cobalt"]')).not.toBeNull()
      expect(screen.getByTestId('task-list').querySelector('[data-cherry-ip-color="cobalt"]')).not.toBeNull()
      expect(screen.getByTestId('chat-box').querySelector('[data-cherry-ip-color="cobalt"]')).not.toBeNull()
    })

    fireEvent.click(await screen.findByRole('button', { name: 'library.config.dialogs.create.avatar_outfits.whale' }))

    await waitFor(() => {
      expect(
        screen
          .getByTestId('profile-pane')
          .querySelector('[data-cherry-ip-outfit="whale"][data-cherry-ip-color="cobalt"]')
      ).not.toBeNull()
      expect(
        screen.getByTestId('task-list').querySelector('[data-cherry-ip-outfit="whale"][data-cherry-ip-color="cobalt"]')
      ).not.toBeNull()
      expect(
        screen.getByTestId('chat-box').querySelector('[data-cherry-ip-outfit="whale"][data-cherry-ip-color="cobalt"]')
      ).not.toBeNull()
    })

    // 2nd rapid change within SWR's 5s dedupingInterval: switch to "orbit" (Orbit)
    fireEvent.click(screen.getByRole('button', { name: 'Change Avatar' }))
    fireEvent.click(await screen.findByRole('button', { name: 'library.config.dialogs.create.avatar_outfits.orbit' }))

    await waitFor(() => {
      expect(screen.getByTestId('profile-pane').querySelector('[data-cherry-ip-outfit="orbit"]')).not.toBeNull()
      expect(screen.getByTestId('task-list').querySelector('[data-cherry-ip-outfit="orbit"]')).not.toBeNull()
      expect(screen.getByTestId('chat-box').querySelector('[data-cherry-ip-outfit="orbit"]')).not.toBeNull()
    })

    // 3rd change: switch from Cherry IP to plain Emoji — chat box must NOT stay stuck on fallback cherry-ip:none
    fireEvent.click(screen.getByRole('button', { name: 'Change Avatar' }))
    const emojiTab = await screen.findByRole('tab', { name: 'library.config.dialogs.create.avatar_emoji_tab' })
    await act(async () => {
      fireEvent.mouseDown(emojiTab)
      fireEvent.click(emojiTab)
    })
    fireEvent.click(await screen.findByRole('button', { name: 'pick-fox' }))

    await waitFor(() => {
      expect(screen.getByTestId('task-list').querySelector('[data-cherry-ip-outfit]')).toBeNull()
      expect(screen.getByTestId('task-list')).toHaveTextContent('🦊')
      expect(screen.getByTestId('chat-box').querySelector('[data-cherry-ip-outfit]')).toBeNull()
      expect(screen.getByTestId('chat-box')).toHaveTextContent('🦊')
    })
  })

  it('syncs task list and chat box via cache invalidation even without an out-of-band data-change event', async () => {
    vi.spyOn(ipcApi, 'request').mockImplementation((async (channel: string, input: any) => {
      if (channel === 'agent.set_avatar' && input.avatar.kind === 'preset') {
        agentRecord = {
          ...agentRecord,
          avatarSrc: undefined,
          configuration: { ...agentRecord.configuration, avatar: tagCherryIpAvatar(input.avatar.preset) }
        }
        // Deliberately do NOT call emitDataChange: verify invalidate(['/agents/:id', '/agents']) alone syncs both.
        return undefined
      }
      throw new Error(`Unexpected IPC ${channel}`)
    }) as typeof ipcApi.request)

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <Harness />
      </SWRConfig>
    )

    await waitFor(() => {
      expect(screen.getByTestId('task-list').querySelector(derivedAvatarSelector())).not.toBeNull()
      expect(screen.getByTestId('chat-box').querySelector(derivedAvatarSelector())).not.toBeNull()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Change Avatar' }))
    fireEvent.click(await screen.findByRole('button', { name: 'library.config.dialogs.create.avatar_outfits.flame' }))

    await waitFor(() => {
      expect(screen.getByTestId('profile-pane').querySelector('[data-cherry-ip-outfit="flame"]')).not.toBeNull()
      expect(screen.getByTestId('task-list').querySelector('[data-cherry-ip-outfit="flame"]')).not.toBeNull()
      expect(screen.getByTestId('chat-box').querySelector('[data-cherry-ip-outfit="flame"]')).not.toBeNull()
    })
  })
})
