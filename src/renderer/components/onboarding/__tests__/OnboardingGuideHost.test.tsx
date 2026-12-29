// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MandatoryGateProvider } from '@renderer/components/MandatoryGateProvider'

import { OnboardingGuideHost } from '../OnboardingGuideHost'
import { SpotlightCoachmark } from '../SpotlightCoachmark'
import type { SpotlightOnboardingGuide } from '../types'

vi.unmock('@cherrystudio/ui')
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const PRIMARY_RECT = {
  x: 10,
  y: 240,
  width: 150,
  height: 36,
  top: 240,
  left: 10,
  right: 160,
  bottom: 276,
  toJSON: () => ({})
} as DOMRect

const SECONDARY_RECT = {
  x: 24,
  y: 500,
  width: 120,
  height: 32,
  top: 500,
  left: 24,
  right: 144,
  bottom: 532,
  toJSON: () => ({})
} as DOMRect

function createTarget({
  uiAttr,
  label,
  rect = PRIMARY_RECT,
  onClick = vi.fn(),
  parent = document.body
}: {
  uiAttr: string
  label: string
  rect?: DOMRect
  onClick?: () => void
  parent?: HTMLElement
}): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('data-ui', uiAttr)
  button.textContent = label
  button.getBoundingClientRect = () => rect
  button.addEventListener('click', onClick)
  parent.appendChild(button)
  return button
}

function makeGuide(overrides: Partial<SpotlightOnboardingGuide> = {}): SpotlightOnboardingGuide {
  return {
    id: 'primary',
    seenKey: 'ui.extensions.nav_guide_seen',
    targetSelector: '[data-ui~="test.primary"]',
    titleKey: 'guide.primary.title',
    descriptionKey: 'guide.primary.description',
    actionKey: 'guide.primary.action',
    ...overrides
  }
}

describe('OnboardingGuideHost', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    MockUseCacheUtils.resetMocks()
    document.body.innerHTML = ''
    MockUseCacheUtils.setPersistCacheValue('ui.extensions.nav_guide_seen', false)
    MockUseCacheUtils.setPersistCacheValue('ui.cherry_cloud.subscribe_prompt_seen', false)
  })

  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
  })

  it('follows a project becoming available on an already mounted overview button', async () => {
    const target = createTarget({ uiAttr: 'test.overview', label: 'Overview' })
    const guide = makeGuide({ targetSelector: '[data-onboarding-target="agent-project-overview"]' })
    render(<OnboardingGuideHost guides={[guide]} />)
    expect(screen.queryByText(guide.titleKey)).not.toBeInTheDocument()

    target.setAttribute('data-onboarding-target', 'agent-project-overview')
    expect(await screen.findByText(guide.titleKey)).toBeVisible()
    target.removeAttribute('data-onboarding-target')
    await waitFor(() => expect(screen.queryByText(guide.titleKey)).not.toBeInTheDocument())
    expect(MockUseCacheUtils.getPersistCacheValue(guide.seenKey)).toBe(false)
  })

  it('arbitrates by priority without stacking and advances sequentially after dismissal', async () => {
    const user = userEvent.setup()
    createTarget({ uiAttr: 'test.primary', label: 'Primary', rect: PRIMARY_RECT })
    createTarget({ uiAttr: 'test.secondary', label: 'Secondary', rect: SECONDARY_RECT })

    const lowPriorityFirst = makeGuide({
      id: 'low-priority',
      priority: 1,
      seenKey: 'ui.extensions.nav_guide_seen',
      targetSelector: '[data-ui~="test.primary"]',
      titleKey: 'guide.low.title',
      descriptionKey: 'guide.low.description',
      actionKey: 'guide.low.action',
      cutoutTestId: 'cutout-low'
    })
    const highPrioritySecond = makeGuide({
      id: 'high-priority',
      priority: 10,
      seenKey: 'ui.cherry_cloud.subscribe_prompt_seen',
      targetSelector: '[data-ui~="test.secondary"]',
      titleKey: 'guide.high.title',
      descriptionKey: 'guide.high.description',
      actionKey: 'guide.high.action',
      cutoutTestId: 'cutout-high'
    })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[lowPriorityFirst, highPrioritySecond]} />
      </MandatoryGateProvider>
    )

    expect(await screen.findByText('guide.high.title')).toBeVisible()
    expect(screen.queryByText('guide.low.title')).not.toBeInTheDocument()
    expect(screen.getByTestId('cutout-high')).toBeInTheDocument()
    expect(screen.queryByTestId('cutout-low')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'guide.high.action' }))

    expect(MockUseCacheUtils.getPersistCacheValue('ui.cherry_cloud.subscribe_prompt_seen')).toBe(true)
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(false)

    expect(await screen.findByText('guide.low.title')).toBeVisible()
    expect(screen.queryByText('guide.high.title')).not.toBeInTheDocument()
    expect(screen.getByTestId('cutout-low')).toBeInTheDocument()
  })

  it('dismisses via action button and stays gone on remount', async () => {
    const user = userEvent.setup()
    createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const guide = makeGuide()

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )

    await user.click(await screen.findByRole('button', { name: 'guide.primary.action' }))

    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
  })

  it('dismisses when clicking the spotlighted target while letting the target handler run', async () => {
    const user = userEvent.setup()
    const onTargetClick = vi.fn()
    const target = createTarget({ uiAttr: 'test.primary', label: 'Primary', onClick: onTargetClick })
    const guide = makeGuide()

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )

    await screen.findByText('guide.primary.title')
    await user.click(target)

    expect(onTargetClick).toHaveBeenCalledOnce()
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
  })

  it('dismisses on outside click while letting the clicked element handle the event', async () => {
    const user = userEvent.setup()
    createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const outsideButton = document.createElement('button')
    outsideButton.type = 'button'
    outsideButton.textContent = 'Outside'
    const onOutsideClick = vi.fn()
    outsideButton.addEventListener('click', onOutsideClick)
    document.body.appendChild(outsideButton)

    const guide = makeGuide()

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )

    await screen.findByText('guide.primary.title')
    await user.click(outsideButton)

    expect(onOutsideClick).toHaveBeenCalledOnce()
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
  })

  it('dismisses on Escape and stays gone on remount', async () => {
    const user = userEvent.setup()
    createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const guide = makeGuide()

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )

    await screen.findByText('guide.primary.title')
    await user.keyboard('{Escape}')

    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
  })

  it('stays visible on programmatic outside focus, then dismisses on real click', async () => {
    const user = userEvent.setup()
    createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const editor = document.createElement('div')
    editor.tabIndex = 0
    editor.textContent = 'Composer editor'
    document.body.appendChild(editor)

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[makeGuide()]} />
      </MandatoryGateProvider>
    )

    expect(await screen.findByText('guide.primary.title')).toBeVisible()

    act(() => {
      editor.focus()
    })
    await Promise.resolve()

    expect(screen.getByText('guide.primary.title')).toBeVisible()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(false)

    await user.click(editor)
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)
  })

  it('defers behind a mandatory gate and open dialogs while ignoring closed or hidden dialogs', async () => {
    createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const checkEligibility = vi.fn(async () => 'eligible' as const)

    const closedDialog = document.createElement('div')
    closedDialog.setAttribute('role', 'dialog')
    closedDialog.setAttribute('data-state', 'closed')
    document.body.appendChild(closedDialog)

    const hiddenDialog = document.createElement('div')
    hiddenDialog.setAttribute('role', 'dialog')
    hiddenDialog.setAttribute('hidden', '')
    document.body.appendChild(hiddenDialog)

    const openDialog = document.createElement('div')
    openDialog.setAttribute('role', 'dialog')
    openDialog.setAttribute('data-state', 'open')
    document.body.appendChild(openDialog)

    const view = render(
      <MandatoryGateProvider open>
        <OnboardingGuideHost guides={[makeGuide({ checkEligibility })]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(checkEligibility).toHaveBeenCalledOnce()
    })
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()

    view.rerender(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[makeGuide({ checkEligibility })]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()

    openDialog.remove()

    expect(await screen.findByText('guide.primary.title')).toBeVisible()
  })

  it('ignores hidden targets and only anchors once a visible target exists', async () => {
    const checkEligibility = vi.fn(async () => 'eligible' as const)
    const hiddenWrapper = document.createElement('div')
    hiddenWrapper.style.display = 'none'
    document.body.appendChild(hiddenWrapper)
    createTarget({
      uiAttr: 'test.primary',
      label: 'Hidden Primary',
      rect: PRIMARY_RECT,
      parent: hiddenWrapper
    })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[makeGuide({ checkEligibility })]} />
      </MandatoryGateProvider>
    )

    expect(checkEligibility).not.toHaveBeenCalled()
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()

    createTarget({
      uiAttr: 'test.primary',
      label: 'Visible Primary',
      rect: SECONDARY_RECT
    })

    expect(await screen.findByText('guide.primary.title')).toBeVisible()
    expect(checkEligibility).toHaveBeenCalledOnce()
    expect(screen.getByTestId('onboarding-guide-cutout-primary')).toHaveStyle({
      left: '20px',
      top: '496px',
      width: '128px',
      height: '40px'
    })
  })

  it('marks seen permanently on ineligible result and leaves seen untouched on retry or rejection', async () => {
    createTarget({ uiAttr: 'test.primary', label: 'Primary' })

    const ineligibleGuide = makeGuide({
      id: 'ineligible-guide',
      seenKey: 'ui.extensions.nav_guide_seen',
      checkEligibility: async () => 'ineligible'
    })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[ineligibleGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)
    })
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    unmount()

    MockUseCacheUtils.setPersistCacheValue('ui.cherry_cloud.subscribe_prompt_seen', false)
    const retryGuide = makeGuide({
      id: 'retry-guide',
      seenKey: 'ui.cherry_cloud.subscribe_prompt_seen',
      checkEligibility: vi.fn(async () => 'retry' as const)
    })

    const retryView = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[retryGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(retryGuide.checkEligibility).toHaveBeenCalledOnce()
    })
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.cherry_cloud.subscribe_prompt_seen')).toBe(false)
    retryView.unmount()

    const failingGuide = makeGuide({
      id: 'failing-guide',
      seenKey: 'ui.cherry_cloud.subscribe_prompt_seen',
      checkEligibility: vi.fn(async () => {
        throw new Error('transient error')
      })
    })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[failingGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(failingGuide.checkEligibility).toHaveBeenCalledOnce()
    })
    await Promise.resolve()
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.cherry_cloud.subscribe_prompt_seen')).toBe(false)
  })

  it('skips probing and rendering when seen is already persisted', () => {
    MockUseCacheUtils.setPersistCacheValue('ui.extensions.nav_guide_seen', true)
    createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const checkEligibility = vi.fn(async () => 'eligible' as const)

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[makeGuide({ checkEligibility })]} />
      </MandatoryGateProvider>
    )

    expect(checkEligibility).not.toHaveBeenCalled()
    expect(screen.queryByText('guide.primary.title')).not.toBeInTheDocument()
  })

  it('runs onAction only once when parent rerenders with a new callback identity', async () => {
    const user = userEvent.setup()
    const target = createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const firstAction = vi.fn()
    const secondAction = vi.fn()
    const onDismiss = vi.fn()

    const view = render(
      <SpotlightCoachmark
        guideId="single-fire"
        target={target}
        title="Title"
        description="Description"
        actionLabel="Go"
        onDismiss={onDismiss}
        onAction={firstAction}
      />
    )

    const button = await screen.findByRole('button', { name: 'Go' })
    await user.click(button)
    view.rerender(
      <SpotlightCoachmark
        guideId="single-fire"
        target={target}
        title="Title"
        description="Description"
        actionLabel="Go"
        onDismiss={onDismiss}
        onAction={secondAction}
      />
    )
    await user.click(button)

    expect(firstAction).toHaveBeenCalledOnce()
    expect(secondAction).not.toHaveBeenCalled()
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('resolves placement function from the mounted target element', async () => {
    const target = createTarget({ uiAttr: 'test.primary', label: 'Primary', rect: PRIMARY_RECT })
    target.setAttribute('data-placement-variant', 'round')
    const placementResolver = vi.fn((el: HTMLElement) => ({
      side: 'top' as const,
      align: 'end' as const,
      cutoutPadding: el.getAttribute('data-placement-variant') === 'round' ? 6 : 2,
      cutoutRadiusClassName: 'rounded-full'
    }))

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[makeGuide({ placement: placementResolver })]} />
      </MandatoryGateProvider>
    )

    const cutout = await screen.findByTestId('onboarding-guide-cutout-primary')
    expect(placementResolver).toHaveBeenCalledWith(target)
    expect(cutout).toHaveClass('rounded-full')
    expect(cutout).toHaveStyle({
      left: '4px',
      top: '234px',
      width: '162px',
      height: '48px'
    })
  })

  it('does not invoke onAction when dismissed via Escape, outside click, or target click', async () => {
    const user = userEvent.setup()
    const target = createTarget({ uiAttr: 'test.primary', label: 'Primary' })
    const outsideButton = document.createElement('button')
    outsideButton.type = 'button'
    outsideButton.textContent = 'Outside'
    document.body.appendChild(outsideButton)

    const onAction = vi.fn()
    const guide = makeGuide({ onAction })

    const escapeView = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )
    await screen.findByText('guide.primary.title')
    await user.keyboard('{Escape}')
    escapeView.unmount()

    MockUseCacheUtils.setPersistCacheValue('ui.extensions.nav_guide_seen', false)
    const outsideView = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )
    await screen.findByText('guide.primary.title')
    await user.click(outsideButton)
    outsideView.unmount()

    MockUseCacheUtils.setPersistCacheValue('ui.extensions.nav_guide_seen', false)
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[guide]} />
      </MandatoryGateProvider>
    )
    await screen.findByText('guide.primary.title')
    await user.click(target)

    expect(onAction).not.toHaveBeenCalled()
  })
})
