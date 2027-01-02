// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { mockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { preferenceService } from '@data/PreferenceService'
import { extensionsNavGuide } from '@renderer/components/extensions/extensionsNavGuide'
import { MandatoryGateProvider } from '@renderer/components/MandatoryGateProvider'
import { OnboardingGuideHost } from '@renderer/components/onboarding'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

import { getPromptsNavGuidePlacement, promptsNavGuide } from '../promptsNavGuide'

vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: vi.fn()
}))

const TARGET_RECT = {
  x: 10,
  y: 640,
  width: 36,
  height: 36,
  top: 640,
  left: 10,
  right: 46,
  bottom: 676,
  toJSON: () => ({})
} as DOMRect

function createAccountTarget({
  mode = 'sidebar',
  onClick = vi.fn()
}: {
  mode?: 'sidebar' | 'tabs'
  onClick?: () => void
} = {}): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('data-navigation-account', mode)
  button.setAttribute('data-onboarding-target', 'prompts-nav')
  button.textContent = 'Account'
  button.getBoundingClientRect = () => TARGET_RECT
  button.addEventListener('click', onClick)
  document.body.appendChild(button)
  return button
}

function createExtensionsTarget(): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('data-ui', 'sidebar.extensions part:menu-item')
  button.textContent = 'Extensions'
  button.getBoundingClientRect = () => ({
    x: 8,
    y: 260,
    width: 154,
    height: 36,
    top: 260,
    left: 8,
    right: 162,
    bottom: 296,
    toJSON: () => ({})
  })
  document.body.appendChild(button)
  return button
}

function setupPersistedState({
  prompts = [],
  skills = []
}: {
  prompts?: Array<Record<string, unknown>>
  skills?: Array<Record<string, unknown>>
} = {}) {
  vi.mocked(dataApiService.get).mockImplementation(async (path: string) => {
    if (path === '/prompts') return prompts as never
    if (path === '/mcp-servers') return { items: [] } as never
    if (path === '/skills') return skills as never
    return undefined as never
  })
  vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
    if (route === 'plugin.catalog') return []
    return undefined
  })
  vi.mocked(preferenceService.get).mockImplementation(async (key: string) => {
    if (key === 'ui.marketplace.skill_sources') return [] as never
    return null
  })
}

const SAMPLE_PROMPT = {
  id: 'prompt-1',
  title: 'Code Review',
  content: 'Review this diff',
  visibility: 'global'
}

describe('promptsNavGuide', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    vi.mocked(openSettingsTab).mockReset()
    await i18next.changeLanguage('en-us')
    MockUseCacheUtils.resetMocks()
    MockDataApiUtils.resetMocks()
    mockPreferenceService._resetMockState()
    document.body.innerHTML = ''
    MockUseCacheUtils.setPersistCacheValue('ui.prompts.nav_guide_seen', false)
    MockUseCacheUtils.setPersistCacheValue('ui.extensions.nav_guide_seen', false)
  })

  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
  })

  it('shows spotlight cutout and single guide card for upgraded user with persisted prompts', async () => {
    createAccountTarget()
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(false)
      expect(screen.getByText('Find Prompts in Settings')).toBeVisible()
    })
    expect(screen.getByText('Open Settings → Tools → Prompts from here to manage your prompts.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Open Prompts' })).toBeVisible()

    const cutout = screen.getByTestId('prompts-nav-guide-cutout')
    expect(cutout).toHaveClass('pointer-events-none', 'rounded-full')
    expect(cutout).toHaveStyle({
      left: '6px',
      top: '636px',
      width: '44px',
      height: '44px'
    })
  })

  it('opens /settings/prompts once, marks seen, and stays gone on remount when clicking action button', async () => {
    const user = userEvent.setup()
    createAccountTarget()
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await user.click(await screen.findByRole('button', { name: 'Open Prompts' }))

    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/prompts')
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
  })

  it('dismisses on target click without blocking target handler or opening settings', async () => {
    const user = userEvent.setup()
    const onTargetClick = vi.fn()
    const target = createAccountTarget({ onClick: onTargetClick })
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await screen.findByText('Find Prompts in Settings')
    await user.click(target)

    expect(onTargetClick).toHaveBeenCalledOnce()
    expect(openSettingsTab).not.toHaveBeenCalled()
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
  })

  it('dismisses on outside click without blocking outside handler or opening settings', async () => {
    const user = userEvent.setup()
    createAccountTarget()
    const outsideButton = document.createElement('button')
    outsideButton.type = 'button'
    outsideButton.textContent = 'Outside'
    const onOutsideClick = vi.fn()
    outsideButton.addEventListener('click', onOutsideClick)
    document.body.appendChild(outsideButton)
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await screen.findByText('Find Prompts in Settings')
    await user.click(outsideButton)

    expect(onOutsideClick).toHaveBeenCalledOnce()
    expect(openSettingsTab).not.toHaveBeenCalled()
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
  })

  it('dismisses on Escape without opening settings and stays gone on remount', async () => {
    const user = userEvent.setup()
    createAccountTarget()
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await screen.findByText('Find Prompts in Settings')
    await user.keyboard('{Escape}')

    expect(openSettingsTab).not.toHaveBeenCalled()
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
  })

  it('stays hidden for a fresh install with no prompts and remains hidden after prompts are added later', async () => {
    createAccountTarget()
    setupPersistedState({ prompts: [] })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(true)
    })
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(screen.queryByTestId('prompts-nav-guide-cutout')).not.toBeInTheDocument()

    unmount()
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(vi.mocked(dataApiService.get)).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
  })

  it('leaves seen untouched when /prompts query fails or returns a non-array payload', async () => {
    createAccountTarget()
    vi.mocked(dataApiService.get).mockRejectedValueOnce(new Error('db not ready'))

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(vi.mocked(dataApiService.get)).toHaveBeenCalledWith('/prompts')
    })
    await Promise.resolve()
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(false)
    unmount()

    vi.mocked(dataApiService.get).mockResolvedValueOnce({ items: [SAMPLE_PROMPT] })
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(vi.mocked(dataApiService.get)).toHaveBeenCalledTimes(2)
    })
    await Promise.resolve()
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(false)
  })

  it('does not probe or mark seen while target is unmounted, then appears once target mounts', async () => {
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    expect(vi.mocked(dataApiService.get)).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.prompts.nav_guide_seen')).toBe(false)

    createAccountTarget()

    expect(await screen.findByText('Find Prompts in Settings')).toBeVisible()
  })

  it('defers behind a mandatory gate and open dialogs until both clear', async () => {
    createAccountTarget()
    setupPersistedState({ prompts: [SAMPLE_PROMPT] })

    const openDialog = document.createElement('div')
    openDialog.setAttribute('role', 'dialog')
    openDialog.setAttribute('data-state', 'open')
    document.body.appendChild(openDialog)

    const view = render(
      <MandatoryGateProvider open>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(vi.mocked(dataApiService.get)).toHaveBeenCalledWith('/prompts')
    })
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()

    view.rerender(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()

    openDialog.remove()
    expect(await screen.findByText('Find Prompts in Settings')).toBeVisible()
  })

  it('queues after extensionsNavGuide without stacking when both are eligible', async () => {
    const user = userEvent.setup()
    createExtensionsTarget()
    createAccountTarget()
    setupPersistedState({
      prompts: [SAMPLE_PROMPT],
      skills: [{ id: 'skill-1', name: 'my-skill', source: 'local' }]
    })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[promptsNavGuide, extensionsNavGuide]} />
      </MandatoryGateProvider>
    )

    expect(await screen.findByText('MCP, Skills & Plugins moved here')).toBeVisible()
    expect(screen.queryByText('Find Prompts in Settings')).not.toBeInTheDocument()
    expect(screen.getByTestId('extensions-nav-guide-cutout')).toBeInTheDocument()
    expect(screen.queryByTestId('prompts-nav-guide-cutout')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Got it' }))

    expect(await screen.findByText('Find Prompts in Settings')).toBeVisible()
    expect(screen.getByTestId('prompts-nav-guide-cutout')).toBeInTheDocument()
  })

  it('computes placement for sidebar mode and tabs mode on macOS vs non-macOS', () => {
    const sidebarTarget = createAccountTarget({ mode: 'sidebar' })
    const tabsTarget = createAccountTarget({ mode: 'tabs' })

    expect(getPromptsNavGuidePlacement(sidebarTarget, true)).toEqual({
      side: 'top',
      align: 'start',
      sideOffset: 12,
      cutoutPadding: 4,
      cutoutRadiusClassName: 'rounded-full'
    })
    expect(getPromptsNavGuidePlacement(tabsTarget, true)).toEqual({
      side: 'bottom',
      align: 'end',
      sideOffset: 12,
      cutoutPadding: 4,
      cutoutRadiusClassName: 'rounded-full'
    })
    expect(getPromptsNavGuidePlacement(tabsTarget, false)).toEqual({
      side: 'bottom',
      align: 'start',
      sideOffset: 12,
      cutoutPadding: 4,
      cutoutRadiusClassName: 'rounded-full'
    })
  })
})
