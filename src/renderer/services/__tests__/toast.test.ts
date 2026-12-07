import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))

vi.mock('@renderer/i18n/resolver', () => ({
  default: { t: (key: string) => enUS[key as keyof typeof enUS] ?? key }
}))

vi.mock('../mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

import { openSettingsTab } from '../mainWindowNavigation'
import { toast } from '../toast'

beforeEach(() => vi.mocked(openSettingsTab).mockClear())

afterEach(() => toast.closeAll())

describe('provider authentication toasts', () => {
  it.each([
    ['cherryai-subscription', 401],
    ['cherryai', 401],
    ['cherryai-subscription', 503],
    ['cherryai', 503]
  ])('opens Account settings for %s authentication (HTTP %s)', async (id, statusCode) => {
    const key = toast.errorFromException(
      { name: 'Error', message: 'Request was rejected.', statusCode },
      { provider: { id, name: 'CherryAI' }, ...(statusCode === 503 && { category: 'auth' }) }
    )
    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.title).toBe(enUS['error.diagnosis.cherry_cloud_auth'])
    expect(shown.action?.label).toBe(enUS['error.diagnosis.go_to_account'])
    await shown.action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/profile')
  })

  it('keeps the caller-provided configure action for managed authentication', async () => {
    const configure = vi.fn()
    const key = toast.errorFromException(
      { name: 'Error', statusCode: 401, message: 'Request was rejected.' },
      { provider: { id: 'cherryai-subscription', name: 'CherryAI' }, actions: { configure } }
    )
    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.title).toBe(enUS['error.diagnosis.cherry_cloud_auth'])
    expect(shown.action?.label).toBe(enUS['toast.error.configure'])
    await shown.action!.onClick()
    expect(configure).toHaveBeenCalledOnce()
    expect(openSettingsTab).not.toHaveBeenCalled()
  })

  it.each(['cherryin', 'deepseek', 'openai'])('keeps the HTTP 401 action for %s', async (id) => {
    const key = toast.errorFromException(
      { name: 'Error', statusCode: 401, message: 'Request was rejected.' },
      { provider: { id, name: id } }
    )
    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.title).toBe(enUS['error.diagnosis.auth'])
    expect(shown.action?.label).toBe(enUS['toast.error.configure'])
    await shown.action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith(`/settings/provider?id=${id}`)
  })
})

describe('provider entitlement toasts', () => {
  it('shows permission without a billing action and preserves real quota recovery', () => {
    const provider = { id: 'groq', name: 'Groq' }
    const message = `service_tier auto is not available for this org. You can check your plan at
[Billing - Plans](https://console.groq.com/settings/billing/plans), and upgrade to access the
required service tier.`
    const permissionKey = toast.errorFromException({ name: 'Error', message, statusCode: 400 }, { provider })
    const quotaKey = toast.errorFromException(
      { name: 'Error', message: 'insufficient_quota', statusCode: 429 },
      { provider }
    )
    const { toasts } = toast.getToastQueue()
    expect(toasts.find((item) => item.key === permissionKey)).toMatchObject({
      title: enUS['error.diagnosis.permission'],
      action: undefined
    })
    expect(toasts.find((item) => item.key === quotaKey)).toMatchObject({
      title: enUS['error.diagnosis.quota'],
      action: { label: enUS['toast.error.configure'], onClick: expect.any(Function) }
    })
  })

  it('shows a Cherry AI plan quota rejection in the plan wording without provider settings', () => {
    const planText = '套餐「Cherry Plus」额度已耗尽或不足以完成本次请求，建议 30天8小时后重试。'
    const key = toast.errorFromException(
      {
        name: 'Error',
        message: `429: ${JSON.stringify({ message: planText, type: 'rate_limit_error' })}`,
        statusCode: 429,
        providerErrorCategory: 'quota'
      },
      { provider: { id: 'cherryai-subscription', name: 'CherryAI' }, modelName: 'DeepSeek V4.1 Flash' }
    )

    expect(toast.getToastQueue().toasts.find((item) => item.key === key)).toMatchObject({
      title: enUS['models.detail.quota_insufficient_for_request'],
      details: planText,
      action: undefined
    })
  })
})

it('keeps Cloud rate limits retryable even when their text mentions quota', async () => {
  const retry = vi.fn().mockResolvedValue(false)
  const key = toast.errorFromException(
    { name: 'Error', statusCode: 429, message: '额度不足是另一种错误；本次仅为请求频率过高' },
    { provider: { id: 'cherryai-subscription', name: 'CherryAI' }, actions: { retry } }
  )
  const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
  expect(shown.title).toBe(enUS['error.diagnosis.rate_limit'])
  expect(shown.action?.label).toBe(enUS['toast.error.retry'])
  await shown.action!.onClick()
  expect(retry).toHaveBeenCalledOnce()
})

describe('DSH runtime startup toasts', () => {
  it('renders the runtime-startup guidance and a retry action when the caller supplies one', () => {
    const bareKey = toast.errorFromException({
      name: 'Error',
      message: 'DeepSeek Harness Web UI is unavailable'
    })
    const withRetryKey = toast.errorFromException(
      { name: 'Error', message: 'DeepSeek Harness startup timed out' },
      { actions: { retry: () => undefined } }
    )
    const { toasts } = toast.getToastQueue()
    expect(toasts.find((item) => item.key === bareKey)).toMatchObject({
      title: enUS['error.diagnosis.dsh'],
      action: undefined
    })
    expect(toasts.find((item) => item.key === withRetryKey)).toMatchObject({
      title: enUS['error.diagnosis.dsh'],
      action: { label: enUS['toast.error.retry'], onClick: expect.any(Function) }
    })
  })
})
