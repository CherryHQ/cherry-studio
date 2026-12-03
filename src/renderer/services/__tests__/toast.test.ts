import { afterEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))

vi.mock('@renderer/i18n/resolver', () => ({
  default: { t: (key: string) => enUS[key as keyof typeof enUS] ?? key }
}))

import { toast } from '../toast'

afterEach(() => toast.closeAll())

describe('DSH gateway model configuration toasts', () => {
  const refusal = {
    name: 'Error',
    message: 'pi-ai provider "cherry-studio-codemate-gateway" has no configured model "radeon-cloud:DeepSeek-V4-Flash"',
    stack: null,
    streamStage: 'response-stream'
  }

  it('shows a warning with the gateway route and model ID without provider context', () => {
    const key = toast.errorFromException(refusal)

    expect(toast.getToastQueue().toasts.find((item) => item.key === key)).toMatchObject({
      type: 'warning',
      title: enUS['error.diagnosis.native_model.summary'],
      description: 'cherry-studio-codemate-gateway · radeon-cloud:DeepSeek-V4-Flash',
      details: refusal.message,
      action: undefined
    })
  })

  it.each([
    {
      scenario: 'ACP refusal with a bracketed model ID',
      error: {
        ...refusal,
        message:
          'Internal error\npi-ai provider "cherry-studio-codemate-gateway" has no configured model "anthropic:claude-opus-4-6[1m]"'
      },
      modelId: 'anthropic:claude-opus-4-6[1m]'
    },
    {
      scenario: 'app-owned saved-selection failure',
      error: {
        ...refusal,
        message: 'The selected DeepSeek Harness model is disabled',
        i18nKey: 'diagnosis.native_model.summary',
        provider: 'cherry-studio-codemate-gateway',
        modelId: 'radeon-cloud:DeepSeek-V4-Flash'
      },
      modelId: 'radeon-cloud:DeepSeek-V4-Flash'
    }
  ])('shows the gateway route and model ID for a $scenario', ({ error, modelId }) => {
    const key = toast.errorFromException(error)

    expect(toast.getToastQueue().toasts.find((item) => item.key === key)).toMatchObject({
      type: 'warning',
      title: enUS['error.diagnosis.native_model.summary'],
      description: `cherry-studio-codemate-gateway · ${modelId}`
    })
  })

  it('keeps the caller-provided network diagnosis and description', () => {
    const key = toast.errorFromException(refusal, { category: 'network' })

    expect(toast.getToastQueue().toasts.find((item) => item.key === key)).toMatchObject({
      title: enUS['error.diagnosis.network'],
      description: undefined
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
