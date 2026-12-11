import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type ReactType from 'react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { appErrorContextService } from '@renderer/services/AppErrorContextService'
import { toast } from '@renderer/services/toast'
import type * as ImageUtils from '@renderer/utils/image'
import { EntityImageProcessError, prepareEntityImageBytes } from '@renderer/utils/image'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(async (): Promise<unknown> => undefined)
}))

type PopoverContextValue = {
  open: boolean
  onOpenChange?: (open: boolean) => void
}

vi.mock('@cherrystudio/ui', () => {
  const React = require('react') as typeof ReactType
  const PopoverContext = React.createContext<PopoverContextValue>({ open: false })

  return {
    Avatar: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
      <div data-testid="avatar" {...props}>
        {children}
      </div>
    ),
    AvatarImage: ({ src, ...props }: { src?: string; [key: string]: unknown }) => (
      <img data-testid="avatar-image" src={src} alt="" {...props} />
    ),
    Button: ({ children, loading, ...props }: { children?: ReactNode; loading?: boolean; [key: string]: unknown }) => (
      <button type="button" aria-busy={loading || undefined} disabled={loading || undefined} {...props}>
        {children}
      </button>
    ),
    ColFlex: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
      <div data-testid="col-flex" {...props}>
        {children}
      </div>
    ),
    EmojiAvatar: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
      <div data-testid="emoji-avatar" {...props}>
        {children}
      </div>
    ),
    Input: (props: { [key: string]: unknown }) => <input {...props} />,
    Popover: ({
      children,
      onOpenChange,
      open
    }: {
      children?: ReactNode
      onOpenChange?: (open: boolean) => void
      open?: boolean
    }) => <PopoverContext value={{ open: Boolean(open), onOpenChange }}>{children}</PopoverContext>,
    PopoverContent: ({ children }: { children?: ReactNode }) => {
      const context = React.use(PopoverContext)
      return context.open ? <div data-testid="popover-content">{children}</div> : null
    },
    PopoverAnchor: ({ children }: { children: ReactNode }) => children,
    DropdownMenu: ({ children }: { children?: ReactNode }) => children,
    DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div role="menu">{children}</div>,
    DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
      <button type="button" role="menuitem" onClick={() => onSelect?.()}>
        {children}
      </button>
    ),
    RowFlex: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
      <div data-testid="row-flex" {...props}>
        {children}
      </div>
    ),
    Tooltip: ({ children }: { children?: ReactNode }) => children
  }
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/utils/naming', () => ({
  isEmoji: (value: string) => value === '🙂'
}))

vi.mock('../EmojiPicker', () => ({
  EmojiPicker: ({ onEmojiClick }: { onEmojiClick: (emoji: string) => void }) => (
    <button type="button" data-testid="emoji-picker" onClick={() => onEmojiClick('😀')} />
  )
}))

const cropAvatar = vi.hoisted(() => vi.fn())
vi.mock('@renderer/components/Avatar/AvatarCropPopup', () => ({ AvatarCropPopup: { show: cropAvatar } }))

vi.mock('@renderer/utils/image', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageUtils>()),
  prepareEntityImageBytes: vi.fn(async () => new Uint8Array([1, 2, 3]))
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

import { UserProfileEditor } from '../UserProfileEditor'

describe('UserProfileEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    cropAvatar.mockResolvedValue({ x: 0, y: 0, width: 64, height: 64 })
  })

  it('shows the local nickname as text until edit is requested, then saves a trimmed draft', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.user.name', 'Yinsen')
    render(<UserProfileEditor />)

    expect(screen.getByText('Yinsen')).toBeVisible()
    expect(screen.queryByRole('textbox', { name: 'settings.general.user_name.label' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.general.user_name.label' }))
    const input = screen.getByRole('textbox', { name: 'settings.general.user_name.label' })
    await user.clear(input)
    await user.type(input, '  Sora  ')
    await user.keyboard('{Enter}')

    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: 'settings.general.user_name.label' })).not.toBeInTheDocument()
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('app.user.name')).toBe('Sora')
    expect(screen.getByText('Sora')).toBeVisible()
  })

  it('discards an edited nickname when cancelled', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.user.name', 'Yinsen')
    render(<UserProfileEditor />)

    await user.click(screen.getByRole('button', { name: 'settings.general.user_name.label' }))
    const input = screen.getByRole('textbox', { name: 'settings.general.user_name.label' })
    await user.clear(input)
    await user.type(input, 'Sora')
    await user.keyboard('{Escape}')

    expect(MockUsePreferenceUtils.getPreferenceValue('app.user.name')).toBe('Yinsen')
    expect(screen.queryByRole('textbox', { name: 'settings.general.user_name.label' })).not.toBeInTheDocument()
    expect(screen.getByText('Yinsen')).toBeVisible()
  })

  it('saves the nickname when focus leaves the inline editor', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.user.name', 'Yinsen')
    render(<UserProfileEditor />)

    await user.click(screen.getByRole('button', { name: 'settings.general.user_name.label' }))
    const input = screen.getByRole('textbox', { name: 'settings.general.user_name.label' })
    await user.clear(input)
    await user.type(input, 'Sora')
    await user.tab()

    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument())
    expect(MockUsePreferenceUtils.getPreferenceValue('app.user.name')).toBe('Sora')
  })

  it('accepts and uploads a WebP avatar as raw bytes via profile.set_avatar', async () => {
    render(<UserProfileEditor />)

    const file = Object.assign(new File(['webp'], 'a.webp', { type: 'image/webp' }), {
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
    })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input.accept.split(/,\s*/)).toContain('image/webp')
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('profile.set_avatar', {
        kind: 'image',
        data: expect.any(Uint8Array)
      })
    })
  })

  it('frames the user avatar in a round crop and saves nothing when it is cancelled', async () => {
    cropAvatar.mockResolvedValue(null)
    render(<UserProfileEditor />)
    const file = new File(['webp'], 'a.webp', { type: 'image/webp' })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => expect(cropAvatar).toHaveBeenCalledWith({ file, shape: 'round' }))
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('profile.set_avatar', expect.anything())
  })

  it('rejects an oversize avatar at pick time without calling profile.set_avatar', async () => {
    render(<UserProfileEditor />)

    const file = Object.assign(new File(['png'], 'a.png', { type: 'image/png' }), {
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
    })
    Object.defineProperty(file, 'size', { value: 11 * 1024 * 1024 })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => {
      expect(mocks.ipcRequest).not.toHaveBeenCalledWith(
        'profile.set_avatar',
        expect.objectContaining({ kind: 'image' })
      )
    })
  })

  it('shows a translated avatar failure and keeps the IPC cause', async () => {
    mocks.ipcRequest.mockImplementation(async () => {
      throw new Error('disk full')
    })
    const user = userEvent.setup()
    render(<UserProfileEditor />)

    await user.click(screen.getByRole('menuitem', { name: 'settings.general.avatar.reset' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'settings.general.avatar.update_failed',
          cause: expect.objectContaining({ message: 'disk full' })
        })
      )
    )
  })

  it('shows the image processing message when the picked avatar cannot be decoded', async () => {
    const failure = new EntityImageProcessError(new Error('cannot decode'))
    vi.mocked(prepareEntityImageBytes).mockRejectedValueOnce(failure)
    const { container } = render(<UserProfileEditor />)

    const file = new File(['png'], 'a.png', { type: 'image/png' })
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.objectContaining({ title: failure.message, cause: failure }))
    )
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('profile.set_avatar', expect.objectContaining({ kind: 'image' }))
    // No profile write was requested, so Details must not blame it.
    expect(
      appErrorContextService.contextForHostError(
        'avatar-decode-failed',
        vi.mocked(toast.error).mock.calls[0][0] as Parameters<typeof appErrorContextService.contextForHostError>[1]
      )
    ).toMatchObject({ operation: 'profile.prepare_avatar', source: 'profile' })
  })

  it('opens the emoji picker from the avatar menu and saves the chosen emoji', async () => {
    const user = userEvent.setup()
    render(<UserProfileEditor />)

    expect(screen.queryByTestId('emoji-picker')).not.toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'settings.general.emoji_picker' }))
    await user.click(await screen.findByTestId('emoji-picker'))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('profile.set_avatar', { kind: 'emoji', emoji: '😀' })
    )
  })

  it('resets the avatar to the default from the avatar menu', async () => {
    const user = userEvent.setup()
    render(<UserProfileEditor />)

    await user.click(screen.getByRole('menuitem', { name: 'settings.general.avatar.reset' }))

    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('profile.set_avatar', { kind: 'default' }))
  })

  it('exposes avatar and nickname controls for the personal information page', () => {
    render(<UserProfileEditor />)
    expect(screen.getByRole('button', { name: 'common.avatar' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.general.user_name.label' })).toBeInTheDocument()
  })
})
