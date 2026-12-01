import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ImageUtils from '@renderer/utils/image'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(async (): Promise<unknown> => undefined)
}))

// Real @cherrystudio/ui: the menu, focus and Escape behavior under test live in the primitives.
vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/utils/naming', () => ({
  isEmoji: (value: string) => value === '🙂'
}))

vi.mock('../EmojiPicker', () => ({
  EmojiPicker: () => <div data-testid="emoji-picker" />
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
    await user.click(screen.getByRole('button', { name: 'common.save' }))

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
    await user.click(screen.getByRole('button', { name: 'common.cancel' }))

    expect(MockUsePreferenceUtils.getPreferenceValue('app.user.name')).toBe('Yinsen')
    expect(screen.queryByRole('textbox', { name: 'settings.general.user_name.label' })).not.toBeInTheDocument()
    expect(screen.getByText('Yinsen')).toBeVisible()
  })

  it('cancels nickname editing on Escape', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.user.name', 'Yinsen')
    render(<UserProfileEditor />)

    await user.click(screen.getByRole('button', { name: 'settings.general.user_name.label' }))
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('textbox', { name: 'settings.general.user_name.label' })).not.toBeInTheDocument()
    expect(screen.getByText('Yinsen')).toBeVisible()
  })

  it('accepts and uploads a WebP avatar as raw bytes via profile.set_avatar', async () => {
    render(<UserProfileEditor />)

    await userEvent.click(screen.getByRole('button', { name: 'common.avatar' }))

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
    await userEvent.click(screen.getByRole('button', { name: 'common.avatar' }))
    const file = new File(['webp'], 'a.webp', { type: 'image/webp' })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => expect(cropAvatar).toHaveBeenCalledWith({ file, shape: 'round' }))
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('profile.set_avatar', expect.anything())
  })

  it('rejects an oversize avatar at pick time without calling profile.set_avatar', async () => {
    render(<UserProfileEditor />)

    await userEvent.click(screen.getByRole('button', { name: 'common.avatar' }))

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

  it('exposes avatar and nickname controls for the personal information page', () => {
    render(<UserProfileEditor />)
    expect(screen.getByRole('button', { name: 'common.avatar' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.general.user_name.label' })).toBeInTheDocument()
  })
  it('makes the avatar button a menu trigger that controls a role="menu" element', async () => {
    const user = userEvent.setup()
    render(<UserProfileEditor />)
    const trigger = screen.getByRole('button', { name: 'common.avatar' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')

    await user.click(trigger)
    const menu = await screen.findByRole('menu')
    expect(document.getElementById(trigger.getAttribute('aria-controls') as string)).toBe(menu)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens the emoji picker as its own dialog and returns focus to the avatar button on Escape', async () => {
    const user = userEvent.setup()
    render(<UserProfileEditor />)
    const trigger = screen.getByRole('button', { name: 'common.avatar' })
    await user.click(trigger)
    await user.click(await screen.findByRole('menuitem', { name: 'settings.general.emoji_picker' }))

    expect(await screen.findByTestId('emoji-picker')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toContainElement(screen.getByTestId('emoji-picker'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('emoji-picker')).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('leaves focus on an outside control when an outside click dismisses the emoji picker', async () => {
    const user = userEvent.setup()
    render(
      <>
        <input aria-label="outside" />
        <UserProfileEditor />
      </>
    )
    const trigger = screen.getByRole('button', { name: 'common.avatar' })
    await user.click(trigger)
    await user.click(await screen.findByRole('menuitem', { name: 'settings.general.emoji_picker' }))
    expect(await screen.findByTestId('emoji-picker')).toBeInTheDocument()

    const outside = screen.getByLabelText('outside')
    await user.click(outside)
    await waitFor(() => expect(screen.queryByTestId('emoji-picker')).not.toBeInTheDocument())
    expect(outside).toHaveFocus()
    expect(trigger).not.toHaveFocus()
  })

  it('keeps the file input mounted after the menu closes so a picked file is still handled', async () => {
    const user = userEvent.setup()
    render(<UserProfileEditor />)
    await user.click(screen.getByRole('button', { name: 'common.avatar' }))
    await user.click(await screen.findByRole('menuitem', { name: 'settings.general.image_upload' }))
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())

    const file = new File(['webp'], 'a.webp', { type: 'image/webp' })
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } })
    await waitFor(() => expect(cropAvatar).toHaveBeenCalledWith({ file, shape: 'round' }))
  })
})
