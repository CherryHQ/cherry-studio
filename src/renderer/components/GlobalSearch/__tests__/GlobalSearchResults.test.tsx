// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GlobalSearchPanelItem } from '../globalSearchGroups'
import { GlobalSearchRow } from '../GlobalSearchResults'

const data = vi.hoisted(() => ({
  sessions: {} as Record<
    string,
    { agentId: string | null; workspace: { name: string; path: string; type: 'user' | 'system' } }
  >,
  agents: {} as Record<string, { name: string }>
}))

const updates = vi.hoisted(() => ({ version: 0, listeners: new Set<() => void>() }))

function publishDataChange() {
  act(() => {
    updates.version += 1
    updates.listeners.forEach((listener) => listener())
  })
}

vi.mock('@renderer/hooks/agent/useSession', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useSession: (id: string) => {
      useSyncExternalStore(
        (listener) => {
          updates.listeners.add(listener)
          return () => {
            updates.listeners.delete(listener)
          }
        },
        () => updates.version
      )
      return { session: data.sessions[id] }
    }
  }
})
vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: (id: string | null) => ({ agent: id ? data.agents[id] : undefined })
}))
const localization = vi.hoisted(() => ({ template: '$t(title.settings) - {{section}}' }))
vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next')
  const i18n = createInstance()
  const { default: en } = await import('@renderer/i18n/locales/en-us.json')
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: { ...en } } } })
  return {
    useTranslation: () => {
      i18n.addResource('en', 'translation', 'globalSearch.settingsTitle', localization.template)
      return { t: i18n.t.bind(i18n) }
    }
  }
})

afterEach(() => {
  localization.template = '$t(title.settings) - {{section}}'
})

it('lets the locale control settings title order and punctuation', () => {
  localization.template = '{{section}} ($t(title.settings))'
  render(
    <GlobalSearchRow
      {...props}
      item={{
        kind: 'recent',
        id: 'route:/settings/provider',
        recent: { kind: 'route', url: '/settings/provider', title: 'Settings', lastAccessTime: 1 }
      }}
    />
  )
  expect(screen.getByText('Model Provider (Settings)')).toBeInTheDocument()
})

type RowItem = Exclude<GlobalSearchPanelItem, { kind: 'message' | 'message-parent' }>
const props = { active: false, language: 'en-US', query: '', onMouseEnter: vi.fn(), onOpen: vi.fn() }

it.each([
  ['/settings/provider', 'Settings - Model Provider'],
  ['/settings/general?focus=language', 'Settings - General'],
  ['/settings/appearance/display', 'Settings - Appearance'],
  ['/settings/mcp/settings/server-1', 'Saved title'],
  ['/settings/search?q=model', 'Settings - Search'],
  ['/settings/api-gateway', 'Settings - Unified Gateway'],
  ['/settings/usage', 'Settings - Usage'],
  ['/app/translate', 'Saved title'],
  ['/settings/unknown', 'Saved title']
])('identifies the destination of the saved recent route %s', (url, title) => {
  render(
    <GlobalSearchRow
      {...props}
      item={{
        kind: 'recent',
        id: `route:${url}`,
        recent: { kind: 'route', url, title: 'Saved title', lastAccessTime: 1 }
      }}
    />
  )
  expect(screen.getByRole('option', { name: title })).toBeInTheDocument()
})

function sessionItem(recent: boolean): RowItem {
  return recent
    ? {
        kind: 'recent',
        id: 'session:session-1',
        recent: { kind: 'session', sessionId: 'session-1', title: 'A task', lastAccessTime: 1 }
      }
    : {
        kind: 'result',
        id: 'session:session-1',
        result: {
          type: 'session',
          id: 'session-1',
          title: 'A task',
          subtitle: 'Old agent',
          target: { sessionId: 'session-1', agentId: 'agent-1' }
        }
      }
}

beforeEach(() => {
  data.sessions = {
    'session-1': {
      agentId: 'agent-1',
      workspace: { name: 'CherryStudio', path: 'D:\\code\\cherry-studio', type: 'user' }
    }
  }
  data.agents = { 'agent-1': { name: 'CherryClaw' } }
  vi.clearAllMocks()
})
afterEach(cleanup)

describe.each([true, false])('global search entry context (recent=%s)', (recent) => {
  it('shows the agent and named workspace without duplicating the old subtitle, and opens on click', async () => {
    const user = userEvent.setup()
    render(<GlobalSearchRow {...props} item={sessionItem(recent)} />)
    expect(screen.getByText('CherryClaw | CherryStudio')).toHaveAttribute(
      'title',
      'CherryClaw | D:\\code\\cherry-studio'
    )
    expect(screen.queryByText('Old agent')).not.toBeInTheDocument()
    await user.click(screen.getByText('CherryClaw | CherryStudio'))
    expect(props.onOpen).toHaveBeenCalledOnce()
  })

  it('hides system workspace paths and handles deleted owners without inventing a default', () => {
    data.sessions['session-1'].workspace.type = 'system'
    render(<GlobalSearchRow {...props} item={sessionItem(recent)} />)
    expect(screen.getByText('CherryClaw')).toBeInTheDocument()
    expect(screen.queryByText(/CherryStudio/)).not.toBeInTheDocument()
    data.sessions['session-1'].agentId = null
    publishDataChange()
    expect(screen.getByRole('option')).toHaveTextContent(/^A task$/)
  })

  it('renders the title while context is unavailable and updates when it arrives or changes', () => {
    data.sessions = {}
    render(<GlobalSearchRow {...props} item={sessionItem(recent)} />)
    expect(screen.getByRole('option')).toHaveTextContent(/^A task$/)
    data.sessions['session-1'] = {
      agentId: 'agent-1',
      workspace: { name: 'CherryStudio', path: 'D:\\code\\cherry-studio', type: 'system' }
    }
    publishDataChange()
    expect(screen.getByText('CherryClaw')).toBeInTheDocument()
    data.agents['agent-2'] = { name: 'Another agent' }
    data.sessions['session-1'].agentId = 'agent-2'
    publishDataChange()
    expect(screen.getByText('Another agent')).toBeInTheDocument()
    expect(screen.queryByText('CherryClaw')).not.toBeInTheDocument()
  })
})

describe('non-conversation search subtitles', () => {
  it('preserves an agent result subtitle', () => {
    render(
      <GlobalSearchRow
        {...props}
        item={{
          kind: 'result',
          id: 'agent:1',
          result: {
            type: 'agent',
            id: '1',
            title: 'Writing agent',
            subtitle: 'Helps edit drafts',
            target: { agentId: '1' }
          }
        }}
      />
    )
    expect(screen.getByRole('option')).toHaveTextContent('Writing agentHelps edit drafts')
  })

  it('uses the type label when a knowledge base has no subtitle', () => {
    render(
      <GlobalSearchRow
        {...props}
        item={{
          kind: 'result',
          id: 'knowledge-base:1',
          result: {
            type: 'knowledge-base',
            id: '1',
            title: 'Project docs',
            target: { knowledgeBaseId: '1' }
          }
        }}
      />
    )
    expect(screen.getByRole('option')).toHaveTextContent('Project docsKnowledge Base')
  })
})
