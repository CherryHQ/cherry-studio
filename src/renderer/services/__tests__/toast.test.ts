import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ToastViewport } from '@cherrystudio/ui'
import enUS from '@renderer/i18n/locales/en-us.json'
import esES from '@renderer/i18n/locales/es-es.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import i18n from '@renderer/i18n/resolver'
import { LocalizedToastError } from '@renderer/utils/errorToast'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

vi.mock('@renderer/i18n/resolver', async () => ({ default: (await import('i18next')).createInstance() }))

import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

import { appErrorContextService } from '../AppErrorContextService'
import { presentedRouteService } from '../PresentedRouteService'
import { toast } from '../toast'

beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: enUS }, es: { translation: esES }, zh: { translation: zhCN } },
    keySeparator: false
  })
})

beforeEach(() => {
  MockCacheUtils.resetMocks()
})

afterEach(async () => {
  act(() => toast.closeAll())
  await i18n.changeLanguage('en')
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

  it('titles a Cherry AI plan quota rejection and shows the plan wording on the second line', () => {
    const planText = '套餐「Cherry Plus」额度已耗尽或不足以完成本次请求，建议 30天8小时后重试。'
    const failure = {
      name: 'Error',
      message: `429: ${JSON.stringify({ message: planText, type: 'rate_limit_error' })}`,
      statusCode: 429,
      providerErrorCategory: 'quota'
    }
    const key = toast.errorFromException(failure, {
      provider: { id: 'cherryai-subscription', name: 'CherryAI' },
      modelName: 'DeepSeek V4.1 Flash'
    })

    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)
    expect(shown).toMatchObject({
      title: enUS['models.detail.quota_insufficient_for_request'],
      description: planText,
      action: undefined,
      cause: failure
    })
  })

  it('titles an unclassified error generically and keeps its raw text only in the detail', () => {
    const raw = "ENOENT: no such file or directory, open '/Users/alice/notes.md'"
    const failure = new Error(raw)
    const key = toast.errorFromException(failure, { provider: { id: 'acme', name: 'Acme' } })

    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.title).toBe(enUS['toast.error.unexpected'])
    expect(shown.description).toBe(`Acme · ${enUS['toast.error.interrupted']}`)
    expect(shown.cause).toBe(failure)
  })

  it('titles a failure with the caller operation and moves a classified diagnosis to the description', () => {
    const failure = new Error('ipc handler threw')
    const summarized = toast.errorFromException(failure, { title: 'Failed to send message' })
    const classified = toast.errorFromException(
      { name: 'Error', message: 'fetch failed' },
      { key: 'classified', title: 'Failed to send message' }
    )

    const { toasts } = toast.getToastQueue()
    expect(toasts.find((item) => item.key === summarized)).toMatchObject({
      title: 'Failed to send message',
      cause: failure
    })
    expect(toasts.find((item) => item.key === classified)).toMatchObject({
      title: 'Failed to send message',
      description: enUS['error.diagnosis.network']
    })
  })

  it('titles a recovery failure with its own localized summary and keeps the raw cause', async () => {
    const raw = new Error('Enablement unavailable')
    const key = toast.errorFromException(
      { name: 'Error', message: 'fetch failed' },
      {
        title: 'Original summary',
        actions: {
          retry: () => Promise.reject(new LocalizedToastError('Connected, but enabling failed', { cause: raw }))
        }
      }
    )

    await toast
      .getToastQueue()
      .toasts.find((item) => item.key === key)!
      .action!.onClick()

    expect(toast.getToastQueue().toasts.find((item) => item.key === key)).toMatchObject({
      type: 'error',
      title: 'Connected, but enabling failed',
      cause: raw
    })
  })
})

it('warns only for tagged output limits and keeps the runtime message in the cause', () => {
  const message = 'Incomplete response returned, reason: max_output_tokens'
  const taggedError = { name: 'Error', message, i18nKey: 'output_token_limit_reached' }
  const tagged = toast.errorFromException(taggedError)
  const ordinary = toast.errorFromException({ name: 'Error', message })
  const { toasts } = toast.getToastQueue()
  expect(toasts.find((item) => item.key === tagged)).toMatchObject({
    type: 'warning',
    title: enUS['error.output_token_limit_reached'],
    cause: taggedError
  })
  expect(toasts.find((item) => item.key === ordinary)).toMatchObject({
    type: 'error',
    title: enUS['toast.error.unexpected']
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

describe('error toast origin', () => {
  const contextOf = (key: string) => {
    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    return appErrorContextService.contextForHostError(String(shown.occurrence), shown)
  }

  it('attributes a generic exception to the route it was shown on, and a provider failure to the provider', () => {
    presentedRouteService.recordPresentedRoute('/files')

    expect(contextOf(toast.errorFromException(new Error('disk full'))).source).toBe('/files')
    expect(
      contextOf(toast.errorFromException(new Error('upstream down'), { provider: { id: 'acme', name: 'Acme' } })).source
    ).toBe('provider')
  })
})

// Observed in 2.2.10: "对话命名失败: Cherry Cloud model is unavailable" mixed languages in one toast.
describe('operation-titled error toasts', () => {
  const providerFailure = (message: string) =>
    new IpcError(aiErrorCodes.AI_REQUEST_FAILED, message, { name: 'ModelUnavailableError', message, stack: null })

  it.each([
    ['Cherry Cloud model is unavailable', 'error.diagnosis.model'],
    ['Cherry Cloud model availability could not be refreshed', 'error.diagnosis.unknown']
  ] as const)(
    'shows "%s" as the operation and a localized cause, raw text only in the cause',
    async (message, cause) => {
      await i18n.changeLanguage('zh')
      const title = zhCN['message.error.fetchTopicName']
      const failure = providerFailure(message)
      const key = toast.errorFromException(failure, { title })

      const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
      expect(shown.title).toBe(title)
      expect(shown.description).toBe(zhCN[cause])
      expect(`${shown.title} ${shown.description}`).not.toContain(message)
      expect(shown.cause).toBe(failure)
    }
  )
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

  it.each(['cherryai', 'cherryai-subscription'])(
    'offers Account settings without repeating the %s sign-in prompt',
    async (id) => {
      const user = userEvent.setup()
      toast.errorFromException(signInRefusal(id), { provider: { id, name: 'CherryAI' }, modelName: 'Qwen' })
      render(createElement(ToastViewport))

      const shown = within(screen.getByRole('alert'))
      expect(shown.getAllByText(enUS['chat.input.quota_notice.sign_in_required'])).toHaveLength(1)
      expect(shown.getByText(enUS['chat.input.quota_notice.sign_in_required'])).toBeVisible()
      await user.click(shown.getByRole('button', { name: 'Open Account settings' }))
      expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/profile')
    }
  )

  it.each([
    ['es', esES['settings.profile.title']],
    ['zh', zhCN['settings.profile.title']]
  ])('names the profile destination in the %s sign-in action', async (language, title) => {
    await i18n.changeLanguage(language)
    const key = toast.errorFromException(signInRefusal('cherryai'), { provider: { id: 'cherryai', name: 'CherryAI' } })

    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.action?.label).toContain(title)
    await shown.action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/profile')
  })

  it.each([
    [{ id: 'openai-oidc', name: 'My gateway' }, 'My gateway'],
    [undefined, enUS['provider.openai-oidc']]
  ])('names the provider to sign in to (context: %o)', (provider, name) => {
    const key = toast.errorFromException(signInRefusal('openai-oidc'), { provider })

    expect(toast.getToastQueue().toasts.find((item) => item.key === key)?.title).toBe(
      `Sign in to ${name} again in Model Providers, then retry.`
    )
  })

  it('keeps another provider sign-in refusal on its provider settings page', async () => {
    const key = toast.errorFromException(signInRefusal('openai'), { provider: { id: 'openai', name: 'OpenAI' } })

    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.action?.label).toBe(enUS['toast.error.configure'])
    await shown.action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/provider?id=openai')
  })
})
