import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CherryCloudQuotaNotice } from '../CherryCloudQuotaNotice'

const { execute, openSettingsTab, startCherryCloudSubscription } = vi.hoisted(() => ({
  execute: vi.fn(),
  openSettingsTab: vi.fn(),
  startCherryCloudSubscription: vi.fn()
}))

vi.mock('@renderer/hooks/command', () => ({ useCommandRuntime: () => ({ execute }) }))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab }))
vi.mock('@renderer/services/cherryCloudSubscription', () => ({ startCherryCloudSubscription }))

const request = vi.mocked(window.api.ipcApi.request)
beforeEach(() => vi.clearAllMocks())

describe('CherryCloudQuotaNotice', () => {
  it('explains the daily free limit and starts a subscription from it', async () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'quota_exhausted', isFreeModel: true, isSubscribed: false }} />
    )

    expect(screen.getByText('这是免费模型，每天有使用次数限制，请明天再试或切换订阅模型')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '去订阅' }))

    expect(startCherryCloudSubscription).toHaveBeenCalledOnce()
  })

  it('opens usage settings and switches models from a paid quota notice', async () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'quota_exhausted', isFreeModel: false, isSubscribed: true }} />
    )

    expect(screen.getByText('套餐额度已用完，待重置')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '查看用量' }))
    await userEvent.click(screen.getByRole('button', { name: '切换模型' }))

    expect(openSettingsTab).toHaveBeenCalledWith('/settings/profile')
    expect(execute).toHaveBeenCalledWith('chat.model.select')
    expect(startCherryCloudSubscription).not.toHaveBeenCalled()
  })

  it('asks a signed-out user to sign in', async () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'sign_in_required', isFreeModel: false, isSubscribed: false }} />
    )

    expect(screen.getByText('登录 CherryAI 后才能使用此模型')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(request).toHaveBeenCalledWith('cherry_cloud.login.start', undefined)
    expect(startCherryCloudSubscription).not.toHaveBeenCalled()
  })

  it('offers only a model switch for a delisted model', async () => {
    render(
      <CherryCloudQuotaNotice exhaustion={{ reason: 'model_delisted', isFreeModel: false, isSubscribed: false }} />
    )

    expect(screen.getByText('该模型已下架，请切换模型')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '去订阅' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '登录' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '切换模型' }))
    expect(execute).toHaveBeenCalledWith('chat.model.select')
  })

  it('sends an unauthorized AMD model to the AMD entry, never to a subscription', async () => {
    render(
      <CherryCloudQuotaNotice
        exhaustion={{
          reason: 'amd_activation_required',
          cloudModelId: 'amd/qwen',
          isFreeModel: true,
          isSubscribed: false
        }}
      />
    )

    expect(screen.getByText('登录 AMD 授权后即可免费使用')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'AMD 授权' }))

    expect(request).toHaveBeenCalledWith('cherry_cloud.amd_entry.open', { modelId: 'amd/qwen' })
    expect(startCherryCloudSubscription).not.toHaveBeenCalled()
  })

  it.each([
    ['subscription_required', '订阅后才能使用该模型', true],
    ['not_in_plan', '当前套餐不包含该模型', false]
  ] as const)(
    'explains a locked model (%s) and offers a subscription only when it helps',
    async (reason, text, offers) => {
      render(<CherryCloudQuotaNotice exhaustion={{ reason, isFreeModel: false, isSubscribed: !offers }} />)

      expect(screen.getByText(text)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '去订阅' }) !== null).toBe(offers)
      await userEvent.click(screen.getByRole('button', { name: '切换模型' }))
      expect(execute).toHaveBeenCalledWith('chat.model.select')
    }
  )
})

it('offers no purchase or login while quota subscription facts are unknown', () => {
  render(
    <CherryCloudQuotaNotice exhaustion={{ reason: 'quota_exhausted', isFreeModel: true, isSubscribed: undefined }} />
  )
  expect(screen.queryByRole('button', { name: '去订阅' })).toBeNull()
  expect(screen.queryByRole('button', { name: '登录' })).toBeNull()
})

it.each(['loading', 'error', 'stale'] as const)('keeps %s session/plan facts neutral', (state) => {
  const { container } = render(
    <CherryCloudQuotaNotice exhaustion={{ reason: 'unknown', state, isFreeModel: false, isSubscribed: undefined }} />
  )
  expect(screen.queryByRole('button', { name: '登录' })).toBeNull()
  expect(screen.queryByRole('button', { name: '去订阅' })).toBeNull()
  expect(screen.queryByText('当前套餐不包含该模型')).toBeNull()

  if (state === 'stale') {
    expect(screen.queryByRole('status')).toBeNull()
    expect(container.querySelector('[data-ui="chat.composer.quota-notice"]')).toBeNull()
    expect(screen.queryByText('加载中...')).toBeNull()
    return
  }

  const notice = screen.getByRole('status')
  expect(notice).toHaveAttribute('data-ui', 'chat.composer.quota-notice')
  expect(within(notice).getByRole('button', { name: '切换模型' })).toBeInTheDocument()
  if (state === 'loading') {
    expect(within(notice).getByText('加载中...')).toBeInTheDocument()
  } else {
    expect(within(notice).getByText('未知错误')).toBeInTheDocument()
    expect(within(notice).queryByText('加载中...')).toBeNull()
  }
})
