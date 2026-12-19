import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import enUS from '@renderer/i18n/locales/en-us.json'
import { WeComAgentChannelConfigSchema } from '@shared/data/api/schemas/agentChannels'

import ChannelsSettings from '../ChannelsSettings'

const channelMocks = vi.hoisted(() => ({
  channels: [] as Array<Record<string, unknown>>,
  createChannel: vi.fn(),
  updateChannel: vi.fn(),
  deleteChannel: vi.fn(),
  mutate: vi.fn(),
  refetch: vi.fn(),
  error: undefined as Error | undefined
}))

const agentMocks = vi.hoisted(() => ({
  agents: [] as Array<Record<string, unknown>>
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn()
    })
  }
}))

vi.mock('@renderer/components/CopyButton', () => ({
  default: () => <button type="button">copy</button>
}))

vi.mock('@renderer/components/resourceCatalog/WorkspaceSelector', () => ({
  WorkspaceSelector: ({ trigger }: { trigger: React.ReactNode }) => <>{trigger}</>
}))

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingGroup: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <section {...props}>{children}</section>
  ),
  SettingDivider: () => <hr />,
  SettingRow: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  SettingsContentColumn: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingsPageHeader: ({
    title,
    description,
    action
  }: {
    title: React.ReactNode
    description?: React.ReactNode
    action?: React.ReactNode
  }) => (
    <div>
      <h1>{title}</h1>
      {description && <p>{description}</p>}
      {action}
    </div>
  )
}))

vi.mock('@renderer/data/hooks/useDataApi', async () => ({
  useDataChange: (await import('@renderer/data/hooks/useDataChange')).useDataChange,
  useQuery: () => ({ data: [], refetch: vi.fn() })
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({ agents: agentMocks.agents })
}))

vi.mock('@renderer/hooks/agent/useChannels', () => ({
  useChannels: () => ({
    channels: channelMocks.channels,
    isLoading: false,
    error: channelMocks.error,
    refetch: channelMocks.refetch,
    mutate: channelMocks.mutate,
    createChannel: channelMocks.createChannel,
    updateChannel: channelMocks.updateChannel,
    deleteChannel: channelMocks.deleteChannel
  })
}))

vi.mock('@renderer/utils/agentSession', () => ({
  getChannelTypeIcon: () => null
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    i18n: { language: 'en-US' },
    t: (key: keyof typeof enUS, options?: Record<string, string>) =>
      (enUS[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, parameter) => options?.[parameter] ?? '')
  })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryUiModule>()
  const SelectContext = React.createContext<{ onValueChange?: (value: string) => void } | null>(null)

  const passthrough =
    (tag: keyof React.JSX.IntrinsicElements) =>
    ({
      children,
      closeOnOverlayClick,
      closeLabel,
      ...props
    }: {
      children?: React.ReactNode
      closeOnOverlayClick?: boolean
      closeLabel?: string
    }) => {
      void closeOnOverlayClick
      void closeLabel
      return React.createElement(tag, props, children)
    }

  return {
    ...actual,
    ConfirmDialog: ({
      open,
      onConfirm,
      confirmText
    }: {
      open?: boolean
      onConfirm?: () => void
      confirmText?: string
    }) =>
      open ? (
        <div role="dialog">
          <button type="button" onClick={() => onConfirm?.()}>
            {confirmText ?? 'Confirm'}
          </button>
        </div>
      ) : null,
    Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    Label: passthrough('label'),
    NormalTooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Select: ({ children, onValueChange }: { children?: React.ReactNode; onValueChange?: (value: string) => void }) => (
      <SelectContext value={{ onValueChange }}>{children}</SelectContext>
    ),
    SelectContent: passthrough('div'),
    SelectItem: ({ children, value }: { children?: React.ReactNode; value: string }) => {
      const context = React.use(SelectContext)

      return (
        <button type="button" onClick={() => context?.onValueChange?.(value)}>
          {children}
        </button>
      )
    },
    SelectTrigger: passthrough('div'),
    SelectValue: passthrough('div'),
    Spinner: ({ text }: { text?: React.ReactNode }) => <div>{text}</div>,
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: {
      checked?: boolean
      onCheckedChange?: (checked: boolean) => void
    }) => (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onCheckedChange?.(!checked)}
        {...props}
      />
    ),
    Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>
  }
})

async function selectChannelAction(user: ReturnType<typeof userEvent.setup>, channel: string, action: string) {
  await user.click(screen.getByRole('button', { name: `${enUS['common.more']} ${channel}` }))
  await user.click(await screen.findByRole('menuitem', { name: action }))
}

describe('ChannelsSettings', () => {
  const telegramConfig = { bot_token: '', allowed_chat_ids: [] }
  const feishuConfig = {
    app_id: '',
    app_secret: '',
    encrypt_key: '',
    verification_token: '',
    allowed_chat_ids: [],
    domain: 'feishu'
  }
  const wechatConfig = { token_path: '', allowed_chat_ids: [] }

  beforeEach(() => {
    vi.clearAllMocks()
    MockUseCacheUtils.resetMocks()
    channelMocks.error = undefined
    HTMLElement.prototype.scrollIntoView = vi.fn()
    agentMocks.agents = [{ id: 'agent-1', name: 'Agent One', type: 'claude-code', configuration: {} }]
    channelMocks.channels = [
      {
        id: 'channel-1',
        type: 'telegram',
        name: 'Telegram channel',
        agentId: 'agent-1',
        workspace: { type: 'system' },
        config: { bot_token: 'token', allowed_chat_ids: [] },
        isActive: true,
        permissionMode: 'bypassPermissions',
        createdAt: '2026-06-25T00:00:00.000Z',
        updatedAt: '2026-06-25T00:00:00.000Z'
      }
    ]

    // Logs and QR events still use IpcApi; connection status comes from Shared Cache.
    window.api = {
      ipcApi: {
        request: vi.fn((route: string) =>
          route === 'channel.get_logs' ? Promise.resolve([]) : Promise.resolve(undefined)
        ),
        on: vi.fn(() => () => {})
      }
    } as never
  })

  function prepareNewChannel() {
    channelMocks.channels = []
    channelMocks.createChannel.mockImplementationOnce(async (input) => {
      const created = { ...input, id: 'new-channel' }
      channelMocks.channels = [created]
      return created
    })
  }

  it.each([
    ['Telegram', 'button'],
    ['WeChat', 'Enter']
  ])('finishes adding %s via %s without creating a duplicate', async (platform, activation) => {
    const user = userEvent.setup()
    prepareNewChannel()
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => ({
      ok: true,
      data: route === 'channel.wechat.has_credentials' ? { exists: false } : undefined
    }))
    render(<ChannelsSettings />)

    await user.click(screen.getByRole('button', { name: platform }))
    const dialog = await screen.findByRole('dialog', { name: platform })
    expect(dialog).toBeVisible()
    const name = within(dialog).getByRole('textbox', { name: enUS['common.name'] })
    const confirm = screen.getByRole('button', { name: enUS['common.confirm'] })
    await user.clear(name)
    await user.type(name, 'Renamed channel')

    channelMocks.updateChannel.mockResolvedValueOnce({ ...channelMocks.channels[0], name: 'Renamed channel' })
    if (activation === 'button') await user.click(confirm)
    else await user.keyboard('{Enter}{Enter}')

    await waitFor(() => expect(screen.queryByRole('dialog', { name: platform })).not.toBeInTheDocument())
    expect(channelMocks.createChannel).toHaveBeenCalledTimes(1)
    expect(channelMocks.updateChannel).toHaveBeenCalledWith('new-channel', { name: 'Renamed channel' })
  })

  it.each(['group:team-123', ''])('keeps rejected WeCom IDs editable until corrected to "%s"', async (corrected) => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<void>()
    prepareNewChannel()
    const save = async (_id: string, updates: { configPatch?: Record<string, unknown> }) => {
      const channel = channelMocks.channels[0]
      const config = WeComAgentChannelConfigSchema.safeParse({ ...(channel.config as object), ...updates.configPatch })
      if (!config.success) return null
      return { ...channel, ...updates, config: config.data }
    }
    channelMocks.updateChannel
      .mockImplementationOnce(async (id, updates) => {
        await pending.promise
        return save(id, updates)
      })
      .mockImplementationOnce(save)
    if (corrected) channelMocks.updateChannel.mockImplementationOnce(save)
    render(<ChannelsSettings />)

    await user.click(screen.getByRole('button', { name: 'WeCom' }))
    const dialog = await screen.findByRole('dialog', { name: 'WeCom' })
    const ids = within(dialog).getByLabelText(enUS['agent.channels.wecom.chatIds'])
    const confirm = within(dialog).getByRole('button', { name: enUS['common.confirm'] })
    await user.type(ids, 'team-123')
    await user.click(confirm)
    expect(dialog).toBeVisible()
    await act(async () => pending.resolve())
    expect(ids).toBeVisible()
    expect(ids).toHaveValue('team-123')

    await user.type(within(dialog).getByLabelText(enUS['common.name']), ' Bot{Enter}')
    expect(ids).toBeVisible()
    await user.clear(ids)
    if (corrected) await user.type(ids, corrected)
    await user.click(confirm)
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    if (corrected) {
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('new-channel', {
        configPatch: { allowed_chat_ids: [corrected] }
      })
    }
  })

  it('does not let a late confirmation close a reopened channel', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<Record<string, unknown>>()
    prepareNewChannel()
    channelMocks.updateChannel.mockReturnValueOnce(pending.promise)
    render(<ChannelsSettings />)

    await user.click(screen.getByRole('button', { name: 'Telegram' }))
    const dialog = await screen.findByRole('dialog', { name: 'Telegram' })
    await user.type(within(dialog).getByLabelText(enUS['common.name']), ' Bot{Enter}')
    expect(dialog).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: enUS['common.close'] }))
    await selectChannelAction(user, 'Telegram', enUS['common.edit'])
    const reopened = await screen.findByRole('dialog', { name: 'Telegram' })
    await act(async () => pending.resolve({ ...channelMocks.channels[0], name: 'Telegram Bot' }))
    expect(reopened).toBeVisible()
  })

  it('adds another instance of the selected platform with its own credentials and sequence', async () => {
    const user = userEvent.setup()
    channelMocks.channels = [...channelMocks.channels, { ...channelMocks.channels[0], id: 'qq-existing', type: 'qq' }]
    channelMocks.createChannel.mockImplementationOnce(async (input) => {
      const created = { ...input, id: 'channel-2' }
      channelMocks.channels = [...channelMocks.channels, created]
      return created
    })
    render(<ChannelsSettings />)

    await user.click(screen.getByRole('button', { name: enUS['common.add'] }))
    const platforms = await screen.findByRole('menu', { name: enUS['common.add'] })
    await user.click(within(platforms).getByRole('menuitem', { name: 'Telegram' }))

    await waitFor(() => {
      expect(channelMocks.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'telegram',
          name: 'Telegram 2',
          config: telegramConfig,
          isActive: false
        })
      )
    })
    expect(await screen.findByRole('textbox', { name: enUS['common.name'] })).toHaveValue('Telegram 2')
    expect(screen.getByPlaceholderText(enUS['agent.channels.telegram.botTokenPlaceholder'])).toBeVisible()
  })

  it('groups channels by platform and keeps status, toggles and actions tied to each channel', async () => {
    const user = userEvent.setup()
    channelMocks.channels.push(
      {
        ...channelMocks.channels[0],
        id: 'feishu-1',
        type: 'feishu',
        name: 'Feishu channel',
        config: feishuConfig,
        agentId: null,
        isActive: false
      },
      { ...channelMocks.channels[0], id: 'telegram-2', name: 'Telegram alerts', isActive: false }
    )
    MockUseCacheUtils.setSharedCacheValue('channel.status.channel-1', { channelId: 'channel-1', connected: true })

    render(<ChannelsSettings />)
    const rows = within(screen.getByRole('list', { name: enUS['chat.profile_pane.channels.added'] }))
    expect(rows.getAllByRole('switch').map((control) => control.getAttribute('aria-label'))).toEqual([
      'Feishu channel',
      'Telegram channel',
      'Telegram alerts'
    ])
    const telegram = rows.getAllByRole('listitem').find((row) => within(row).queryByText('Telegram channel'))!
    const feishu = rows.getAllByRole('listitem').find((row) => within(row).queryByText('Feishu channel'))!
    expect(within(telegram).getByText('Telegram · Agent One')).toBeVisible()
    expect(within(telegram).getByText(enUS['agent.channels.connected'])).toBeVisible()
    expect(within(feishu).getByText(enUS['common.disabled'])).toBeVisible()

    await user.click(within(telegram).getByRole('switch', { name: 'Telegram channel' }))
    expect(channelMocks.updateChannel).toHaveBeenCalledWith('channel-1', { isActive: false })
    await selectChannelAction(user, 'Feishu channel', enUS['common.delete'])
    expect(channelMocks.deleteChannel).not.toHaveBeenCalled()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: enUS['common.confirm'] }))
    expect(channelMocks.deleteChannel).toHaveBeenCalledWith('feishu-1')
  })

  it('keeps channel drafts when another platform records a new chat', async () => {
    const user = userEvent.setup()
    const [telegram] = channelMocks.channels
    const qq = {
      ...telegram,
      id: 'qq-1',
      type: 'qq',
      name: 'QQ channel',
      config: { app_id: 'saved-id', client_secret: 'saved-secret', allowed_chat_ids: [] }
    }
    channelMocks.channels = [telegram, qq]
    const { rerender } = render(<ChannelsSettings />)
    await selectChannelAction(user, 'QQ channel', enUS['common.edit'])
    const name = screen.getByRole('textbox', { name: enUS['common.name'] })
    const appId = screen.getByLabelText(enUS['agent.channels.qq.appId'])
    const chatIds = screen.getByLabelText(enUS['agent.channels.qq.chatIds'])
    fireEvent.change(name, { target: { value: 'New QQ name' } })
    fireEvent.change(appId, { target: { value: 'new-qq-id' } })

    fireEvent.change(chatIds, { target: { value: 'qq-chat' } })
    channelMocks.channels = [
      { ...telegram, activeChatIds: ['new-chat'] },
      { ...qq, config: { ...qq.config, allowed_chat_ids: [] } }
    ]
    rerender(<ChannelsSettings />)

    expect(name).toHaveValue('New QQ name')
    expect(appId).toHaveValue('new-qq-id')
    expect(chatIds).toHaveValue('qq-chat')
  })

  it('distinguishes same-name Feishu and Lark channels in the list and their controls', () => {
    const [telegram] = channelMocks.channels
    const feishu = {
      ...telegram,
      id: 'domestic',
      type: 'feishu',
      name: 'Notifications',
      config: { ...feishuConfig, app_id: 'cli_domestic_example', app_secret: 'domestic-secret' }
    }
    channelMocks.channels = [
      feishu,
      {
        ...feishu,
        id: 'international',
        config: { ...feishu.config, domain: 'lark', app_id: 'cli_international_example' }
      }
    ]

    render(<ChannelsSettings />)
    expect(screen.getByRole('switch', { name: /Notifications.*Feishu \(China\)/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /More Notifications.*Lark \(International\)/ })).toBeVisible()
    expect(screen.queryByText(/domestic-secret/)).not.toBeInTheDocument()
  })

  it('offers to retry when loading channels fails rather than starting setup as if none exist', async () => {
    const user = userEvent.setup()
    channelMocks.channels = []
    channelMocks.error = new Error('Unable to load channels')
    render(<ChannelsSettings />)

    expect(screen.getByRole('alert')).toHaveTextContent(enUS['chat.profile_pane.channels.load_failed'])
    expect(screen.queryByRole('button', { name: 'Feishu' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: enUS['common.retry'] }))
    expect(channelMocks.refetch).toHaveBeenCalled()
  })

  it('passes independent WeCom field patches through the settings save boundary', async () => {
    const config = { bot_id: 'old-bot', secret: 'old-secret', allowed_chat_ids: [], allowed_user_ids: [] }
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'wecom', config, isActive: false }]
    render(<ChannelsSettings />)
    await selectChannelAction(userEvent.setup(), 'Telegram channel', enUS['common.edit'])
    for (const [key, value] of [
      ['agent.channels.wecom.botId', 'new-bot'],
      ['agent.channels.wecom.secret', ' secret ']
    ] as const) {
      const input = await screen.findByLabelText(enUS[key])
      fireEvent.change(input, { target: { value } })
      fireEvent.blur(input)
    }
    expect(channelMocks.updateChannel.mock.calls).toEqual([
      ['channel-1', { configPatch: { bot_id: 'new-bot' } }],
      ['channel-1', { configPatch: { secret: ' secret ' } }]
    ])
  })

  it('holds a Full Access channel override behind a scope confirmation', async () => {
    const user = userEvent.setup()
    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'default' }]
    render(<ChannelsSettings />)

    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    await screen.findByDisplayValue('Telegram channel')
    await user.click(screen.getByText(enUS['agent.settings.tooling.permissionMode.bypassPermissions.title']))

    expect(await screen.findByRole('dialog', { name: '' })).toBeInTheDocument()
    expect(channelMocks.updateChannel).not.toHaveBeenCalledWith('channel-1', {
      permissionMode: 'bypassPermissions'
    })

    await user.click(screen.getByText(enUS['agent.settings.tooling.permissionMode.fullAccessConfirm.confirm']))

    expect(channelMocks.updateChannel).toHaveBeenCalledWith('channel-1', {
      permissionMode: 'bypassPermissions'
    })
  })

  it('drops a pending Full Access confirmation when another window changes the mode', async () => {
    const user = userEvent.setup()
    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'default' }]
    const { rerender } = render(<ChannelsSettings />)

    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    await screen.findByDisplayValue('Telegram channel')
    await user.click(screen.getByText(enUS['agent.settings.tooling.permissionMode.bypassPermissions.title']))
    expect(await screen.findByRole('dialog', { name: '' })).toBeInTheDocument()

    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'plan' }]
    rerender(<ChannelsSettings />)

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '' })).not.toBeInTheDocument())
    expect(channelMocks.updateChannel).not.toHaveBeenCalledWith('channel-1', {
      permissionMode: 'bypassPermissions'
    })
  })

  it('drops a pending Full Access confirmation when another mode is chosen', async () => {
    const user = userEvent.setup()
    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'default' }]
    render(<ChannelsSettings />)

    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    await screen.findByDisplayValue('Telegram channel')
    await user.click(screen.getByText(enUS['agent.settings.tooling.permissionMode.bypassPermissions.title']))
    expect(await screen.findByRole('dialog', { name: '' })).toBeInTheDocument()

    await user.click(screen.getByText(enUS['agent.settings.tooling.permissionMode.auto.title']))

    expect(screen.queryByRole('dialog', { name: '' })).not.toBeInTheDocument()
    expect(channelMocks.updateChannel).not.toHaveBeenCalledWith('channel-1', {
      permissionMode: 'bypassPermissions'
    })
  })

  it('saves Feishu mention-only changes and renders reloaded values', async () => {
    const user = userEvent.setup()
    const config = {
      app_id: 'app-id',
      app_secret: 'app-secret',
      encrypt_key: 'encrypt-key',
      verification_token: 'verification-token',
      domain: 'lark',
      allowed_chat_ids: ['chat-1']
    }
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'feishu', config }]
    channelMocks.updateChannel.mockImplementationOnce(async (_id, patch) => ({
      ...channelMocks.channels[0],
      config: { ...config, ...patch.configPatch }
    }))
    const { rerender } = render(<ChannelsSettings />)
    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    const mentionSwitch = await screen.findByRole('switch', { name: enUS['agent.channels.feishu.mentionOnlyLabel'] })
    expect(mentionSwitch).toHaveAttribute('aria-checked', 'true')
    await user.click(mentionSwitch)
    await waitFor(() => {
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { mention_only: false }
      })
    })

    const savedChannel = await channelMocks.updateChannel.mock.results.at(-1)!.value
    channelMocks.channels = [savedChannel]
    rerender(<ChannelsSettings />)
    const reloadedSwitch = screen.getByRole('switch', { name: enUS['agent.channels.feishu.mentionOnlyLabel'] })
    expect(reloadedSwitch).toHaveAttribute('aria-checked', 'false')
    await user.click(reloadedSwitch)
    await waitFor(() => {
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { mention_only: true }
      })
    })
  })

  it('does not overwrite a credential edit that is still saving when the mention switch is toggled', async () => {
    const user = userEvent.setup()
    const config = { app_id: 'app-id', app_secret: 'old-secret', allowed_chat_ids: [] }
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'feishu', config }]
    let finishSave!: (value: unknown) => void
    const pendingSave = new Promise((resolve) => {
      finishSave = resolve
    })
    channelMocks.updateChannel
      .mockImplementationOnce(() => pendingSave)
      .mockResolvedValueOnce({
        ...channelMocks.channels[0],
        config: { ...config, app_secret: 'new-secret', mention_only: false }
      })
    render(<ChannelsSettings />)
    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    try {
      const secretInput = screen.getByPlaceholderText(enUS['agent.channels.feishu.appSecretPlaceholder'])
      await user.clear(secretInput)
      await user.type(secretInput, 'new-secret')
      await user.tab()
      expect(channelMocks.updateChannel).toHaveBeenCalledWith('channel-1', {
        configPatch: { app_secret: 'new-secret' }
      })

      await user.click(screen.getByRole('switch', { name: enUS['agent.channels.feishu.mentionOnlyLabel'] }))

      expect(channelMocks.updateChannel.mock.calls.at(-1)).toEqual([
        'channel-1',
        { configPatch: { mention_only: false } }
      ])
      const payload = channelMocks.updateChannel.mock.calls.at(-1)![1]
      expect(payload).not.toHaveProperty('config')
      expect(payload).not.toHaveProperty('app_secret')
      expect(payload.configPatch).not.toHaveProperty('app_secret')
    } finally {
      await act(async () => {
        finishSave({ ...channelMocks.channels[0], config: { ...config, app_secret: 'new-secret' } })
        await pendingSave
      })
    }
  })

  it('associates the QQ credentials with their labels', async () => {
    const user = userEvent.setup()
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'qq' }]
    render(<ChannelsSettings />)
    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    expect(screen.getByRole('textbox', { name: enUS['agent.channels.qq.appId'] })).toBeInTheDocument()
    expect(screen.getByLabelText(enUS['agent.channels.qq.clientSecret'])).toHaveAttribute('type', 'password')
  })

  it('preserves a QQ allowlist saved just before changing mention-only in the same stale dialog', async () => {
    const user = userEvent.setup()
    let saved = { app_id: 'app-id', client_secret: 'secret', allowed_chat_ids: [] as string[], mention_only: true }
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'qq', config: saved }]
    const applyUpdate = async (
      _id: string,
      { config, configPatch }: { config?: typeof saved; configPatch?: Partial<typeof saved> }
    ) => {
      saved = config ?? { ...saved, ...configPatch }
      return { ...channelMocks.channels[0], config: saved }
    }
    channelMocks.updateChannel.mockImplementationOnce(applyUpdate).mockImplementationOnce(applyUpdate)
    render(<ChannelsSettings />)
    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    await user.type(screen.getByPlaceholderText(enUS['agent.channels.qq.chatIdsPlaceholder']), 'chat-1')
    await user.click(screen.getByRole('switch', { name: enUS['agent.channels.qq.mentionOnlyLabel'] }))

    await waitFor(() => expect(saved).toMatchObject({ allowed_chat_ids: ['chat-1'], mention_only: false }))
  })

  it('keeps the mention toggle when a companion Feishu field is saved while updates are pending', async () => {
    const user = userEvent.setup()
    const config = { app_id: 'app-id', app_secret: 'old-secret', mention_only: true, allowed_chat_ids: [] }
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'feishu', config }]
    let finishSave!: (value: unknown) => void
    const pendingSave = new Promise((resolve) => {
      finishSave = resolve
    })
    channelMocks.updateChannel.mockImplementationOnce(() => pendingSave)
    render(<ChannelsSettings />)
    await selectChannelAction(user, 'Telegram channel', enUS['common.edit'])

    try {
      await user.click(screen.getByRole('switch', { name: enUS['agent.channels.feishu.mentionOnlyLabel'] }))
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { mention_only: false }
      })

      const secretInput = screen.getByPlaceholderText(enUS['agent.channels.feishu.appSecretPlaceholder'])
      await user.clear(secretInput)
      await user.type(secretInput, 'new-secret')
      await user.tab()
      expect(channelMocks.updateChannel.mock.calls.at(-1)).toEqual([
        'channel-1',
        { configPatch: { app_secret: 'new-secret' } }
      ])
      const payload = channelMocks.updateChannel.mock.calls.at(-1)![1]
      expect(payload).not.toHaveProperty('config')
      expect(payload).not.toHaveProperty('mention_only')
      expect(payload.configPatch).not.toHaveProperty('mention_only')

      await user.click(screen.getByRole('button', { name: enUS['agent.channels.feishu.domainLark'] }))
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { domain: 'lark' }
      })

      const chatIdsInput = screen.getByPlaceholderText(enUS['agent.channels.feishu.chatIdsPlaceholder'])
      await user.type(chatIdsInput, ' chat-1, chat-2 ')
      await user.tab()
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { allowed_chat_ids: ['chat-1', 'chat-2'] }
      })
    } finally {
      await act(async () => {
        finishSave({ ...channelMocks.channels[0], config: { ...config, mention_only: false } })
        await pendingSave
      })
    }
  })

  // Pi has no Plan mode; a saved Plan override made every inbound turn on the channel fail.
  it('offers only the permission modes the bound Agent runtime can run', async () => {
    agentMocks.agents = [{ id: 'agent-1', name: 'Agent One', type: 'pi-durable', configuration: {} }]
    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'default' }]
    render(<ChannelsSettings />)

    await selectChannelAction(userEvent.setup(), 'Telegram channel', enUS['common.edit'])
    await screen.findByDisplayValue('Telegram channel')

    expect(screen.getByText(enUS['agent.settings.tooling.permissionMode.acceptEdits.title'])).toBeInTheDocument()
    expect(screen.queryByText(enUS['agent.settings.tooling.permissionMode.plan.title'])).not.toBeInTheDocument()
  })

  it('sends null permissionMode when clearing an existing override to inherit', async () => {
    render(<ChannelsSettings />)

    await selectChannelAction(userEvent.setup(), 'Telegram channel', enUS['common.edit'])

    const nameInput = await screen.findByDisplayValue<HTMLInputElement>('Telegram channel')
    expect(nameInput).toHaveFocus()
    expect(nameInput.selectionStart).toBe(nameInput.selectionEnd)

    fireEvent.click(
      screen.getByText(
        enUS['agent.channels.security.inheritFromAgentMode'].replace(
          '{{mode}}',
          enUS['agent.settings.tooling.permissionMode.default.title']
        )
      )
    )

    await waitFor(() => {
      expect(channelMocks.updateChannel).toHaveBeenCalledWith('channel-1', { permissionMode: null })
    })
  })

  it('creates Feishu channels active so binding an agent can start QR registration', async () => {
    channelMocks.channels = []
    channelMocks.createChannel.mockResolvedValue({
      id: 'new-feishu-channel',
      type: 'feishu',
      name: 'Feishu 1',
      config: feishuConfig,
      isActive: true
    })
    render(<ChannelsSettings />)

    await userEvent.setup().click(screen.getByRole('button', { name: 'Feishu' }))

    await waitFor(() => {
      expect(channelMocks.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'feishu',
          config: feishuConfig,
          isActive: true
        })
      )
    })
  })

  describe('log modal', () => {
    type LogEntry = { timestamp: number; level: 'info'; message: string; channelId: string }
    const logEntry = (channelId: string, timestamp: number, message: string): LogEntry => ({
      timestamp,
      level: 'info',
      message,
      channelId
    })

    let listeners: Map<string, (payload: unknown) => void>
    let pendingLogs: Map<string, (entries: LogEntry[]) => void>

    beforeEach(() => {
      listeners = new Map()
      pendingLogs = new Map()
      window.api = {
        ipcApi: {
          request: vi.fn((route: string, channelId: string) =>
            route === 'channel.get_logs'
              ? new Promise((resolve) => pendingLogs.set(channelId, (data) => resolve({ ok: true, data })))
              : Promise.resolve({ ok: true, data: undefined })
          ),
          on: vi.fn((event: string, callback: (payload: unknown) => void) => {
            listeners.set(event, callback)
            return () => {}
          })
        }
      } as never
    })

    it('keeps live log entries that arrive while the history request is in flight', async () => {
      render(<ChannelsSettings />)
      await selectChannelAction(userEvent.setup(), 'Telegram channel', enUS['agent.channels.logs'])
      await waitFor(() => expect(pendingLogs.has('channel-1')).toBe(true))

      act(() => listeners.get('channel.log')?.(logEntry('channel-1', 2, 'live entry')))
      await act(async () => pendingLogs.get('channel-1')?.([logEntry('channel-1', 1, 'history entry')]))

      expect(screen.getByText('history entry')).toBeInTheDocument()
      expect(screen.getByText('live entry')).toBeInTheDocument()
    })

    it("ignores a previous channel's history that resolves after another channel's logs open", async () => {
      channelMocks.channels = [
        channelMocks.channels[0],
        { ...channelMocks.channels[0], id: 'channel-2', name: 'Second channel' }
      ]
      render(<ChannelsSettings />)
      const user = userEvent.setup()
      await selectChannelAction(user, 'Telegram channel', enUS['agent.channels.logs'])
      await waitFor(() => expect(pendingLogs.has('channel-1')).toBe(true))
      fireEvent.click(screen.getByRole('button', { name: enUS['common.close'] }))
      await selectChannelAction(user, 'Second channel', enUS['agent.channels.logs'])
      await waitFor(() => expect(pendingLogs.has('channel-2')).toBe(true))

      await act(async () => pendingLogs.get('channel-2')?.([logEntry('channel-2', 2, 'second channel entry')]))
      await act(async () => pendingLogs.get('channel-1')?.([logEntry('channel-1', 1, 'first channel entry')]))

      expect(screen.getByText('second channel entry')).toBeInTheDocument()
      expect(screen.queryByText('first channel entry')).not.toBeInTheDocument()
    })
  })

  it('shows WeChat account details on demand without changing the channel', async () => {
    const user = userEvent.setup()
    const userId = 'sample-account@im.wechat'
    channelMocks.channels = [
      { ...channelMocks.channels[0], type: 'wechat', name: 'Support WeChat', config: wechatConfig }
    ]
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => ({
      ok: true,
      data: route === 'channel.wechat.has_credentials' ? { exists: true, userId } : undefined
    }))
    render(<ChannelsSettings />)
    await selectChannelAction(user, 'Support WeChat', enUS['common.edit'])

    const login = await screen.findByRole('button', { name: enUS['agent.channels.wechat.connected'] })
    expect(screen.queryByText(userId)).not.toBeInTheDocument()
    expect(screen.getByText(enUS['agent.channels.chatIdsEmptyHint'])).toBeVisible()
    await user.click(login)
    expect(screen.getByText(userId)).toBeVisible()
    expect(channelMocks.updateChannel).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    const chatIds = screen.getByRole('textbox', { name: enUS['agent.channels.wechat.chatIds'] })
    await user.type(chatIds, 'chat-1, chat-2')
    await user.tab()
    expect(channelMocks.updateChannel).toHaveBeenCalledWith('channel-1', {
      configPatch: { allowed_chat_ids: ['chat-1', 'chat-2'] }
    })
  })

  it('creates WeChat channels active so binding an agent can start QR login', async () => {
    channelMocks.channels = []
    channelMocks.createChannel.mockResolvedValue({
      id: 'new-wechat-channel',
      type: 'wechat',
      name: 'WeChat',
      config: wechatConfig,
      isActive: true
    })
    render(<ChannelsSettings />)

    await userEvent.setup().click(screen.getByRole('button', { name: 'WeChat' }))

    await waitFor(() => {
      expect(channelMocks.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'wechat',
          config: wechatConfig,
          isActive: true
        })
      )
    })
  })
})
