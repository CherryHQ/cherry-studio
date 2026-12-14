import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

vi.mock('@renderer/i18n/resolver', () => ({
  default: { t: (key: string) => enUS[key as keyof typeof enUS] ?? key }
}))

import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

import { toast } from '../toast'

afterEach(() => toast.closeAll())

describe.each(['bare', 'Responses'])('%s Work gateway', (format) => {
  it.each([
    [
      400,
      'bad_request',
      '{"error":{"message":"No pool key with enough balance for this request. Retry shortly.","type":"server_error","code":"bad_request"}}',
      'No pool key with enough balance for this request. Retry shortly.'
    ],
    [
      403,
      'permission',
      '{"type":"error","error":{"type":"permission_error","code":"AMD_ACCESS_DENIED","message":"AMD denied access to this model."}}',
      'AMD denied access to this model.'
    ],
    [
      403,
      'quota',
      '{"error":{"type":"new_api_error","message":"insufficient user quota, remaining balance: $0.000000 (request id: <redacted>)"},"type":"error"}',
      'insufficient user quota, remaining balance: $0.000000 (request id: <redacted>)'
    ]
  ] as const)('shows the %i %s diagnosis and provider message', (status, category, body, detail) => {
    const rejection =
      format === 'bare' ? `${status}: ${body}` : `cherry-gateway/${'a'.repeat(64)} API error (${status}): ${body}`
    const key = toast.errorFromException({ name: 'Error', message: rejection })
    expect(toast.getToastQueue().toasts.find((item) => item.key === key)).toMatchObject({
      title: enUS[`error.diagnosis.${category}`],
      details: detail
    })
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

describe('provider sign-in toasts', () => {
  // #26943: the Cherry AI pre-flight refusal carries the provider sign-in identity; its sign-in lives in
  // Account settings, so the configure action follows the classification instead of the provider page.
  const signInRefusal = (providerId: string) => ({
    name: 'ModelUnavailableError',
    message: 'Sign in to Cherry AI to use this model',
    stack: null,
    cause: null,
    i18nKey: 'chat.provider_sign_in_required',
    providerId,
    streamStage: 'response-stream'
  })

  beforeEach(() => vi.mocked(openSettingsTab).mockClear())

  it('sends a Cherry AI sign-in refusal to Account settings', async () => {
    const key = toast.errorFromException(signInRefusal('cherryai'), { provider: { id: 'cherryai', name: 'CherryAI' } })

    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.title).toBe(enUS['chat.input.quota_notice.sign_in_required'])
    expect(shown.action?.label).toBe(enUS['toast.error.configure'])
    await shown.action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/profile')
  })

  it('keeps another provider sign-in refusal on its provider settings page', async () => {
    const key = toast.errorFromException(signInRefusal('openai'), { provider: { id: 'openai', name: 'OpenAI' } })

    await toast
      .getToastQueue()
      .toasts.find((item) => item.key === key)!
      .action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/provider?id=openai')
  })
})
