import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import enUS from '@renderer/i18n/locales/en-us.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import { ipcApi } from '@renderer/ipc'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import { LabsSettings } from '../LabsSettings'
import SettingsPage from '../SettingsPage'

const { isMacTransparentWindowMock, navigateMock, locationMock } = vi.hoisted(() => ({
  isMacTransparentWindowMock: vi.fn(),
  navigateMock: vi.fn(),
  locationMock: { pathname: '/settings/provider' }
}))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn().mockResolvedValue(undefined) } }))

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryUiModule>()),
  MenuDivider: () => <hr data-testid="menu-divider" />,
  MenuList: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title, action }: { title: string; action?: ReactNode }) => (
    <header>
      {title}
      {action}
    </header>
  ),
  SearchInput: (props: {
    value: string
    placeholder?: string
    onChange: (e: { target: { value: string } }) => void
    onKeyDown?: (e: { key: string; preventDefault: () => void }) => void
  }) => (
    <input
      data-testid="settings-search-input"
      value={props.value}
      placeholder={props.placeholder}
      onChange={props.onChange}
      onKeyDown={props.onKeyDown}
    />
  )
}))

vi.mock('@renderer/hooks/useMacTransparentWindow', () => ({
  default: () => isMacTransparentWindowMock()
}))

vi.mock('@tanstack/react-router', () => ({
  Outlet: () => (
    <>
      <a href="https://open.cherryin.ai" target="_blank" rel="noreferrer">
        <span>Provider website</span>
      </a>
      <a href="#provider">Internal settings</a>
    </>
  ),
  useLocation: () => locationMock,
  useNavigate: () => navigateMock,
  useRouter: () => ({ history: { canGoBack: () => false, back: vi.fn() } }),
  useSearch: () => ({})
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'agent.settings.toolsMcp.mcp.tab': 'MCP',
        'deviceConnections.title': '设备互联',
        'local_agents.beta_badge': 'Beta',
        'local_agents.beta_tooltip': zhCN['local_agents.beta_tooltip'],
        'local_agents.title': zhCN['local_agents.title'],
        'selection.name': '划词助手',
        'settings.appearance.title': '外观',
        'settings.voice.title': '语音',
        'settings.channels.title': '频道',
        'settings.dependencies.title': zhCN['settings.dependencies.title'],
        'settings.dependencies.localModels.title': '本地模型',
        'settings.general.common.title': zhCN['settings.general.common.title'],
        'settings.labs.title': zhCN['settings.labs.title'],
        'settings.labs.tab_style': zhCN['settings.labs.tab_style'],
        'settings.labs.tab_style.floating': zhCN['settings.labs.tab_style.floating'],
        'settings.labs.tab_style.connected': zhCN['settings.labs.tab_style.connected'],
        'settings.menuGroups.automation': '效率',
        'settings.menuGroups.builtinTools': zhCN['settings.menuGroups.builtinTools'],
        'settings.menuGroups.capabilities': '扩展',
        'settings.menuGroups.personal': '偏好',
        'settings.menuGroups.quickAccess': '快捷入口',
        'settings.model': '默认模型',
        'settings.computerUse.title': '电脑操作',
        'settings.browser.title': '浏览器',
        'settings.genUi.title': '界面组件',
        'settings.tool.websearch.title': '网络搜索',
        'settings.prompts.title': '提示词',
        'settings.quickAssistant.title': '快捷助手',
        'settings.scheduledTasks.title': '定时任务',
        'settings.screenshot.title': '截图',
        'settings.shortcuts.title': '快捷键',
        'settings.skills.title': '技能',
        'settings.system.title': '系统',
        'settings.tool.file_processing.features.image_to_text.title': 'OCR',
        'settings.tool.file_processing.features.document_to_markdown.title':
          zhCN['settings.tool.file_processing.features.document_to_markdown.title']
      })[key] ?? key
  })
}))

// The page observes its compact toolbar: width > 0 means the narrow layout owns
// the search field, width 0 means the sidebar does
function stubToolbarResizeObserver() {
  const originalResizeObserver = globalThis.ResizeObserver
  const callbacks: ResizeObserverCallback[] = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  return {
    setToolbarWidth: (width: number) =>
      act(() => {
        for (const callback of callbacks) {
          callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver)
        }
      }),
    restore: () => vi.stubGlobal('ResizeObserver', originalResizeObserver)
  }
}

describe('SettingsPage', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    isMacTransparentWindowMock.mockReturnValue(false)
    navigateMock.mockReset()
    locationMock.pathname = '/settings/provider'
    vi.mocked(ipcApi.request).mockClear()
  })

  it('keeps tabs separate by default and saves both choices in Labs', async () => {
    const user = userEvent.setup()
    const key = 'ui.tabs.connected'
    MockUsePreferenceUtils.setPreferenceValue(key, getDefaultValue(key))
    const { rerender } = render(<LabsSettings />)
    const styles = within(screen.getByRole('radiogroup', { name: '标签页样式' }))
    const floating = styles.getByRole('radio', { name: '悬浮式' })
    const connected = styles.getByRole('radio', { name: '一体式' })
    expect(floating).toBeChecked()

    await user.click(connected)
    expect(MockUsePreferenceUtils.getPreferenceValue(key)).toBe(true)
    rerender(<LabsSettings />)
    expect(connected).toBeChecked()

    await user.click(floating)
    expect(MockUsePreferenceUtils.getPreferenceValue(key)).toBe(false)
  })

  it.each(['click', 'auxclick'])(
    'opens settings websites externally on %s even when internal browsing is enabled',
    (type) => {
      MockUsePreferenceUtils.setPreferenceValue('app.browser.open_links_in_browser', true)
      render(<SettingsPage />)
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: type === 'auxclick' ? 1 : 0 })
      fireEvent(screen.getByText('Provider website'), event)
      expect(event.defaultPrevented).toBe(true)
      expect(ipcApi.request).toHaveBeenCalledWith('system.shell.open_external_website', 'https://open.cherryin.ai/')
    }
  )

  it('leaves internal settings navigation and right-click menus alone', () => {
    render(<SettingsPage />)
    const internalClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    fireEvent(screen.getByText('Internal settings'), internalClick)
    const rightClick = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 })
    fireEvent(screen.getByText('Provider website'), rightClick)
    expect(internalClick.defaultPrevented).toBe(false)
    expect(rightClick.defaultPrevented).toBe(false)
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it('mounts the full-width search field from the header icon only on demand', () => {
    // Off the search page: no field in the DOM, just the quiet header icon
    render(<SettingsPage />)
    expect(screen.queryByTestId('settings-search-input')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.search.placeholder' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'settings.search.placeholder' }))
    expect(screen.getByTestId('settings-search-input')).toBeInTheDocument()

    // Empty-field Escape reports collapse; the page unmounts the field again
    fireEvent.keyDown(screen.getByTestId('settings-search-input'), { key: 'Escape' })
    expect(screen.queryByTestId('settings-search-input')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.search.placeholder' })).toBeInTheDocument()
  })

  it('closes compact navigation on Escape and after choosing a section', async () => {
    const user = userEvent.setup()
    render(<SettingsPage />)
    const toggle = screen.getByRole('button', { name: 'title.settings' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard('{Escape}')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: '实验室' }))
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/labs' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps an uncommitted search draft when the width breakpoint moves the search box', async () => {
    vi.useFakeTimers()
    const { setToolbarWidth, restore } = stubToolbarResizeObserver()

    try {
      render(<SettingsPage />)
      setToolbarWidth(480)
      fireEvent.click(screen.getByRole('button', { name: 'settings.search.placeholder' }))
      const input = screen.getByTestId<HTMLInputElement>('settings-search-input')
      fireEvent.change(input, { target: { value: 'Tab style' } })
      expect(input.value).toBe('Tab style')

      // Widen past the breakpoint before the 150 ms debounce commits
      setToolbarWidth(0)

      expect(screen.getByTestId<HTMLInputElement>('settings-search-input').value).toBe('Tab style')
      await act(() => vi.advanceTimersByTimeAsync(250))
      expect(navigateMock).toHaveBeenCalledWith(
        expect.objectContaining({ to: '/settings/search', search: { q: 'Tab style' } })
      )
    } finally {
      restore()
      vi.useRealTimers()
    }
  })

  it('starts the next search session empty after a collapse, not from the kept draft', () => {
    vi.useFakeTimers()
    const { setToolbarWidth, restore } = stubToolbarResizeObserver()

    try {
      locationMock.pathname = '/settings/search'
      const view = render(<SettingsPage />)
      setToolbarWidth(480)
      fireEvent.change(screen.getByTestId('settings-search-input'), { target: { value: 'Tab style' } })

      // Leaving the search page collapses the box — the next session must not
      // resurrect the draft the breakpoint handoff kept alive
      locationMock.pathname = '/settings/general'
      view.rerender(<SettingsPage />)
      expect(screen.queryByTestId('settings-search-input')).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'settings.search.placeholder' }))
      expect(screen.getByTestId<HTMLInputElement>('settings-search-input').value).toBe('')
    } finally {
      restore()
      vi.useRealTimers()
    }
  })

  it('opens General, local model settings and Labs', () => {
    render(<SettingsPage />)

    const generalItem = screen.getByRole('button', { name: '通用' })
    const localModelsItem = screen.getByRole('button', { name: '本地模型' })

    fireEvent.click(generalItem)
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/general' })
    fireEvent.click(localModelsItem)
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/local-models' })
    fireEvent.click(screen.getByRole('button', { name: '实验室' }))
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/labs' })
  })

  it('exposes device connections as its own settings destination without developer mode', () => {
    MockUsePreferenceUtils.setPreferenceValue('app.developer_mode.enabled', false)
    render(<SettingsPage />)

    const deviceConnectionsItem = screen.getByRole('button', { name: '设备互联' })
    fireEvent.click(deviceConnectionsItem)

    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/device-connections' })
  })

  it('exposes Voice as a searchable personal settings destination', () => {
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: '语音' }))

    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/voice' })
  })

  it('omits removed capability entries and opens built-in prompt management', () => {
    render(<SettingsPage />)

    expect(screen.queryByText('扩展', { exact: true })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '技能' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'MCP' })).not.toBeInTheDocument()

    const builtinToolsItem = screen.getByRole('button', { name: '工具' })
    fireEvent.click(builtinToolsItem)
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/prompts' })
  })

  it('opens tool settings from the secondary menu', () => {
    locationMock.pathname = '/settings/browser'
    render(<SettingsPage />)
    const menu = within(screen.getByRole('navigation', { name: '工具' }))
    const destinations = [
      ['提示词', '/settings/prompts'],
      ['电脑操作', '/settings/computer-use'],
      ['浏览器', '/settings/browser'],
      ['界面组件', '/settings/gen-ui'],
      ['网络搜索', '/settings/websearch'],
      ['文档解析', '/settings/file-processing'],
      ['OCR', '/settings/ocr'],
      ['本地工具', '/settings/dependencies']
    ]
    expect(menu.getAllByRole('button').map((button) => button.textContent)).toEqual(
      destinations.map(([label]) => label)
    )
    for (const [label, route] of destinations) {
      fireEvent.click(menu.getByRole('button', { name: label }))
      expect(navigateMock).toHaveBeenLastCalledWith({ to: route })
    }
    expect(menu.queryByRole('button', { name: 'MCP' })).not.toBeInTheDocument()
    expect(menu.queryByRole('button', { name: '技能' })).not.toBeInTheDocument()
  })

  it('updates the secondary selection on direct navigation and removes it on other settings pages', () => {
    locationMock.pathname = '/settings/browser'
    const { rerender } = render(<SettingsPage />)
    const selectedItem = () => within(screen.getByRole('navigation', { name: '工具' }))
    expect(selectedItem().getByRole('button', { name: '浏览器' })).toHaveAttribute('data-active', 'true')
    expect(screen.getByRole('button', { name: '工具' })).toHaveAttribute('data-active', 'true')

    locationMock.pathname = '/settings/dependencies'
    rerender(<SettingsPage />)
    expect(selectedItem().getByRole('button', { name: '浏览器' })).not.toHaveAttribute('data-active')
    expect(selectedItem().getByRole('button', { name: '本地工具' })).toHaveAttribute('data-active', 'true')

    locationMock.pathname = '/settings/data'
    rerender(<SettingsPage />)
    expect(screen.queryByRole('navigation', { name: '工具' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '工具' })).not.toHaveAttribute('data-active')
  })

  it('uses the current English Agents menu name in the Beta tooltip', () => {
    expect(enUS['local_agents.beta_tooltip']).toContain(enUS['local_agents.title'])
    expect(enUS['local_agents.beta_tooltip']).not.toMatch(/agent services/i)
  })

  it('shows the current Agents name on Beta hover before and after reopening settings and navigates on click', () => {
    vi.useFakeTimers()
    try {
      const hoverAgentsBadge = () => {
        const item = screen.getByRole('button', { name: '智能体' })
        const badge = within(item).getByText('Beta')
        expect(badge).toBeInTheDocument()
        fireEvent.pointerMove(badge)
        act(() => {
          vi.advanceTimersByTime(800)
        })
        const tooltip = screen.getByRole('tooltip')
        expect(tooltip).toHaveTextContent(zhCN['local_agents.beta_tooltip'])
        expect(tooltip).toHaveTextContent(zhCN['local_agents.title'])
        expect(tooltip).not.toHaveTextContent('智能体服务')
        return item
      }

      const { unmount } = render(<SettingsPage />)
      fireEvent.click(hoverAgentsBadge())
      expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/local-agents' })

      unmount()
      locationMock.pathname = '/settings/local-agents'
      render(<SettingsPage />)
      hoverAgentsBadge()
    } finally {
      vi.useRealTimers()
    }
  })
})
