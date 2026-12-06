import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import type { AvailableChannel } from '@renderer/components/channel/channelTypes'

import ChannelDetail from '../ChannelDetail'

const channelMocks = vi.hoisted(() => ({
  channels: [] as Array<Record<string, unknown>>,
  createChannel: vi.fn(),
  updateChannel: vi.fn(),
  deleteChannel: vi.fn(),
  mutate: vi.fn()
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
    t: (key: string) => key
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
    Badge: passthrough('span'),
    Button: ({ children, onClick, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button type="button" onClick={onClick} {...props}>
        {children}
      </button>
    ),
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
    Dialog: ({
      children,
      open,
      onOpenChange
    }: {
      children?: React.ReactNode
      open?: boolean
      onOpenChange?: (open: boolean) => void
    }) => (
      <div data-open={open}>
        {children}
        {open && onOpenChange && <button type="button" aria-label="close dialog" onClick={() => onOpenChange(false)} />}
      </div>
    ),
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('p'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('h2'),
    EmptyState: ({ description }: { description?: React.ReactNode }) => <div>{description}</div>,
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
    Tooltip: ({ children, title }: { children?: React.ReactNode; title?: React.ReactNode }) => (
      <div data-testid="tooltip">
        {children}
        {title && <span>{title}</span>}
      </div>
    )
  }
})

describe('ChannelDetail', () => {
  const channelDef: AvailableChannel = {
    type: 'telegram',
    name: 'Telegram',
    titleKey: 'agent.channels.telegram.title',
    description: 'agent.channels.telegram.description',
    available: true,
    defaultConfig: { bot_token: '', allowed_chat_ids: [] }
  }
  const feishuChannelDef: AvailableChannel = {
    type: 'feishu',
    name: 'Feishu',
    titleKey: 'agent.channels.feishu.title',
    description: 'agent.channels.feishu.description',
    available: true,
    defaultConfig: {
      app_id: '',
      app_secret: '',
      encrypt_key: '',
      verification_token: '',
      allowed_chat_ids: [],
      domain: 'feishu'
    }
  }
  const wechatChannelDef: AvailableChannel = {
    type: 'wechat',
    name: 'WeChat',
    titleKey: 'agent.channels.wechat.title',
    description: 'agent.channels.wechat.description',
    available: true,
    defaultConfig: { token_path: '', allowed_chat_ids: [] }
  }
  const qqChannelDef: AvailableChannel = {
    type: 'qq',
    name: 'QQ',
    titleKey: 'agent.channels.qq.title',
    description: 'agent.channels.qq.description',
    available: true,
    defaultConfig: { app_id: '', client_secret: '', allowed_chat_ids: [] }
  }

  beforeEach(() => {
    vi.clearAllMocks()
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

  it('creates new channels inactive so empty default credentials pass server validation', async () => {
    channelMocks.createChannel.mockResolvedValue({ id: 'channel-2' })
    render(<ChannelDetail channelDef={channelDef} />)

    fireEvent.click(screen.getByText('agent.channels.add'))

    await waitFor(() => {
      expect(channelMocks.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'telegram',
          config: channelDef.defaultConfig,
          isActive: false
        })
      )
    })
  })

  it('passes independent WeCom field patches through the settings save boundary', async () => {
    const config = { bot_id: 'old-bot', secret: 'old-secret', allowed_chat_ids: [], allowed_user_ids: [] }
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'wecom', config, isActive: false }]
    render(<ChannelDetail channelDef={{ ...channelDef, type: 'wecom', name: 'WeCom', defaultConfig: config }} />)
    const tooltip = await screen.findByText('common.edit')
    fireEvent.click(within(tooltip.closest('[data-testid="tooltip"]') as HTMLElement).getByRole('button'))
    for (const [key, value] of [
      ['botId', 'new-bot'],
      ['secret', ' secret ']
    ]) {
      const input = await screen.findByLabelText(`agent.channels.wecom.${key}`)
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
    render(<ChannelDetail channelDef={channelDef} />)

    const editTooltip = await screen.findByText('common.edit')
    const editButton = within(editTooltip.closest('[data-testid="tooltip"]') as HTMLElement).getByRole('button')
    await user.click(editButton)

    await screen.findByDisplayValue('Telegram channel')
    await user.click(screen.getByText('agent.settings.tooling.permissionMode.bypassPermissions.title'))

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(channelMocks.updateChannel).not.toHaveBeenCalledWith('channel-1', {
      permissionMode: 'bypassPermissions'
    })

    await user.click(screen.getByText('agent.settings.tooling.permissionMode.fullAccessConfirm.confirm'))

    expect(channelMocks.updateChannel).toHaveBeenCalledWith('channel-1', {
      permissionMode: 'bypassPermissions'
    })
  })

  it('drops a pending Full Access confirmation when another window changes the mode', async () => {
    const user = userEvent.setup()
    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'default' }]
    const { rerender } = render(<ChannelDetail channelDef={channelDef} />)

    const editTooltip = await screen.findByText('common.edit')
    const editButton = within(editTooltip.closest('[data-testid="tooltip"]') as HTMLElement).getByRole('button')
    await user.click(editButton)

    await screen.findByDisplayValue('Telegram channel')
    await user.click(screen.getByText('agent.settings.tooling.permissionMode.bypassPermissions.title'))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'plan' }]
    rerender(<ChannelDetail channelDef={channelDef} />)

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(channelMocks.updateChannel).not.toHaveBeenCalledWith('channel-1', {
      permissionMode: 'bypassPermissions'
    })
  })

  it('drops a pending Full Access confirmation when another mode is chosen', async () => {
    const user = userEvent.setup()
    channelMocks.channels = [{ ...channelMocks.channels[0], permissionMode: 'default' }]
    render(<ChannelDetail channelDef={channelDef} />)

    const editTooltip = await screen.findByText('common.edit')
    const editButton = within(editTooltip.closest('[data-testid="tooltip"]') as HTMLElement).getByRole('button')
    await user.click(editButton)

    await screen.findByDisplayValue('Telegram channel')
    await user.click(screen.getByText('agent.settings.tooling.permissionMode.bypassPermissions.title'))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    await user.click(screen.getByText('agent.settings.tooling.permissionMode.auto.title'))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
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
    const { rerender } = render(<ChannelDetail channelDef={feishuChannelDef} />)
    await user.click(await screen.findByRole('button', { name: 'common.edit' }))

    const mentionSwitch = await screen.findByRole('switch', { name: 'agent.channels.feishu.mentionOnlyLabel' })
    expect(mentionSwitch).toHaveAttribute('aria-checked', 'true')
    await user.click(mentionSwitch)
    await waitFor(() => {
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { mention_only: false }
      })
    })

    const savedChannel = await channelMocks.updateChannel.mock.results.at(-1)!.value
    channelMocks.channels = [savedChannel]
    rerender(<ChannelDetail channelDef={feishuChannelDef} />)
    const reloadedSwitch = screen.getByRole('switch', { name: 'agent.channels.feishu.mentionOnlyLabel' })
    expect(reloadedSwitch).toHaveAttribute('aria-checked', 'false')
    await user.click(reloadedSwitch)
    await waitFor(() => {
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { mention_only: true }
      })
    })
  })

  it('defaults Feishu reply-in-thread to off for legacy configs and persists toggles', async () => {
    const user = userEvent.setup()
    const config = {
      app_id: 'app-id',
      app_secret: 'app-secret',
      encrypt_key: 'encrypt-key',
      verification_token: 'verification-token',
      domain: 'feishu',
      allowed_chat_ids: ['chat-1']
    }
    channelMocks.channels = [{ ...channelMocks.channels[0], type: 'feishu', config }]
    channelMocks.updateChannel.mockImplementationOnce(async (_id, patch) => ({
      ...channelMocks.channels[0],
      config: { ...config, ...patch.configPatch }
    }))
    const { rerender } = render(<ChannelDetail channelDef={feishuChannelDef} />)
    await user.click(await screen.findByRole('button', { name: 'common.edit' }))

    const threadSwitch = await screen.findByRole('switch', { name: 'agent.channels.feishu.replyInThreadLabel' })
    expect(threadSwitch).toHaveAttribute('aria-checked', 'false')
    await user.click(threadSwitch)
    await waitFor(() => {
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { reply_in_thread: true }
      })
    })

    const savedChannel = await channelMocks.updateChannel.mock.results.at(-1)!.value
    channelMocks.channels = [savedChannel]
    rerender(<ChannelDetail channelDef={feishuChannelDef} />)
    const reloadedSwitch = screen.getByRole('switch', { name: 'agent.channels.feishu.replyInThreadLabel' })
    expect(reloadedSwitch).toHaveAttribute('aria-checked', 'true')
    await user.click(reloadedSwitch)
    await waitFor(() => {
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { reply_in_thread: false }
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
    render(<ChannelDetail channelDef={feishuChannelDef} />)
    await user.click(await screen.findByRole('button', { name: 'common.edit' }))

    try {
      const secretInput = screen.getByPlaceholderText('agent.channels.feishu.appSecretPlaceholder')
      await user.clear(secretInput)
      await user.type(secretInput, 'new-secret')
      await user.tab()
      expect(channelMocks.updateChannel).toHaveBeenCalledWith('channel-1', {
        configPatch: { app_secret: 'new-secret' }
      })

      await user.click(screen.getByRole('switch', { name: 'agent.channels.feishu.mentionOnlyLabel' }))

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
    render(<ChannelDetail channelDef={qqChannelDef} />)
    await user.click(await screen.findByRole('button', { name: 'common.edit' }))

    await user.type(screen.getByPlaceholderText('agent.channels.qq.chatIdsPlaceholder'), 'chat-1')
    await user.click(screen.getByRole('switch', { name: 'agent.channels.qq.mentionOnlyLabel' }))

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
    render(<ChannelDetail channelDef={feishuChannelDef} />)
    await user.click(await screen.findByRole('button', { name: 'common.edit' }))

    try {
      await user.click(screen.getByRole('switch', { name: 'agent.channels.feishu.mentionOnlyLabel' }))
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { mention_only: false }
      })

      const secretInput = screen.getByPlaceholderText('agent.channels.feishu.appSecretPlaceholder')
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

      await user.click(screen.getByRole('button', { name: 'agent.channels.feishu.domainLark' }))
      expect(channelMocks.updateChannel).toHaveBeenLastCalledWith('channel-1', {
        configPatch: { domain: 'lark' }
      })

      const chatIdsInput = screen.getByPlaceholderText('agent.channels.feishu.chatIdsPlaceholder')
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
    render(<ChannelDetail channelDef={channelDef} />)

    const editTooltip = await screen.findByText('common.edit')
    fireEvent.click(within(editTooltip.closest('[data-testid="tooltip"]') as HTMLElement).getByRole('button'))
    await screen.findByDisplayValue('Telegram channel')

    expect(screen.getByText('agent.settings.tooling.permissionMode.acceptEdits.title')).toBeInTheDocument()
    expect(screen.queryByText('agent.settings.tooling.permissionMode.plan.title')).not.toBeInTheDocument()
  })

  it('sends null permissionMode when clearing an existing override to inherit', async () => {
    render(<ChannelDetail channelDef={channelDef} />)

    const editTooltip = await screen.findByText('common.edit')
    const editButton = within(editTooltip.closest('[data-testid="tooltip"]') as HTMLElement).getByRole('button')
    fireEvent.click(editButton)

    const nameInput = await screen.findByDisplayValue<HTMLInputElement>('Telegram channel')
    expect(nameInput).toHaveFocus()
    expect(nameInput.selectionStart).toBe(nameInput.selectionEnd)

    fireEvent.click(screen.getByText('agent.channels.security.inheritFromAgentMode'))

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
      config: feishuChannelDef.defaultConfig,
      isActive: true
    })
    render(<ChannelDetail channelDef={feishuChannelDef} />)

    fireEvent.click(screen.getByText('agent.channels.add'))

    await waitFor(() => {
      expect(channelMocks.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'feishu',
          config: feishuChannelDef.defaultConfig,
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
      render(<ChannelDetail channelDef={channelDef} />)
      fireEvent.click(screen.getByRole('button', { name: 'agent.channels.logs' }))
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
      render(<ChannelDetail channelDef={channelDef} />)
      const [firstLogs, secondLogs] = screen.getAllByRole('button', { name: 'agent.channels.logs' })

      fireEvent.click(firstLogs)
      await waitFor(() => expect(pendingLogs.has('channel-1')).toBe(true))
      fireEvent.click(screen.getByRole('button', { name: 'close dialog' }))
      fireEvent.click(secondLogs)
      await waitFor(() => expect(pendingLogs.has('channel-2')).toBe(true))

      await act(async () => pendingLogs.get('channel-2')?.([logEntry('channel-2', 2, 'second channel entry')]))
      await act(async () => pendingLogs.get('channel-1')?.([logEntry('channel-1', 1, 'first channel entry')]))

      expect(screen.getByText('second channel entry')).toBeInTheDocument()
      expect(screen.queryByText('first channel entry')).not.toBeInTheDocument()
    })
  })

  it('creates WeChat channels active so binding an agent can start QR login', async () => {
    channelMocks.channels = []
    channelMocks.createChannel.mockResolvedValue({
      id: 'new-wechat-channel',
      type: 'wechat',
      name: 'WeChat',
      config: wechatChannelDef.defaultConfig,
      isActive: true
    })
    render(<ChannelDetail channelDef={wechatChannelDef} />)

    fireEvent.click(screen.getByText('agent.channels.add'))

    await waitFor(() => {
      expect(channelMocks.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'wechat',
          config: wechatChannelDef.defaultConfig,
          isActive: true
        })
      )
    })
  })
})
