import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ToastViewport } from '@cherrystudio/ui'
import enUS from '@renderer/i18n/locales/en-us.json'
import esES from '@renderer/i18n/locales/es-es.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import i18n from '@renderer/i18n/resolver'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

vi.mock('@renderer/services/toast', (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui', async () => import('@cherrystudio/ui/components/primitives/toast'))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

vi.mock('@renderer/i18n/resolver', async () => ({ default: (await import('i18next')).createInstance() }))

import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

import { toast } from '../toast'

beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: enUS }, es: { translation: esES }, zh: { translation: zhCN } },
    keySeparator: false
  })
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

it('warns only for tagged output limits and keeps the runtime message in details', () => {
  const message = 'Incomplete response returned, reason: max_output_tokens'
  const tagged = toast.errorFromException({ name: 'Error', message, i18nKey: 'output_token_limit_reached' })
  const ordinary = toast.errorFromException({ name: 'Error', message })
  const { toasts } = toast.getToastQueue()
  expect(toasts.find((item) => item.key === tagged)).toMatchObject({
    type: 'warning',
    title: enUS['error.output_token_limit_reached'],
    details: message
  })
  expect(toasts.find((item) => item.key === ordinary)).toMatchObject({ type: 'error', title: message })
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

// Observed in 2.2.10: "对话命名失败: Cherry Cloud model is unavailable" mixed languages in one toast.
describe('operation-titled error toasts', () => {
  const providerFailure = (message: string) =>
    new IpcError(aiErrorCodes.AI_REQUEST_FAILED, message, { name: 'ModelUnavailableError', message, stack: null })

  it.each([
    ['Cherry Cloud model is unavailable', 'error.diagnosis.model'],
    ['Cherry Cloud model availability could not be refreshed', 'error.diagnosis.unknown']
  ] as const)('shows "%s" as the operation and a localized cause, raw text only in details', async (message, cause) => {
    await i18n.changeLanguage('zh')
    const title = zhCN['message.error.fetchTopicName']
    const key = toast.errorFromException(providerFailure(message), { title })

    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.title).toBe(title)
    expect(shown.description).toBe(zhCN[cause])
    expect(shown.details).toBe(message)
  })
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
      const detailsLabel = enUS['error.diagnosis.view_details']
      render(createElement(ToastViewport, { labels: { details: detailsLabel } }))

      const shown = within(screen.getByRole('alert'))
      expect(shown.queryByText(detailsLabel)).not.toBeInTheDocument()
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

  it('keeps another provider sign-in refusal on its provider settings page', async () => {
    const key = toast.errorFromException(signInRefusal('openai'), { provider: { id: 'openai', name: 'OpenAI' } })

    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.action?.label).toBe(enUS['toast.error.configure'])
    await shown.action!.onClick()
    expect(openSettingsTab).toHaveBeenCalledExactlyOnceWith('/settings/provider?id=openai')
  })
})

describe('agent session edit failure toasts (#29758)', () => {
  it.each([
    { detail: undefined, expected: enUS['agent.session.error.busy'] },
    { detail: 'active_turn', expected: enUS['agent.session.error.busy'] },
    { detail: 'closing', expected: enUS['agent.session.error.closing'] },
    { detail: 'edit_in_progress', expected: enUS['agent.session.error.edit_in_progress'] },
    { detail: 'workspace_change', expected: enUS['agent.session.error.workspace_change'] }
  ] as const)(
    'maps busy ($detail) to localized actionable warning copy instead of bare busy',
    ({ detail, expected }) => {
      const key = toast.errorFromException(
        new IpcError(
          aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED,
          'busy',
          detail ? { reason: 'busy', detail } : { reason: 'busy' }
        )
      )
      const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
      expect(shown.type).toBe('warning')
      expect(shown.title).toBe(expected)
      expect(shown.title).not.toBe('busy')
      expect(shown.details).toContain(aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED)
      expect(shown.details).toContain('reason: busy')
      if (detail) expect(shown.details).toContain(`detail: ${detail}`)
    }
  )

  it('maps close_failed to localized actionable error copy with optional retry action', async () => {
    const retry = vi.fn().mockResolvedValue(false)
    const key = toast.errorFromException(
      new IpcError(aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED, 'close_failed', { reason: 'close_failed' }),
      { actions: { retry } }
    )
    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.type).toBe('error')
    expect(shown.title).toBe(enUS['agent.session.error.close_failed'])
    expect(shown.title).not.toBe('close_failed')
    expect(shown.action?.label).toBe(enUS['toast.error.retry'])
    await shown.action!.onClick()
    expect(retry).toHaveBeenCalledOnce()
  })

  it.each([
    'attachment_unavailable',
    'checkpoint_unsupported',
    'history_changed',
    'input_unsupported',
    'invalid_target',
    'runtime_unsupported'
  ] as const)('maps %s to its localized edit error copy', (reason) => {
    const key = toast.errorFromException(new IpcError(aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED, reason, { reason }))
    const shown = toast.getToastQueue().toasts.find((item) => item.key === key)!
    expect(shown.type).toBe('warning')
    expect(shown.title).toBe(enUS[`agent.edit_resend.error.${reason}`])
  })
})
