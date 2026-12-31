import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { appErrorContextService } from '@renderer/services/AppErrorContextService'
import { toast } from '@renderer/services/toast'
import type * as ImageUtils from '@renderer/utils/image'
import { EntityImageProcessError, prepareEntityImageBytes } from '@renderer/utils/image'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(async (): Promise<unknown> => undefined)
}))

vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/utils/naming', () => ({
  isEmoji: (value: string) => value === '🙂'
}))

vi.mock('../EmojiPicker', () => ({
  EmojiPicker: ({ onEmojiClick }: { onEmojiClick: (emoji: string) => void }) => (
    <>
      <input aria-label="Search emoji" autoFocus />
      <button type="button" data-testid="emoji-picker" onClick={() => onEmojiClick('😀')} />
    </>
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

    await user.click(screen.getByRole('button', { name: 'common.avatar' }))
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

  it.each([false, true])('respects Escape cancellation during avatar menu exit (cancel = %s)', async (cancel) => {
    const user = userEvent.setup()
    // jsdom has no CSS animations. Keep the real menu mounted through its exit animation.
    const getComputedStyle = window.getComputedStyle
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = getComputedStyle(element, pseudo)
      if (element.getAttribute('role') !== 'menu') return style
      return Object.defineProperty(style, 'animationName', {
        get: () => (element.getAttribute('data-state') === 'closed' ? 'exit' : 'enter')
      })
    })
    onTestFinished(() => styleSpy.mockRestore())
    render(<UserProfileEditor />)
    await user.click(screen.getByRole('button', { name: 'common.avatar' }))
    const menu = screen.getByRole('menu')
    screen.getByRole('menuitem', { name: 'settings.general.emoji_picker' }).focus()
    await user.keyboard('{Enter}')
    if (cancel) await user.keyboard('{Escape}')
    expect(menu).toHaveAttribute('data-state', 'closed')
    expect(screen.queryByTestId('emoji-picker')).not.toBeInTheDocument()
    fireEvent(menu, Object.assign(new Event('animationend', { bubbles: true }), { animationName: 'exit' }))
    if (cancel) {
      await waitFor(() => expect(screen.getByRole('button', { name: 'common.avatar' })).toHaveFocus())
      expect(screen.queryByRole('textbox', { name: 'Search emoji' })).not.toBeInTheDocument()
    } else {
      expect(await screen.findByRole('textbox', { name: 'Search emoji' })).toHaveFocus()
    }
  })

  it('opens the emoji picker from the avatar menu and saves the chosen emoji', async () => {
    const user = userEvent.setup()
    render(<UserProfileEditor />)

    expect(screen.queryByTestId('emoji-picker')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.avatar' }))
    await user.click(screen.getByRole('menuitem', { name: 'settings.general.emoji_picker' }))
    expect(await screen.findByRole('textbox', { name: 'Search emoji' })).toHaveFocus()
    await user.keyboard('{Escape}')
    const avatar = screen.getByRole('button', { name: 'common.avatar' })
    await waitFor(() => expect(avatar).toHaveFocus())
    await user.click(avatar)
    await user.click(screen.getByRole('menuitem', { name: 'settings.general.emoji_picker' }))
    expect(await screen.findByRole('textbox', { name: 'Search emoji' })).toHaveFocus()
    await user.click(await screen.findByTestId('emoji-picker'))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('profile.set_avatar', { kind: 'emoji', emoji: '😀' })
    )
  })

  it('resets the avatar to the default from the avatar menu', async () => {
    const user = userEvent.setup()
    render(<UserProfileEditor />)

    await user.click(screen.getByRole('button', { name: 'common.avatar' }))
    await user.click(screen.getByRole('menuitem', { name: 'settings.general.avatar.reset' }))

    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('profile.set_avatar', { kind: 'default' }))
  })

  it('exposes avatar and nickname controls for the personal information page', () => {
    render(<UserProfileEditor />)
    expect(screen.getByRole('button', { name: 'common.avatar' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.general.user_name.label' })).toBeInTheDocument()
  })
})
