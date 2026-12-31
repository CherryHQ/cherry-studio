import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { SidebarIcon } from '@renderer/components/app/sidebarIcons'
import { type Tab, TabIdContext, TabsContext } from '@renderer/hooks/tab'
import { AgentTabRuntime } from '@renderer/pages/agents/components/AgentTabRuntime'

import { TabIcon } from '../TabIcon'

vi.unmock('@cherrystudio/ui')

class TestImage {
  complete = true
  naturalWidth = 0
  addEventListener() {}
  removeEventListener() {}
  set src(value: string) {
    this.naturalWidth = value.includes('/working') ? 16 : 0
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('uses the same glyph for the gateway tab and Launchpad tile', () => {
  const tab: Tab = { id: 'gateway', type: 'route', url: '/app/api-gateway', title: 'Unified Gateway' }
  const tabIcon = render(<TabIcon tab={tab} size={16} />)
  const tileIcon = render(<SidebarIcon icon="api_gateway" size={36} />)

  // Compare the decorative glyphs because a chat fallback has the same tab label.
  const tilePath = tileIcon.container.querySelector('svg path')?.getAttribute('d')
  expect(tilePath).toBeTruthy()
  expect(tabIcon.container.querySelector('svg path')).toHaveAttribute('d', tilePath)
})

it('shows the Archive glyph on the Archive tab', () => {
  const tab: Tab = { id: 'archive', type: 'route', url: '/app/archive', title: 'Archive' }
  const { container } = render(<TabIcon tab={tab} size={16} />)
  expect(container.querySelector('svg.lucide-archive')).toBeInTheDocument()
})

it('uses the sidebar glyph for the Mobile tab', () => {
  const tab: Tab = { id: 'phone-remote', type: 'route', url: '/app/phone-remote', title: 'Mobile' }
  const tabIcon = render(<TabIcon tab={tab} size={16} />)
  const sidebarIcon = render(<SidebarIcon icon="phone_remote" size={16} />)

  const sidebarPath = sidebarIcon.container.querySelector('svg path')?.getAttribute('d')
  expect(sidebarPath).toBeTruthy()
  expect(tabIcon.container.querySelector('svg path')).toHaveAttribute('d', sidebarPath)
})

it('uses the settings robot glyph for the Agents tab', () => {
  const tab: Tab = { id: 'local-agents', type: 'route', url: '/app/local-agents?id=codex', title: 'Agents' }
  const { container } = render(<TabIcon tab={tab} size={16} />)

  expect(container.querySelector('svg.lucide-bot')).toBeInTheDocument()
})

it('uses the same unplug glyph for the Extensions Center tab and sidebar entry', () => {
  const tab: Tab = { id: 'ext', type: 'route', url: '/app/marketplace/plugins', title: 'Extensions' }
  const tabIcon = render(<TabIcon tab={tab} size={16} />)
  const sidebarIcon = render(<SidebarIcon icon="marketplace" size={16} />)

  expect(tabIcon.container.querySelector('svg.lucide-unplug')).toBeInTheDocument()
  expect(sidebarIcon.container.querySelector('svg.lucide-unplug')).toBeInTheDocument()
})

it('shows the website favicon and falls back to a globe when it is missing or fails to load', () => {
  vi.stubGlobal('Image', TestImage)
  const tab: Tab = { id: 'browser', type: 'route', url: '/app/browser?url=https://example.com', title: 'Example' }
  const view = render(<TabIcon tab={tab} size={16} />)
  // The decorative icon has no accessible name; the globe glyph is the visual fallback contract.
  const globe = () => view.container.querySelector('svg.lucide-globe')
  expect(globe()).toBeInTheDocument()
  view.rerender(<TabIcon tab={{ ...tab, icon: 'https://example.com/working.ico' }} size={16} />)
  expect(screen.getByRole('presentation')).toHaveAttribute('src', 'https://example.com/working.ico')
  expect(globe()).not.toBeInTheDocument()
  view.rerender(<TabIcon tab={{ ...tab, icon: 'https://example.com/broken.ico' }} size={16} />)
  expect(globe()).toBeInTheDocument()
  expect(screen.queryByRole('presentation')).not.toBeInTheDocument()
  view.rerender(<TabIcon tab={{ ...tab, icon: 'https://another.test/working.png' }} size={16} />)
  expect(screen.getByRole('presentation')).toHaveAttribute('src', 'https://another.test/working.png')
  expect(globe()).not.toBeInTheDocument()
})

it('renders CLI Web UI tabs with a local circular icon at the tab size, without a network image', () => {
  const tab: Tab = {
    id: 'kilo',
    type: 'route',
    url: '/app/mini-app/local-agent-web-kilo',
    title: 'Kilo',
    icon: 'cli:kilo'
  }
  const { container } = render(<TabIcon tab={tab} size={16} />)
  expect(container.querySelector('img')).not.toBeInTheDocument()
  expect(container.querySelector('[data-slot="cli-icon"] svg')).toBeInTheDocument()
  expect(container.querySelector('[data-slot="cli-icon"]')).toHaveStyle({ width: '16px', height: '16px' })
})

it('renders custom local agent tabs with the terminal avatar fallback instead of the route icon', () => {
  const tab: Tab = {
    id: 'custom-local',
    type: 'route',
    url: '/app/agents?sessionId=session-1',
    title: 'Custom Local',
    icon: 'cli:'
  }
  const { container } = render(<TabIcon tab={tab} size={14} />)
  expect(container.querySelector('svg.lucide-terminal')).toBeInTheDocument()
  expect(container.querySelector('svg.lucide-mouse-pointer-click')).not.toBeInTheDocument()
})

// Catches a conversation tab showing a broken image instead of the agent's saved emoji.
it('shows the saved agent emoji when the tab avatar fails to load', () => {
  function AgentTab() {
    const [tabs, setTabs] = useState<Tab[]>([{ id: 'agents', type: 'route', url: '/app/agents', title: 'Agent' }])
    const updateTab = (id: string, updates: Partial<Tab>) =>
      setTabs((prev) => prev.map((tab) => (tab.id === id ? { ...tab, ...updates } : tab)))
    return (
      <TabsContext value={{ tabs, updateTab } as never}>
        <TabIdContext value="agents">
          <AgentTabRuntime
            title="Session"
            emoji="🦊"
            icon="file:///missing-avatar.png"
            preserveVisuals={false}
            activeSessionSource="query"
            onToggleSidebar={vi.fn()}
          />
        </TabIdContext>
        <TabIcon tab={tabs[0]} size={16} />
      </TabsContext>
    )
  }
  render(<AgentTab />)
  fireEvent.error(screen.getByRole('presentation'))
  expect(screen.queryByRole('presentation')).not.toBeInTheDocument()
  expect(screen.getByText('🦊')).toHaveStyle({ fontSize: '16px' })
})
