import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { Kbd } from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import type { ExternalOpenTarget } from '@shared/types/externalApp'

const mocks = vi.hoisted(() => ({
  openTarget: vi.fn(),
  usePreferredExternalOpenTarget: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/hooks/useExternalOpenTargets', () => ({
  usePreferredExternalOpenTarget: mocks.usePreferredExternalOpenTarget
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      if (key === 'common.open_in') return `Open in ${values?.name}`
      if (key === 'files.error.open_path') return `Failed to open ${values?.path}`
      if (key === 'agent.preview_pane.default_app') return 'Default app'
      if (key === 'common.more') return 'More'
      if (key.startsWith('agent.session.file_manager.')) return 'File manager'
      return key
    }
  })
}))

import { OpenTargetButton } from '../OpenTargetButton'

const selectedTarget: ExternalOpenTarget = {
  id: 'known:vscode',
  name: 'Visual Studio Code',
  kind: 'application'
}

const fileManagerTarget: ExternalOpenTarget = {
  id: 'file_manager',
  kind: 'file_manager'
}

describe('OpenTargetButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.openTarget.mockResolvedValue(undefined)
    mocks.usePreferredExternalOpenTarget.mockReturnValue({
      targets: [selectedTarget],
      selectedTarget,
      openTarget: mocks.openTarget
    })
  })

  it('opens the selected target from the primary button', async () => {
    const user = userEvent.setup()
    render(<OpenTargetButton targetPath="/tmp/README.md" pathKind="file" />)

    await user.click(screen.getByRole('button', { name: 'Open in Visual Studio Code' }))

    expect(mocks.openTarget).toHaveBeenCalledWith(selectedTarget)
  })

  it('names a single-target workspace button by its visible label and describes the selected app', async () => {
    const user = userEvent.setup()
    render(<OpenTargetButton targetPath="/tmp/My Workspace" pathKind="directory" primaryContent="My Workspace" />)

    const button = screen.getByRole('button', { name: 'My Workspace' })
    await user.hover(button)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Open in Visual Studio Code')
    expect(button).toHaveAccessibleDescription('Open in Visual Studio Code')
    expect(button).toHaveAccessibleName('My Workspace')
    await user.click(button)

    expect(mocks.openTarget).toHaveBeenCalledWith(selectedTarget)
  })

  it('keeps a custom workspace trigger as the primary action with a separate target menu', async () => {
    const user = userEvent.setup()
    mocks.usePreferredExternalOpenTarget.mockReturnValue({
      targets: [fileManagerTarget, selectedTarget],
      selectedTarget,
      openTarget: mocks.openTarget
    })
    render(<OpenTargetButton targetPath="/tmp/My Workspace" pathKind="directory" primaryContent="My Workspace" />)

    await user.click(screen.getByRole('button', { name: 'My Workspace' }))

    expect(mocks.openTarget).toHaveBeenCalledWith(selectedTarget)

    await user.click(screen.getByRole('button', { name: 'More' }))
    await user.click(screen.getByRole('menuitem', { name: /File manager/ }))

    expect(mocks.openTarget).toHaveBeenLastCalledWith(fileManagerTarget)
  })

  it('navigates workspace targets by keyboard and returns focus when dismissed', async () => {
    const user = userEvent.setup()
    mocks.usePreferredExternalOpenTarget.mockReturnValue({
      targets: [fileManagerTarget, selectedTarget],
      selectedTarget,
      openTarget: mocks.openTarget
    })
    render(<OpenTargetButton targetPath="/tmp/My Workspace" pathKind="directory" primaryContent="My Workspace" />)

    const trigger = screen.getByRole('button', { name: 'More' })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    const menu = screen.getByRole('menu')
    const fileManager = within(menu).getByRole('menuitem', { name: /File manager/ })
    const editor = within(menu).getByRole('menuitem', { name: /Visual Studio Code/ })
    expect(fileManager).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(editor).toHaveFocus()
    await user.keyboard('{Home}')
    expect(fileManager).toHaveFocus()
    await user.keyboard('{End}')
    expect(editor).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())

    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith(selectedTarget)
  })

  it.each([1, 2])(
    'describes a workspace warning without replacing the name with %i available targets',
    async (count) => {
      const user = userEvent.setup()
      mocks.usePreferredExternalOpenTarget.mockReturnValue({
        targets: [selectedTarget, fileManagerTarget].slice(0, count),
        selectedTarget,
        openTarget: mocks.openTarget
      })
      render(
        <OpenTargetButton
          targetPath="/tmp/My Workspace"
          pathKind="directory"
          primaryContent={<span>My Workspace</span>}
          tooltip="Workspace directory is unavailable"
        />
      )

      const button = screen.getByRole('button', { name: 'My Workspace' })
      await user.hover(button)

      expect(await screen.findByRole('tooltip')).toHaveTextContent('Workspace directory is unavailable')
      expect(button).toHaveAccessibleDescription('Workspace directory is unavailable')
      expect(button).toHaveAccessibleName('My Workspace')
    }
  )

  it('reports a launch failure', async () => {
    const user = userEvent.setup()
    mocks.openTarget.mockRejectedValue(new Error('launch failed'))
    render(<OpenTargetButton targetPath="/tmp/README.md" pathKind="file" />)

    await user.click(screen.getByRole('button', { name: 'Open in Visual Studio Code' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to open /tmp/README.md: launch failed'))
  })

  it('preserves the trailing period in the workspace open failure', async () => {
    const user = userEvent.setup()
    const workspacePath = '/tmp/project-folder.'
    const reason = `Refusing to open an unavailable path: ${workspacePath}`
    mocks.openTarget.mockRejectedValueOnce(new Error(reason))
    mocks.usePreferredExternalOpenTarget.mockReturnValue({
      targets: [fileManagerTarget, selectedTarget],
      selectedTarget: fileManagerTarget,
      openTarget: mocks.openTarget
    })
    render(<OpenTargetButton targetPath={workspacePath} pathKind="directory" menuAction="select" />)

    await user.click(screen.getByRole('button', { name: 'Open in File manager' }))

    expect(toast.error).toHaveBeenCalledWith(`Failed to open ${workspacePath}: ${reason}`)
  })

  it('awaits beforeOpen before opening the selected target', async () => {
    const user = userEvent.setup()
    const order: string[] = []
    let resolveBeforeOpen!: (value: boolean) => void
    const beforeOpen = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          order.push('beforeOpen:start')
          resolveBeforeOpen = resolve
        })
    )
    mocks.openTarget.mockImplementation(async () => {
      order.push('openTarget')
    })

    render(<OpenTargetButton targetPath="/tmp/system-ws" pathKind="directory" beforeOpen={beforeOpen} />)
    await user.click(screen.getByRole('button', { name: 'Open in Visual Studio Code' }))

    expect(beforeOpen).toHaveBeenCalledTimes(1)
    expect(mocks.openTarget).not.toHaveBeenCalled()

    resolveBeforeOpen(true)
    await waitFor(() => expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith(selectedTarget))
    expect(order).toEqual(['beforeOpen:start', 'openTarget'])
  })

  it('aborts opening without an error toast when beforeOpen returns false', async () => {
    const user = userEvent.setup()
    const beforeOpen = vi.fn().mockResolvedValue(false)

    render(<OpenTargetButton targetPath="/tmp/system-ws" pathKind="directory" beforeOpen={beforeOpen} />)
    await user.click(screen.getByRole('button', { name: 'Open in Visual Studio Code' }))

    await waitFor(() => expect(beforeOpen).toHaveBeenCalledTimes(1))
    expect(mocks.openTarget).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })
})

// Selection is a preference change; only the separate primary action launches the selected app.
it('selects a default without launching and uses it for the next primary action', async () => {
  vi.clearAllMocks()
  mocks.openTarget.mockResolvedValue(undefined)
  const user = userEvent.setup()
  let current = selectedTarget
  mocks.usePreferredExternalOpenTarget.mockImplementation(() => ({
    targets: [fileManagerTarget, selectedTarget],
    selectedTarget: current,
    openTarget: mocks.openTarget,
    selectTarget: (target: ExternalOpenTarget) => {
      current = target
    }
  }))
  const view = render(
    <OpenTargetButton
      targetPath="/tmp/project"
      pathKind="directory"
      menuAction="select"
      primaryShortcut={<Kbd aria-hidden="true">⌘O</Kbd>}
    />
  )
  await user.click(screen.getByRole('button', { name: 'More' }))
  expect(
    within(screen.getByRole('menuitemradio', { name: 'Visual Studio Code', checked: true })).getByText('⌘O')
  ).toBeVisible()
  expect(within(screen.getByRole('menuitemradio', { name: 'File manager' })).queryByText('⌘O')).not.toBeInTheDocument()
  await user.click(screen.getByRole('menuitemradio', { name: 'File manager', checked: false }))
  expect(mocks.openTarget).not.toHaveBeenCalled()
  view.rerender(
    <OpenTargetButton
      targetPath="/tmp/project"
      pathKind="directory"
      menuAction="select"
      primaryShortcut={<Kbd aria-hidden="true">⌘O</Kbd>}
    />
  )
  await user.click(screen.getByRole('button', { name: 'More' }))
  expect(
    within(screen.getByRole('menuitemradio', { name: 'File manager', checked: true })).getByText('⌘O')
  ).toBeVisible()
  expect(
    within(screen.getByRole('menuitemradio', { name: 'Visual Studio Code' })).queryByText('⌘O')
  ).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'More' }))
  await user.click(screen.getByRole('button', { name: 'Open in File manager' }))
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith(fileManagerTarget)
})
