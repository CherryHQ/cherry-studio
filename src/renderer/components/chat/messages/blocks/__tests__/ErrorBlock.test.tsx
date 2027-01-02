import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { APICallError } from 'ai'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import type * as labelModule from '@renderer/i18n/label'
import enUS from '@renderer/i18n/locales/en-us.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import type { SerializedError } from '@renderer/types/error'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import type { Provider } from '@shared/data/types/provider'
import { createLocalError } from '@shared/utils/localError'

import {
  createClaudeCodeProcessDiagnostics,
  createClaudeCodeProcessExitError,
  recordClaudeCodeProcessExit
} from '../../../../../../main/ai/runtime/claudeCode/processExitDiagnostics'
// Exercise the desktop serializer before rendering the Work error card.
import { serializeError } from '../../../../../../main/ai/utils/serializeError'
import { OAuthAuthenticationRequiredError } from '../../../../../../main/services/oauth/errors'
import { useMessageErrorActions } from '../../hooks/useMessageErrorActions'
import type { MessageListActions, MessageListItem } from '../../types'
import { MessagePartsScopeProvider } from '../MessagePartsContext'

const mocks = vi.hoisted(() => ({
  actions: {} as MessageListActions,
  i18nKeys: new Set<string>(),
  request: vi.fn(),
  language: 'en',
  translations: new Map<string, string>()
}))

const GO_TO_SETTINGS_LABEL = enUS['error.diagnosis.go_to_settings']
const AI_DIAGNOSIS_LABEL = enUS['error.diagnosis.ai_button']
const AI_DIAGNOSIS_UNAVAILABLE = enUS['error.diagnosis.default_model_unavailable']
const unknownError = { name: 'UnknownError', message: 'unmapped provider failure', stack: null }
const codexModelRejection = {
  name: 'AI_APICallError',
  message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
  statusCode: 400,
  stack: null
}
const defaultModelId = 'custom-provider::custom-model'

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request } }))
vi.mock('@renderer/i18n/resolver', () => ({ default: { t: (key: keyof typeof enUS) => enUS[key] } }))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  )
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({
    setTimeoutTimer: (_key: string, callback: () => void | Promise<void>) => {
      void callback()
    }
  })
}))

vi.mock('@renderer/i18n/label', async (importOriginal) => {
  const actual = await importOriginal<typeof labelModule>()
  return {
    getHttpMessageLabelKey: (status: string) => `HTTP ${status}`,
    getProviderLabelKey: (providerId: string, fallback?: string) =>
      fallback !== undefined ? actual.getProviderLabelKey(providerId, fallback) : providerId
  }
})

vi.mock('react-i18next', () => ({
  Trans: ({
    i18nKey,
    values,
    components
  }: {
    i18nKey: string
    values?: Record<string, string>
    components?: Record<string, React.ReactElement<{ children?: React.ReactNode }>>
  }) => {
    const provider = components?.provider
    // Mirrors react-i18next: a component that carries its own children keeps them, otherwise the
    // <provider> content is the interpolated value. Markup parsing is covered by the real-<Trans> suite.
    const label = provider?.props.children ?? values?.provider
    return (
      <>
        {i18nKey}
        {provider &&
          // eslint-disable-next-line @eslint-react/no-clone-element -- mock reproduces Trans tag interpolation
          React.cloneElement(provider, undefined, label)}
      </>
    )
  },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      let translation = mocks.translations.get(key) ?? key
      if (options) {
        for (const [k, v] of Object.entries(options)) {
          translation = translation.replace(new RegExp(`{{${k}}}`, 'g'), v)
        }
      }
      return translation
    },
    i18n: {
      language: mocks.language,
      exists: (key: string) => mocks.i18nKeys.has(key)
    }
  })
}))

vi.mock('../../MessageListProvider', () => ({
  useMessageListActions: () => mocks.actions
}))

import ErrorBlock from '../ErrorBlock'

const message: MessageListItem = {
  id: 'message-1',
  role: 'assistant',
  topicId: 'topic-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  status: 'success',
  recordedModelId: 'openai::gpt-test',
  model: {
    id: 'gpt-test',
    name: 'GPT Test',
    provider: 'openai'
  }
}

function makeClaudeCodeExitError(
  code: number | null,
  signal: NodeJS.Signals | null = null,
  stderrTail = ''
): SerializedError {
  const diagnostics = createClaudeCodeProcessDiagnostics('diagnostic-ref')
  recordClaudeCodeProcessExit(diagnostics, code, signal, stderrTail)
  return JSON.parse(
    JSON.stringify(serializeError(createClaudeCodeProcessExitError(new Error('original'), diagnostics)))
  )
}

describe('ErrorBlock', () => {
  beforeEach(() => {
    mocks.actions = {}
    mocks.i18nKeys.clear()
    mocks.language = 'en'
    mocks.translations.clear()
    mocks.translations.set('error.diagnosis.go_to_settings', GO_TO_SETTINGS_LABEL)
    mocks.translations.set('error.diagnosis.ai_button', AI_DIAGNOSIS_LABEL)
    mocks.translations.set('HTTP 413', 'Request body too large')
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', true)
    vi.clearAllMocks()
  })

  it.each([enUS, zhCN])('shows model recovery for the Chinese provider rejection (#31126)', (translations) => {
    const detail = '模型不存在: kimi-k3.1-pro-cloud，请调用 /v1/models 查看可用模型'
    const messageText =
      '400: ' + JSON.stringify({ error: { message: detail, type: 'invalid_request_error', param: null, code: null } })
    mocks.translations.set('error.diagnosis.model', translations['error.diagnosis.model'])
    mocks.translations.set('error.diagnosis.bad_request', translations['error.diagnosis.bad_request'])
    mocks.actions.navigateErrorTarget = vi.fn()
    const error = serializeError(Object.assign(new Error(messageText), { reason: 'model-error' }))

    render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)

    expect(screen.getByText(translations['error.diagnosis.model'])).toBeInTheDocument()
    expect(screen.getByText(detail)).toBeInTheDocument()
    expect(screen.queryByText(translations['error.diagnosis.bad_request'])).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(mocks.actions.navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  it.each(['[SQLITE_BUSY] database is locked', 'operation timed out'])(
    'shows the serialized local initialization cause without network guidance (%s)',
    (cause) => {
      const failure = createLocalError(`Pi Durable initialize: native-error — ${cause}`)
      failure.name = 'PiDurableInitializationError'
      const error = JSON.parse(JSON.stringify({ ...serializeError(failure), streamStage: 'response-stream' }))
      render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)

      expect(screen.getByText('error.diagnosis.unknown')).toBeInTheDocument()
      expect(screen.getByText(error.message)).toBeInTheDocument()
      expect(screen.queryByText('error.diagnosis.network')).not.toBeInTheDocument()
      expect(screen.queryByText('error.diagnosis.stream')).not.toBeInTheDocument()
    }
  )

  it('offers an always-visible Retry for a failed assistant reply and does not open the detail on click', async () => {
    const retryFailedMessage = vi.fn(async () => undefined)
    const openErrorDetail = vi.fn()
    mocks.actions = { retryFailedMessage, openErrorDetail }
    render(<ErrorBlock partId="part-1" error={unknownError} message={{ ...message, status: 'error' }} />)

    const retryButton = screen.getByRole('button', { name: 'common.retry' })
    fireEvent.click(retryButton)

    expect(retryFailedMessage).toHaveBeenCalledWith('message-1')
    expect(openErrorDetail).not.toHaveBeenCalled()
    await waitFor(() => expect(retryButton).not.toBeDisabled())
  })

  it('disables Retry while a retry is in flight', () => {
    let finishRetry: (() => void) | undefined
    const retryFailedMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRetry = resolve
        })
    )
    mocks.actions = { retryFailedMessage }
    render(<ErrorBlock partId="part-1" error={unknownError} message={{ ...message, status: 'error' }} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))

    expect(screen.getByRole('button', { name: 'common.retry' })).toBeDisabled()
    finishRetry?.()
  })

  it.each([
    ['successful reply carrying an old error part', { ...message, status: 'success' as const }],
    ['pending reply', { ...message, status: 'pending' as const }],
    ['user message', { ...message, role: 'user' as const, status: 'error' as const }]
  ])('hides Retry for a %s even when the action exists', (_label, failedMessage) => {
    mocks.actions = { retryFailedMessage: vi.fn(async () => undefined) }
    render(<ErrorBlock partId="part-1" error={unknownError} message={failedMessage} />)

    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()
  })

  it('hides Retry when the surface does not provide the retry action', () => {
    mocks.actions = {}
    render(<ErrorBlock partId="part-1" error={unknownError} message={{ ...message, status: 'error' }} />)

    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()
  })

  it('hides Retry for a paused reply and for an error reply without a persisted model id', () => {
    mocks.actions = { retryFailedMessage: vi.fn(async () => undefined) }
    const { rerender } = render(
      <ErrorBlock partId="part-1" error={unknownError} message={{ ...message, status: 'paused' }} />
    )

    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()

    rerender(
      <ErrorBlock
        partId="part-1"
        error={unknownError}
        message={{ ...message, status: 'error', recordedModelId: undefined }}
      />
    )

    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()
  })

  it('hides Retry and offers Regenerate for a failed reply with partial output', async () => {
    const retryFailedMessage = vi.fn(async () => undefined)
    const regenerateMessage = vi.fn(async () => undefined)
    const openErrorDetail = vi.fn()
    mocks.actions = { retryFailedMessage, regenerateMessage, openErrorDetail }
    const partialParts = [
      { type: 'text', text: 'Partial answer' },
      { type: 'data-error', data: { message: 'failed' } }
    ] as any
    render(
      <MessagePartsScopeProvider messageId="message-1" parts={partialParts}>
        <ErrorBlock partId="part-1" error={unknownError} message={{ ...message, status: 'error' }} />
      </MessagePartsScopeProvider>
    )

    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()
    const regenerateButton = screen.getByRole('button', { name: 'common.regenerate' })
    fireEvent.click(regenerateButton)

    expect(regenerateMessage).toHaveBeenCalledWith('message-1')
    expect(retryFailedMessage).not.toHaveBeenCalled()
    expect(openErrorDetail).not.toHaveBeenCalled()
    await waitFor(() => expect(regenerateButton).not.toBeDisabled())
  })

  it('shows Retry (not Regenerate) for a failed reply whose only part is the error', () => {
    const retryFailedMessage = vi.fn(async () => undefined)
    const regenerateMessage = vi.fn(async () => undefined)
    mocks.actions = { retryFailedMessage, regenerateMessage }
    const errorOnlyParts = [{ type: 'data-error', data: { message: 'failed' } }] as any
    render(
      <MessagePartsScopeProvider messageId="message-1" parts={errorOnlyParts}>
        <ErrorBlock partId="part-1" error={unknownError} message={{ ...message, status: 'error' }} />
      </MessagePartsScopeProvider>
    )

    expect(screen.getByRole('button', { name: 'common.retry' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.regenerate' })).not.toBeInTheDocument()
  })

  it.each([undefined, 524, 404])('shows the upstream error diagnosis with status %s', (statusCode) => {
    const reason = 'Upstream model provider is temporarily unavailable. Please try again in a moment.'
    const failure =
      statusCode === undefined
        ? new Error(reason)
        : new APICallError({
            message: reason,
            url: 'https://relay.example/v1/chat/completions',
            requestBodyValues: {},
            statusCode,
            responseBody: JSON.stringify({ error: { message: reason, type: 'server_error', code: 'internal_error' } })
          })
    const error = JSON.parse(JSON.stringify(serializeError(failure)))
    render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)

    expect(
      screen.getByText(statusCode === 404 ? 'error.diagnosis.model' : 'error.diagnosis.server')
    ).toBeInTheDocument()
  })

  it.each([
    ['a gateway HTML page', '<html><h1>403 Forbidden</h1></html>', 'error.diagnosis.gateway_rejected', false],
    ['a provider JSON error', '{"error":{"message":"No access"}}', 'error.diagnosis.permission', true]
  ])('matches the HTTP 403 guidance to %s', (_label, responseBody, heading, hasAdvice) => {
    const failure = new APICallError({
      message: 'Forbidden',
      url: 'https://relay.example/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 403,
      responseBody
    })
    const error = JSON.parse(JSON.stringify(serializeError(failure)))
    render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)

    expect(screen.getByText(heading)).toBeInTheDocument()
    expect(
      screen.queryAllByText('HTTP 403', { exact: false }).some((node) => node.textContent.startsWith('HTTP 403 '))
    ).toBe(hasAdvice)
  })

  it('shows a Pi internal gateway routing refusal instead of stream interruption guidance', () => {
    const detail = 'Provider "deepseek" cannot be routed through the internal gateway for pi agents'
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    render(
      <ErrorBlock
        partId="part-1"
        error={{ name: 'Error', message: detail, stack: null, streamStage: 'response-stream' }}
        message={{ ...message, status: 'error' }}
      />
    )

    expect(screen.getByText('error.diagnosis.unknown')).toBeInTheDocument()
    expect(screen.getByText(detail)).toBeInTheDocument()
    expect(screen.queryByText('error.diagnosis.stream')).not.toBeInTheDocument()
    expect(screen.queryByText('error.diagnosis.network')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
    expect(navigateErrorTarget).not.toHaveBeenCalled()
  })

  it.each([
    'Provider "deepseek" cannot be routed through the internal gateway for pi agents',
    'unsupported request parameter'
  ])('shows bad request guidance and provider settings for a serialized HTTP 400: %s', async (providerMessage) => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    const error = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { type: 'invalid_request_error', message: providerMessage } })
      })
    )

    render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)

    expect(screen.getByText('error.diagnosis.bad_request')).toBeVisible()
    expect(screen.getByText(providerMessage, { exact: false })).toBeVisible()
    const settingsButton = screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL })
    expect(settingsButton).toBeVisible()
    await user.click(settingsButton)
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  it.each([
    'Input token count exceeds the maximum of 4096 tokens',
    'Maximum context length is 8192 tokens. You requested 9000 tokens.',
    'Prompt is too long'
  ])('shows the provider restriction without HTTP 400 reset advice for %s', (detail) => {
    mocks.translations.set('error.diagnosis.context_length', enUS['error.diagnosis.context_length'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])
    const error = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://example.com/v1/responses',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: detail } })
      })
    )

    render(<ErrorBlock partId="part-1" error={error} message={message} />)

    expect(
      screen.getByText(
        'The provider rejected this request because it exceeds the input or context limit. Shorten the input or start a new chat.'
      )
    ).toBeVisible()
    expect(screen.getByText(detail, { exact: false })).toBeVisible()
    expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
  })

  const piRefusal = 'Provider "deepseek" cannot be routed through the internal gateway for pi agents'
  const codexLogin = new OAuthAuthenticationRequiredError(OPENAI_CODEX_PROVIDER_ID)
  const signInHeading = enUS['error.chat.provider_sign_in_required'].replace('{{provider}}', 'OpenAI Codex')

  it('shows the full Pi OAuth quote and opens the reporting provider settings', async () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations = new Map(Object.entries(enUS))
    mocks.translations.set('HTTP 400', enUS['error.http.400'])
    mocks.translations.set(OPENAI_CODEX_PROVIDER_ID, 'OpenAI Codex')
    const detail = `${piRefusal}: downstream ${codexLogin.message}`
    const error = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { type: 'invalid_request_error', message: detail } })
      })
    )
    const model = { id: 'gpt-4o-mini', name: 'GPT-4o mini', provider: 'aimock' }

    render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error', model }} />)

    expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
    expect(screen.getByText(enUS['error.http.400'], { exact: false })).toBeVisible()
    expect(screen.getByText(detail, { exact: false })).toBeVisible()
    expect(screen.queryByText(signInHeading)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=aimock')
  })

  it('opens Codex settings for a direct OAuth failure', async () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations = new Map(Object.entries(enUS))
    mocks.translations.set(OPENAI_CODEX_PROVIDER_ID, 'OpenAI Codex')

    render(<ErrorBlock partId="part-1" error={serializeError(codexLogin)} message={message} />)

    expect(screen.getByText(signInHeading)).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai-codex')
  })

  it.each([
    ['invalid_api_key', 'invalid api key', 'error.diagnosis.auth', 'en-US', 'APICallError'],
    ['rate_limit_exceeded', 'rate limit exceeded', 'error.diagnosis.rate_limit', 'en-US', 'APICallError'],
    ['invalid_api_key', 'rate limit exceeded', 'error.diagnosis.auth', 'en-US', 'APICallError'],
    ['invalid_api_key', 'invalid api key', 'error.diagnosis.auth', 'zh-CN', 'plain'],
    ['rate_limit_exceeded', 'rate limit exceeded', 'error.diagnosis.rate_limit', 'zh-CN', 'plain']
  ] as const)(
    'shows %s recovery for a Pi relay of %s (%s, %s, %s) without HTTP 400 reset advice',
    async (code, downstream, heading, language, source) => {
      const navigateErrorTarget = vi.fn()
      mocks.actions = { navigateErrorTarget }
      const catalog = language === 'en-US' ? enUS : zhCN
      mocks.language = language
      mocks.translations = new Map(Object.entries(catalog))
      mocks.translations.set('HTTP 400', catalog['error.http.400'])
      const detail = `${piRefusal}: downstream ${downstream}`
      const error = serializeError(
        source === 'APICallError'
          ? new APICallError({
              message: 'Bad Request',
              url: 'https://gateway.example.com',
              requestBodyValues: {},
              statusCode: 400,
              responseBody: JSON.stringify({ error: { code, message: detail } })
            })
          : { status: 400, code, message: detail }
      )
      render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)
      expect(screen.getByText(catalog[heading])).toBeVisible()
      expect(screen.getByText(detail, { exact: false })).toBeVisible()
      expect(screen.queryByText(catalog['error.diagnosis.bad_request'])).not.toBeInTheDocument()
      expect(screen.queryByText(catalog['error.http.400'], { exact: false })).not.toBeInTheDocument()
      if (code === 'invalid_api_key') {
        const settings = screen.getByRole('button', { name: catalog['error.diagnosis.go_to_settings'] })
        expect(settings).toBeVisible()
        await userEvent.setup().click(settings)
        expect(navigateErrorTarget).toHaveBeenCalledExactlyOnceWith('/settings/provider?id=openai')
      }
    }
  )

  function providerBadRequest(detail: string) {
    return serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { type: 'invalid_request_error', message: detail } })
      })
    )
  }

  it.each([`${piRefusal}: downstream rate limit exceeded`, `${piRefusal}: downstream invalid api key`])(
    'keeps HTTP 400 guidance for a Pi relay without a structured code: %s',
    (detail) => {
      const heading = 'error.diagnosis.bad_request'
      mocks.translations.set(heading, enUS[heading])
      mocks.translations.set('HTTP 400', enUS['error.http.400'])
      const error = providerBadRequest(detail)

      render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)

      expect(screen.getByText(enUS['error.http.400'], { exact: false })).toBeVisible()
      expect(screen.getByText(detail, { exact: false })).toBeVisible()
      expect(screen.getByText(enUS[heading])).toBeVisible()
    }
  )

  it.each([
    ['rate_limit exceeded', 'error.diagnosis.rate_limit'],
    ['Invalid API key', 'error.diagnosis.auth']
  ] as const)('shows direct provider guidance without HTTP 400 reset advice for %s', (detail, heading) => {
    mocks.translations.set(heading, enUS[heading])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])
    const error = providerBadRequest(detail)

    render(<ErrorBlock partId="part-1" error={error} message={message} />)

    expect(screen.getByText(enUS[heading])).toBeVisible()
    expect(screen.getByText(detail, { exact: false })).toBeVisible()
    expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
  })

  it.each([
    'HTTP 400: Provider "deepseek" cannot be routed through the internal gateway for pi agents',
    'HTTP 400: unsupported request parameter'
  ])(
    'shows bad request guidance and reporting provider settings for a statusless stream: %s',
    async (providerMessage) => {
      const user = userEvent.setup()
      const navigateErrorTarget = vi.fn()
      mocks.actions = { navigateErrorTarget }
      mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
      mocks.translations.set('error.diagnosis.unknown', enUS['error.diagnosis.unknown'])
      mocks.translations.set('HTTP 400', enUS['error.http.400'])
      // Build the fixture through the production serializer rather than inventing a shape: it is the
      // code that decides what status a stream error carries, so a hand-built error can agree with the
      // renderer while disagreeing with the app.
      const error: SerializedError = {
        ...serializeError(new Error(providerMessage)),
        streamStage: 'response-stream'
      }

      render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)

      expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
      expect(screen.queryByText(enUS['error.diagnosis.unknown'])).not.toBeInTheDocument()
      expect(screen.getByText(providerMessage)).toBeVisible()
      expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
      const settingsButton = screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL })
      expect(settingsButton).toBeVisible()
      await user.click(settingsButton)
      expect(navigateErrorTarget).toHaveBeenCalledExactlyOnceWith('/settings/provider?id=openai')
    }
  )

  it.each([false, true])('gates model requests on privacy and a user click (data collection: %s)', async (enabled) => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', enabled)
    MockUsePreferenceUtils.setPreferenceValue('chat.default_model_id', defaultModelId)
    const error = { ...unknownError, message: `${unknownError.message} (${enabled})` }
    const data = {
      [`/models/${CHERRYAI_DEFAULT_UNIQUE_MODEL_ID}`]: { id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID },
      [`/models/${defaultModelId}`]: { id: defaultModelId, providerId: 'custom-provider', isEnabled: true },
      '/providers/custom-provider': { isEnabled: true }
    }
    const get = vi.spyOn(dataApiService, 'get').mockImplementation(async (path) => data[path as keyof typeof data])
    mocks.request.mockResolvedValue({ text: 'Provider returned an incomplete response' })
    const { result } = renderHook(() => useMessageErrorActions({ getDoctorSubject: () => undefined }))
    mocks.actions = { diagnoseMessageError: result.current.diagnoseMessageError }

    try {
      render(<ErrorBlock partId="part-1" error={error} message={{ ...message, status: 'error' }} />)
      await act(() => vi.dynamicImportSettled())

      expect(mocks.request).not.toHaveBeenCalled()
      expect(screen.getByText('error.diagnosis.unknown')).toBeInTheDocument()
      if (!enabled) {
        expect(screen.queryByRole('button', { name: AI_DIAGNOSIS_LABEL })).toBeNull()
        return
      }

      await user.click(screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL }))
      await act(() => vi.dynamicImportSettled())
      expect(await screen.findByText('Provider returned an incomplete response')).toBeInTheDocument()
      expect(mocks.request).toHaveBeenCalledExactlyOnceWith(
        'ai.text.generate',
        expect.objectContaining({
          uniqueModelId: defaultModelId,
          prompt: `Error: UnknownError: ${error.message}`,
          requestOptions: { maxRetries: 0 }
        })
      )
    } finally {
      get.mockRestore()
    }
  })

  it('shows default-model recovery guidance after clicking AI diagnosis without a default model', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.default_model_id', null)
    const { result } = renderHook(() => useMessageErrorActions({ getDoctorSubject: () => undefined }))
    mocks.actions = { diagnoseMessageError: result.current.diagnoseMessageError }

    render(<ErrorBlock partId="part-1" error={unknownError} message={{ ...message, status: 'error' }} />)
    await userEvent.click(screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL }))

    expect(await screen.findByRole('status')).toHaveTextContent(AI_DIAGNOSIS_UNAVAILABLE)
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each([
    { language: 'en-US', detail: '' },
    { language: 'en-US', detail: 'Provider unavailable' },
    { language: 'zh-CN', detail: '' },
    { language: 'zh-CN', detail: 'Provider unavailable' }
  ] as const)(
    'shows a neutral diagnosis for a persisted unclassified stream failure ($language, $detail)',
    ({ language, detail }) => {
      const catalog = language === 'en-US' ? enUS : zhCN
      mocks.language = language
      mocks.translations = new Map(Object.entries(catalog))

      render(
        <ErrorBlock
          partId="message-1-part-0"
          error={{ name: 'StreamError', message: detail, stack: null, streamStage: 'response-stream' }}
          message={message}
        />
      )

      expect(screen.getByText(catalog['error.diagnosis.unknown'], { exact: true })).toBeInTheDocument()
      expect(screen.queryByText(catalog['error.diagnosis.stream'], { exact: true })).not.toBeInTheDocument()
      if (detail) expect(screen.getByText(detail, { exact: true })).toBeInTheDocument()
    }
  )

  it.each(['en-US', 'zh-CN'] as const)(
    'shows malformed codemode arguments without model-switch advice (%s)',
    (language) => {
      const catalog = language === 'en-US' ? enUS : zhCN
      const detail = 'Invalid input for tool codemode: JSON parsing failed: Text: {"code":"console.log(123'
      mocks.language = language
      mocks.translations = new Map(Object.entries(catalog))

      render(
        <ErrorBlock
          partId="message-1-part-0"
          error={{ name: 'Error', message: detail, stack: null, streamStage: 'response-stream' }}
          message={message}
        />
      )

      expect(screen.getByText(catalog['error.diagnosis.tool_arguments'])).toBeInTheDocument()
      expect(screen.getByText('Invalid input for tool codemode: JSON parsing failed')).toBeInTheDocument()
      expect(screen.queryByText(/console\.log/)).not.toBeInTheDocument()
      expect(screen.queryByText(catalog['error.diagnosis.parse'])).not.toBeInTheDocument()
    }
  )

  it.each([undefined, 413])(
    'shows rate-limit guidance for a serialized Groq token rejection (status %s)',
    (statusCode) => {
      mocks.translations = new Map(Object.entries(enUS))
      const detail =
        '413: {"error":{"message":"Request too large on tokens per minute (TPM): Limit 8000, Requested 15112. Please reduce your message size and try again. Visit https://console.groq.com/settings/billing to upgrade.","code":"rate_limit_exceeded"}}'
      const failure = new Error(detail)
      if (statusCode !== undefined) Object.assign(failure, { statusCode })
      const error = JSON.parse(JSON.stringify(serializeError(failure)))

      render(
        <ErrorBlock
          partId="message-1-part-0"
          error={error}
          message={{ ...message, model: { ...message.model!, provider: 'groq' } }}
        />
      )

      expect(screen.getByText(enUS['error.diagnosis.rate_limit'], { exact: true })).toBeInTheDocument()
      expect(screen.queryByText(enUS['error.diagnosis.quota'], { exact: true })).not.toBeInTheDocument()
      expect(screen.getByText(/Please reduce your message size and try again/)).toBeInTheDocument()
    }
  )

  it('renders Groq entitlement copy and opens its provider settings', async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    const openErrorDetail = vi.fn()
    mocks.actions = { navigateErrorTarget, openErrorDetail }
    mocks.translations = new Map(Object.entries(enUS))
    const groqBody = `service_tier auto is not available for this org. You can check your plan at
[Billing - Plans](https://console.groq.com/settings/billing/plans), and upgrade to access the
required service tier.`
    const { container } = render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'AI_APICallError', message: groqBody, statusCode: 400, stack: null }}
        message={{ ...message, model: { ...message.model!, provider: 'groq' } }}
      />
    )
    expect(screen.getByText(enUS['error.diagnosis.permission'], { exact: true })).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.quota'], { exact: true })).not.toBeInTheDocument()
    expect(container).not.toHaveTextContent(/recharge/i)
    expect(container).not.toHaveTextContent(/quota exhausted/i)
    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=groq')
    await user.click(screen.getByText(enUS['common.detail'], { exact: true }))
    expect(openErrorDetail).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ message: groqBody }) })
    )
  })

  it('opens provider settings for an OpenAI Codex model rejection without offering a CLI upgrade', async () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = {
      navigateErrorTarget,
      renderLocalAgentUpgrade: () => <button type="button">Upgrade Codex CLI</button>
    }
    mocks.translations = new Map(Object.entries(enUS))

    render(
      <ErrorBlock
        partId="part-1"
        error={codexModelRejection}
        message={{ ...message, model: { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', provider: OPENAI_CODEX_PROVIDER_ID } }}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.model'])).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.codex_model_unsupported'])).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upgrade Codex CLI' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai-codex')
  })

  it('offers a CLI upgrade and opens local-agent settings for a native Codex model rejection', async () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = {
      navigateErrorTarget,
      renderLocalAgentUpgrade: () => <button type="button">Upgrade Codex CLI</button>
    }
    mocks.translations = new Map(Object.entries(enUS))

    render(<ErrorBlock partId="part-1" error={codexModelRejection} message={{ ...message, model: undefined }} />)

    expect(screen.getByText(enUS['error.diagnosis.codex_model_unsupported'])).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Upgrade Codex CLI' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/local-agents?id=codex')
  })

  it('offers Copilot installation recovery when the ACP launcher cannot find its platform package', async () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations = new Map(Object.entries(enUS))
    const error = serializeError(
      new Error(
        'ACP connection closed\nGitHub Copilot CLI: no platform package found. Reinstall with `npm install -g @github/copilot` to fetch the package for your platform.'
      )
    )

    render(
      <ErrorBlock
        partId="copilot-startup-error"
        error={{ ...error, streamStage: 'response-stream' }}
        message={{ ...message, model: undefined }}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.local_agent_host_required'])).toBeInTheDocument()
    expect(screen.getByText(/npm install -g @github\/copilot/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/local-agents?id=copilot')
  })

  it('shows local-agent sign-in guidance for a persisted native authentication failure', async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set('error.diagnosis.local_agent_auth', enUS['error.diagnosis.local_agent_auth'])

    render(
      <ErrorBlock
        partId="part-1"
        error={{
          name: 'Error',
          message: 'Authentication required',
          stack: null,
          executionFailure: {
            message: 'Authentication required',
            retryable: false,
            failure: {
              version: 1,
              reasonCode: 'auth',
              source: { layer: 'runtime' },
              context: { providerId: 'runtime:agent-1', modelId: 'runtime:agent-1' }
            }
          }
        }}
        message={{ ...message, model: undefined, status: 'error' }}
      />
    )

    expect.soft(screen.queryByText(enUS['error.diagnosis.local_agent_auth'])).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledExactlyOnceWith('/settings/provider')
  })

  it('opens Codex provider settings for an unmatched live reply', async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = {
      navigateErrorTarget,
      renderLocalAgentUpgrade: () => <button type="button">Upgrade Codex CLI</button>
    }
    mocks.translations = new Map(Object.entries(enUS))

    render(
      <ErrorBlock
        partId="part-1"
        error={{
          ...codexModelRejection,
          executionFailure: { failure: { context: { providerId: OPENAI_CODEX_PROVIDER_ID } } }
        }}
        message={{ ...message, model: undefined }}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.model'])).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.codex_model_unsupported'])).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upgrade Codex CLI' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai-codex')
  })

  // Main-side copy and mapping are asserted in src/main/features/apiGateway/__tests__/bindError.test.ts.
  // This only guards that providerErrorText keeps the serialized message visible.
  it.each([
    {
      message:
        '操作系统拒绝内部统一网关在 ::1，请求的 TCP 端口 49152 上监听（EACCES）。请重试请求。如果仍然失败，请联系系统管理员检查对回环监听的限制。',
      diagnosis: '操作系统拒绝内部统一网关',
      recovery: '请重试请求'
    },
    {
      message:
        '操作系统拒绝统一网关在 ::1，TCP 端口 49152 上监听（EACCES）。请在“设置 →统一网关”中选择其他“端口”，离开输入框以保存，然后点击“启动”。请将客户端的连接地址更新为新地址。',
      diagnosis: '操作系统拒绝统一网关',
      recovery: '离开输入框以保存，然后点击“启动”'
    }
  ])('keeps serialized Chinese IPv6 bind recovery visible through providerErrorText: $diagnosis', (copy) => {
    const error = { name: 'Error', message: copy.message, stack: null, cause: null }
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)
    const diagnostic = screen.getByText(copy.message)
    expect(diagnostic).toHaveTextContent(copy.diagnosis)
    expect(diagnostic).toHaveTextContent('::1')
    expect(diagnostic).toHaveTextContent('49152')
    expect(diagnostic).toHaveTextContent('EACCES')
    expect(diagnostic).toHaveTextContent(copy.recovery)
  })

  it.each([
    [400, '400 null', 'null', 'bad_request'],
    [400, 'API Error: 400 null (request id: 20251128abc)', 'null', 'bad_request'],
    [403, '[object Object]', '<html>error</html>', 'permission'],
    [429, '429 null', 'null', 'rate_limit']
  ])(
    'shows HTTP %i guidance instead of an opaque provider message',
    (statusCode, errorMessage, responseBody, category) => {
      const { container } = render(
        <ErrorBlock
          partId="message-1-part-0"
          error={{
            name: 'AI_APICallError',
            message: errorMessage,
            stack: null,
            statusCode,
            responseBody
          }}
          message={message}
        />
      )

      expect(container.textContent).toContain(`error.diagnosis.${category}`)
      expect(container.textContent).toContain(`HTTP ${statusCode}`)
      expect(container.textContent).not.toContain(errorMessage)
    }
  )

  it('recovers the HTTP status of an older saved error part from its stored execution failure', () => {
    const { container } = render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'AI_APICallError',
          message: '429 null',
          stack: null,
          responseBody: 'null',
          executionFailure: {
            message: 'rate limited',
            retryable: true,
            failure: {
              version: 1,
              reasonCode: 'rate_limit',
              source: { layer: 'provider' },
              context: { statusCode: 429 }
            }
          }
        }}
        message={message}
      />
    )

    expect(container.textContent).toContain('HTTP 429')
    expect(container.textContent).not.toContain('error.unknown')
  })

  it.each([
    ['a 503 outage then an opaque 429', true],
    ['two opaque 429s', false]
  ])('shows terminal rate-limit guidance without stale or wrapper text for %s', (_label, withOutage) => {
    const opaque = { name: 'AI_APICallError', statusCode: 429, message: '429 null', responseBody: 'null' }
    const outage = {
      name: 'AI_APICallError',
      statusCode: 503,
      message: 'Service Unavailable',
      responseBody: '{"error":{"message":"upstream outage"}}'
    }
    const { container } = render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'AI_RetryError',
          message: 'Failed after 2 attempts. Last error: 429 null',
          stack: null,
          cause: null,
          reason: 'maxRetriesExceeded',
          lastError: opaque,
          errors: [withOutage ? outage : opaque, opaque]
        }}
        message={message}
      />
    )

    expect(container.textContent).toContain('error.diagnosis.rate_limit')
    expect(container.textContent).toContain('HTTP 429')
    expect(container.textContent).not.toContain('upstream outage')
    expect(container.textContent).not.toContain('Failed after 2 attempts')
    expect(container.textContent).not.toContain('error.unknown')
  })

  it('shows generic guidance when a provider error has no usable message or status', () => {
    const { container } = render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'AI_APICallError', message: '[object Object]', stack: null }}
        message={message}
      />
    )

    expect(container.textContent).toContain('error.unknown')
    expect(container.textContent).not.toContain('[object Object]')
  })

  it.each([
    [
      'current',
      enUS,
      {
        streamStage: 'response-stream',
        reason: 'output-truncated',
        finishReason: 'length',
        i18nKey: 'output_token_limit_reached'
      }
    ],
    ['saved', zhCN, {}]
  ])('explains %s output truncation without blaming the network', (_, catalog, metadata) => {
    mocks.actions = { diagnoseMessageError: vi.fn(), navigateErrorTarget: vi.fn() }
    mocks.translations = new Map(Object.entries(catalog))
    mocks.i18nKeys.add('error.output_token_limit_reached')

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'Error',
          message: 'Durable response ended: length',
          stack: null,
          ...metadata
        }}
        message={message}
      />
    )

    expect(screen.getByText(catalog['error.output_token_limit_reached'])).toBeInTheDocument()
    expect(screen.queryByText(catalog['error.diagnosis.stream'])).not.toBeInTheDocument()
    expect(screen.queryByText(catalog['error.diagnosis.unknown'])).not.toBeInTheDocument()
    expect(screen.queryByText('Durable response ended: length')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: catalog['error.diagnosis.go_to_settings'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: catalog['error.diagnosis.ai_button'] })).not.toBeInTheDocument()
  })

  const incompleteMessage = 'Incomplete response returned, reason: max_output_tokens'

  it.each(['saved', 'tagged'])('keeps raw Work truncation in details only (%s)', async (source) => {
    const openErrorDetail = vi.fn()
    mocks.actions = { openErrorDetail, diagnoseMessageError: vi.fn(), navigateErrorTarget: vi.fn() }
    mocks.translations = new Map(Object.entries(enUS))
    mocks.i18nKeys.add('error.output_token_limit_reached')
    const error: SerializedError = { ...unknownError, message: incompleteMessage }
    if (source === 'tagged') error.i18nKey = 'output_token_limit_reached'
    const { container } = render(
      <ErrorBlock partId="part" error={error} message={{ ...message, topicId: 'agent-session:s1', status: 'error' }} />
    )
    expect(container).not.toHaveTextContent(incompleteMessage)
    expect(container).not.toHaveTextContent(enUS['error.diagnosis.unknown'])
    expect(screen.queryByRole('button', { name: AI_DIAGNOSIS_LABEL })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByText(enUS['error.output_token_limit_reached']))
    expect(openErrorDetail).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ message: incompleteMessage }) })
    )
  })

  it.each([
    ['topic-1', incompleteMessage, 'error.diagnosis.unknown'],
    ['agent-session:s1', 'Invalid API key', 'error.diagnosis.auth'],
    ['agent-session:s1', 'fetch failed', 'error.diagnosis.network']
  ])('preserves the existing heading for %s / %s', (topicId, text, heading) => {
    mocks.i18nKeys.add('error.output_token_limit_reached')
    render(<ErrorBlock partId="part" error={{ ...unknownError, message: text }} message={{ ...message, topicId }} />)
    expect(screen.getByText(heading)).toBeInTheDocument()
  })

  it.each([
    ['current', enUS, { streamStage: 'response-stream', reason: 'no-final-answer' }],
    ['saved', zhCN, {}]
  ])('explains %s durable stop that left a tool call open instead of an unknown error', (_, catalog, metadata) => {
    mocks.actions = { diagnoseMessageError: vi.fn(), navigateErrorTarget: vi.fn() }
    mocks.translations = new Map(Object.entries(catalog))
    mocks.i18nKeys.add('error.stream_ended_before_tool_completed')

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'Error',
          message: 'Durable response ended: stop',
          stack: null,
          ...metadata
        }}
        message={message}
      />
    )

    expect(screen.getByText(catalog['error.stream_ended_before_tool_completed'])).toBeInTheDocument()
    expect(screen.queryByText(catalog['error.diagnosis.unknown'])).not.toBeInTheDocument()
    expect(screen.queryByText('Durable response ended: stop')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: catalog['error.diagnosis.go_to_settings'] })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: catalog['error.diagnosis.ai_button'] })).not.toBeInTheDocument()
  })

  it('renders a known app-owned i18nKey without AI diagnosis', () => {
    const i18nKey = 'tool_call_limit_reached'
    const diagnoseMessageError = vi.fn().mockResolvedValue('AI summary')
    mocks.actions = { diagnoseMessageError }
    mocks.i18nKeys.add(`error.${i18nKey}`)

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ToolLoopTerminalError',
          message: 'fallback message',
          stack: null,
          streamStage: 'response-stream',
          i18nKey
        }}
        message={message}
      />
    )

    expect(screen.getByText(`error.${i18nKey}`)).toBeInTheDocument()
    expect(diagnoseMessageError).not.toHaveBeenCalled()
  })

  it.each([enUS, zhCN])('explains invalid request headers without blaming a specific credential', (catalog) => {
    const key = 'error.provider_request_headers_invalid'
    mocks.translations = new Map(Object.entries(catalog))
    mocks.i18nKeys.add(key)

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ProviderRequestHeadersError',
          message:
            'Cannot convert argument to a ByteString because the character at index 7 has a value of 38169 which is greater than 255.',
          stack: null,
          i18nKey: 'provider_request_headers_invalid'
        }}
        message={message}
      />
    )

    expect(screen.getByText(catalog[key])).toBeVisible()
    expect(screen.queryByText(catalog['error.diagnosis.unknown'])).not.toBeInTheDocument()
    expect(screen.queryByText(catalog['error.diagnosis.auth'])).not.toBeInTheDocument()
  })

  it.each([enUS, zhCN])(
    'renders durable_storage_failed as the heading on a model-attributed message without unknown fallback',
    (catalog) => {
      const diagnoseMessageError = vi.fn().mockResolvedValue('AI summary')
      mocks.actions = { diagnoseMessageError }
      mocks.translations = new Map(Object.entries(catalog))
      mocks.i18nKeys.add('error.durable_storage_failed')

      render(
        <ErrorBlock
          partId="message-1-part-0"
          error={{
            name: 'Error',
            message: 'Could not open the work session database at "/tmp/store.sqlite"',
            cause: 'Error: unable to open database file',
            stack: null,
            i18nKey: 'durable_storage_failed'
          }}
          message={message}
        />
      )

      expect(screen.getAllByText(catalog['error.durable_storage_failed'])).toHaveLength(1)
      expect(screen.queryByText(catalog['error.diagnosis.unknown'])).not.toBeInTheDocument()
      expect(screen.queryByText(GO_TO_SETTINGS_LABEL)).not.toBeInTheDocument()
      expect(diagnoseMessageError).not.toHaveBeenCalled()
    }
  )

  it.each([
    [enUS, 'durable_database_failed', 'no such table: durable_metadata'],
    [zhCN, 'durable_database_failed', 'no such table: durable_metadata'],
    [enUS, 'durable_sqlite_failed', 'SQL logic error'],
    [zhCN, 'durable_sqlite_failed', 'SQL logic error']
  ] as const)('shows a local database failure without storage or provider advice', (catalog, i18nKey, detail) => {
    const key = `error.${i18nKey}` as const
    mocks.translations = new Map(Object.entries(catalog))
    mocks.i18nKeys.add(key)
    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'Error',
          message: `Could not initialize the work session database at "/tmp/store.sqlite": ${detail}`,
          cause: `Error: ${detail}`,
          stack: null,
          i18nKey
        }}
        message={message}
      />
    )
    expect(screen.getAllByText(catalog[key])).toHaveLength(1)
    expect(catalog[key]).not.toMatch(/disk space|folder permissions|磁盘空间|文件夹权限/i)
    expect(screen.queryByText(catalog['error.durable_storage_failed'])).not.toBeInTheDocument()
    expect(screen.queryByText(catalog['error.diagnosis.unknown'])).not.toBeInTheDocument()
    expect(screen.queryByText(GO_TO_SETTINGS_LABEL)).not.toBeInTheDocument()
  })

  it('names the missing reference and Work session in a local persistence error', () => {
    mocks.translations = new Map(Object.entries(enUS))
    mocks.i18nKeys = new Set(mocks.translations.keys())
    render(
      <ErrorBlock
        partId="message-1-part-0"
        message={message}
        error={{
          name: 'DataApiError',
          message: 'Failed to save',
          stack: null,
          errorSource: 'local',
          i18nKey: 'turn.persist_failed',
          detailI18nKey: 'turn.persist_missing_reference',
          detailI18nValues: { resource: 'Model', id: 'custom::model', sessionId: 'session-1' }
        }}
      />
    )
    expect(screen.getByText(enUS['error.turn.persist_failed'])).toBeInTheDocument()
    expect(screen.getByText(/Model.*custom::model.*session-1/)).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.unknown'])).not.toBeInTheDocument()
  })

  it('renders actionable Claude Code session-bus guidance without AI diagnosis', () => {
    const diagnoseMessageError = vi.fn().mockResolvedValue('AI summary')
    mocks.actions = { diagnoseMessageError }
    mocks.translations = new Map(Object.entries(enUS))
    mocks.i18nKeys.add('error.claude_code_session_bus_missing')
    mocks.i18nKeys.add('error.claude_code_session_bus_missing_detail')

    const { container } = render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ClaudeCodeSessionBusUnavailableError',
          message: 'Claude Code requires an active Linux session bus',
          stack: null,
          i18nKey: 'claude_code_session_bus_missing',
          detailI18nKey: 'claude_code_session_bus_missing_detail'
        }}
        message={message}
      />
    )

    expect(container).toHaveTextContent(enUS['error.claude_code_session_bus_missing'])
    expect(container).toHaveTextContent(enUS['error.claude_code_session_bus_missing_detail'])
    expect(diagnoseMessageError).not.toHaveBeenCalled()
  })

  it('hides mutation and detail affordances when capabilities are unavailable', () => {
    render(
      <ErrorBlock partId="message-1-part-0" error={{ name: 'Error', message: 'boom', stack: null }} message={message} />
    )

    expect(screen.queryByRole('button', { name: 'common.close' })).toBeNull()
    expect(screen.queryByText('common.detail')).toBeNull()
  })

  it('opens provider settings from the provider name without opening the error detail', () => {
    const navigateToRoute = vi.fn()
    const openErrorDetail = vi.fn()
    mocks.actions = { navigateToRoute, openErrorDetail }
    mocks.i18nKeys.add('error.chat.no_api_key')

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'Error', message: 'No API key', stack: null, i18nKey: 'chat.no_api_key', providerId: 'openai' }}
        message={message}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'openai' }))
    expect(navigateToRoute).toHaveBeenCalledWith({ path: '/settings/provider', query: { id: 'openai' } })
    expect(openErrorDetail).not.toHaveBeenCalled()
  })

  it('shows the provider name as plain text when the host cannot navigate', () => {
    mocks.i18nKeys.add('error.chat.no_api_key')

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'Error', message: 'No API key', stack: null, i18nKey: 'chat.no_api_key', providerId: 'openai' }}
        message={message}
      />
    )

    expect(screen.getByText('openai')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'openai' })).toBeNull()
  })

  const planText = '套餐「Cherry Plus」额度已耗尽或不足以完成本次请求，建议 30天8小时59分钟57秒后重试。'
  it.each([
    ['its JSON body', JSON.stringify({ message: planText, type: 'rate_limit_error', code: 'rate_limit_exceeded' })],
    ['the agent runtime status prefix', `API Error: Request rejected (429) · ${planText}`],
    ['the last attempt of a retried request', 'Failed after 3 attempts. Last error: Too Many Requests'],
    ['the Pi agent status prefix', `429: ${JSON.stringify({ message: planText, type: 'rate_limit_error' })}`]
  ])('shows only the Cherry AI plan wording from %s, without a settings shortcut', (_case, body) => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    const cloudMessage = {
      ...message,
      model: { id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash', provider: 'cherryai-subscription' }
    }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={
          body.startsWith('Failed after')
            ? {
                name: 'AI_RetryError',
                message: body,
                stack: null,
                cause: null,
                reason: 'maxRetriesExceeded',
                lastError: {
                  name: 'AI_APICallError',
                  statusCode: 429,
                  providerErrorCategory: 'quota',
                  responseBody: JSON.stringify({ error: { message: planText, type: 'rate_limit_error' } })
                },
                errors: []
              }
            : { name: 'AI_APICallError', message: body, stack: null, statusCode: 429, providerErrorCategory: 'quota' }
        }
        message={cloudMessage}
      />
    )

    expect(screen.getByText('models.detail.quota_insufficient_for_request')).toBeInTheDocument()
    expect(screen.getByText(planText)).toBeInTheDocument()
    expect(screen.queryByText(/API Error|HTTP 429/)).toBeNull()
    expect(screen.queryByText(GO_TO_SETTINGS_LABEL)).toBeNull()
  })

  it('keeps an unspecified Cloud HTTP 429 as a rate limit', () => {
    const cloudMessage = {
      ...message,
      model: { id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash', provider: 'cherryai-subscription' }
    }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'AI_APICallError', message: '', stack: null, statusCode: 429 }}
        message={cloudMessage}
      />
    )

    expect(screen.getByText('error.diagnosis.rate_limit')).toBeInTheDocument()
    expect(screen.queryByText('models.detail.quota_insufficient_for_request')).toBeNull()
    expect(screen.getByText(/HTTP 429/)).toBeInTheDocument()
  })

  it('keeps the settings shortcut for another provider rate limit', () => {
    mocks.actions = { navigateErrorTarget: vi.fn() }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'AI_APICallError', message: 'Too Many Requests', stack: null, statusCode: 429 }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.rate_limit')).toBeInTheDocument()
    expect(screen.getByText(GO_TO_SETTINGS_LABEL)).toBeInTheDocument()
  })

  const providerMessage = 'Provider billing quota exhausted.'

  it.each<[string, SerializedError]>([
    [
      'stream',
      {
        ...serializeError({ code: 400, type: 'insufficient_quota', message: providerMessage }),
        streamStage: 'response-stream'
      }
    ],
    [
      'request',
      serializeError(
        new APICallError({
          message: 'Bad Request',
          url: 'https://gateway.example.com/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({ error: { type: 'insufficient_quota', message: providerMessage } })
        })
      )
    ]
  ])('omits generic HTTP 400 advice for quota (%s)', (_case, error) => {
    mocks.translations.set('error.diagnosis.quota', enUS['error.diagnosis.quota'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])

    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

    expect(screen.getByText(enUS['error.diagnosis.quota'])).toBeVisible()
    expect(screen.getByText(providerMessage, { exact: false })).toBeVisible()
    expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
  })

  const lowCreditText =
    'Your credit balance is running low for account organization, please recharge immediately to avoid service disruption.'

  it.each<[string, SerializedError]>([
    [
      'normalized quota',
      {
        name: 'AI_APICallError',
        message: lowCreditText,
        stack: null,
        statusCode: 429,
        providerErrorCategory: 'quota',
        responseBody: null,
        data: null
      }
    ],
    [
      'legacy JSON body',
      {
        name: 'AI_APICallError',
        message: 'Too Many Requests',
        stack: null,
        statusCode: 429,
        responseBody: JSON.stringify({ error: { message: lowCreditText } })
      }
    ]
  ])('omits app-authored 429 wait advice for %s after each send', (_case, error) => {
    mocks.translations = new Map(Object.entries(enUS))
    mocks.translations.set('HTTP 429', enUS['error.http.429'])
    const blocks = [1, 2].map((send) => (
      <ErrorBlock
        key={send}
        partId={`message-${send}-part-0`}
        error={error}
        message={{ ...message, id: `message-${send}` }}
      />
    ))
    const { rerender } = render(<>{blocks.slice(0, 1)}</>)

    for (const send of [1, 2]) {
      if (send === 2) rerender(<>{blocks}</>)
      const headings = screen.getAllByText(enUS['error.diagnosis.quota'], { exact: true })
      expect(headings).toHaveLength(send)
      headings.forEach((heading) => expect(heading).toBeVisible())
      const descriptions = screen.getAllByText(lowCreditText, { exact: false })
      expect(descriptions).toHaveLength(send)
      descriptions.forEach((description) => expect(description).toBeVisible())
      expect.soft(screen.queryAllByText(enUS['error.http.429'], { exact: false })).toHaveLength(0)
    }
  })

  it('keeps the ordinary 429 heading and HTTP wait description after each send', () => {
    mocks.translations = new Map(Object.entries(enUS))
    mocks.translations.set('HTTP 429', enUS['error.http.429'])
    const providerMessage = 'Request throughput exceeded. Try again later.'
    const error = { name: 'AI_APICallError', message: providerMessage, stack: null, statusCode: 429 }
    const blocks = [1, 2].map((send) => (
      <ErrorBlock
        key={send}
        partId={`message-${send}-part-0`}
        error={error}
        message={{ ...message, id: `message-${send}` }}
      />
    ))
    const { rerender } = render(<>{blocks.slice(0, 1)}</>)

    for (const send of [1, 2]) {
      if (send === 2) rerender(<>{blocks}</>)
      const headings = screen.getAllByText(enUS['error.diagnosis.rate_limit'], { exact: true })
      expect(headings).toHaveLength(send)
      headings.forEach((heading) => expect(heading).toBeVisible())
      const descriptions = screen.getAllByText(enUS['error.http.429'], { exact: false })
      expect(descriptions).toHaveLength(send)
      descriptions.forEach((description) => {
        expect(description).toBeVisible()
        expect(description).toHaveTextContent(providerMessage)
      })
    }
  })

  it('keeps HTTP 402 payment guidance for a numeric quota error', () => {
    mocks.translations = new Map(Object.entries(enUS))
    mocks.translations.set('HTTP 402', enUS['error.http.402'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'AI_APICallError',
          message: lowCreditText,
          stack: null,
          statusCode: 402,
          providerErrorCategory: 'quota'
        }}
        message={message}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.quota'], { exact: true })).toBeVisible()
    expect(screen.getByText(enUS['error.http.402'], { exact: false })).toBeVisible()
  })

  it('names the requested and affordable budgets for an OpenRouter max_tokens 402', () => {
    mocks.translations = new Map(Object.entries(enUS))

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'AI_APICallError',
          message:
            'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571.',
          stack: null,
          statusCode: 402
        }}
        message={message}
      />
    )

    expect(
      screen.getByText(
        'Remaining credit covers only 64571 output tokens but the request asked for 65536. Lower Max Tokens and retry, then top up if it persists',
        { exact: true }
      )
    ).toBeVisible()
    expect(screen.queryByText(enUS['error.diagnosis.quota'], { exact: true })).toBeNull()
  })

  it('offers provider settings recovery when Claude Code reports that the session is not logged in', () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ClaudeCodeResultError',
          message: 'Not logged in \u00b7 Please run /login',
          stack: null,
          cause: null,
          errors: ['Not logged in \u00b7 Please run /login']
        }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.auth')).toBeInTheDocument()
    fireEvent.click(screen.getByText(GO_TO_SETTINGS_LABEL))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  it('uses structured provider data when classifying an error', () => {
    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'APICallError',
          message: 'Rate limit exceeded',
          stack: null,
          statusCode: 429,
          responseBody: '{"error":{"type":"insufficient_quota"}}'
        }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.quota')).toBeInTheDocument()
    expect(screen.queryByText('error.diagnosis.rate_limit')).toBeNull()
  })

  it.each(['Request payload is too large', '413 Failed to buffer the request body: length limit exceeded'])(
    'shows size guidance and the original status-less error: %s',
    (providerMessage) => {
      render(
        <ErrorBlock
          partId="message-1-part-0"
          error={{ name: 'Error', message: providerMessage, stack: null }}
          message={message}
        />
      )
      expect(screen.getByText('error.diagnosis.payload')).toBeInTheDocument()
      expect(screen.getByText(providerMessage)).toBeInTheDocument()
      expect(screen.queryByText('error.diagnosis.unknown')).toBeNull()
    }
  )

  it.each([
    {
      rejection: 'Request decoded media exceeds VLLM_MAX_MEDIA_REQUEST_DECODE_BYTES=715827880 (717357620 bytes).',
      hasStatus: true
    },
    { rejection: 'Request decoded media exceeds VLLM_MAX_MEDIA_REQUEST_DECODE_BYTES.', hasStatus: true },
    { rejection: 'Request decoded media exceeds VLLM_MAX_MEDIA_REQUEST_DECODE_BYTES.', hasStatus: false }
  ])('shows media size guidance for $rejection (has status: $hasStatus)', ({ rejection, hasStatus }) => {
    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'Error',
          message: hasStatus
            ? `400: ${JSON.stringify({ error: { message: rejection, code: 'bad_request' } })}`
            : rejection,
          stack: null,
          streamStage: 'response-stream'
        }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.payload')).toBeVisible()
    expect(screen.getByText(rejection)).toBeVisible()
  })

  it('keeps response body size failures eligible for diagnosis without request-size guidance', () => {
    mocks.actions = { diagnoseMessageError: vi.fn() }
    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'Error', message: 'Response body payload is too large', stack: null }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.unknown')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL })).toBeInTheDocument()
    expect(screen.queryByText('error.diagnosis.payload')).toBeNull()
  })

  it('shows a useful status when a proxy returns an HTML 413 response', () => {
    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'APICallError',
          message: '413 Request Entity Too Large',
          stack: null,
          statusCode: 413,
          responseBody: '<html><body><h1>413 Request Entity Too Large</h1></body></html>'
        }}
        message={message}
      />
    )

    expect(screen.getByText(/Request body too large/)).toBeInTheDocument()
    expect(screen.queryByText(/<html>/)).not.toBeInTheDocument()
  })

  it.each([
    { code: 134, signal: null, status: 'code 134' },
    { code: null, signal: 'SIGABRT', status: 'signal SIGABRT' }
  ] as const)('attributes an unresolved Claude Code exit in the heading ($status)', ({ code, signal, status }) => {
    const diagnoseMessageError = vi.fn()
    mocks.actions = { diagnoseMessageError }
    mocks.translations = new Map(Object.entries(enUS))
    const sentinel = 'PRIVATE_UNRECOGNIZED_STDERR_24938'
    const error = makeClaudeCodeExitError(code, signal, `opaque debris ${sentinel}`)

    const { container } = render(<ErrorBlock partId="part-1" error={error} message={message} />)

    expect(
      screen.getByText(
        `Claude Code ${signal ? 'stopped' : 'exited'} unexpectedly (${status}). Diagnostic reference: diagnostic-ref`
      )
    ).toBeVisible()
    expect(screen.queryByText(enUS['error.diagnosis.unknown'])).not.toBeInTheDocument()
    expect(screen.getAllByText(/Diagnostic reference: diagnostic-ref/)).toHaveLength(1)
    expect(JSON.stringify(error)).not.toContain(sentinel)
    expect(container).not.toHaveTextContent(sentinel)
    expect(screen.queryByText(error.message!)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: AI_DIAGNOSIS_LABEL })).not.toBeInTheDocument()
    expect(diagnoseMessageError).not.toHaveBeenCalled()
  })

  it('keeps the auth heading, exit description and provider settings recovery for a recognised Claude Code exit', async () => {
    const user = userEvent.setup()
    const diagnoseMessageError = vi.fn()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { diagnoseMessageError, navigateErrorTarget }
    mocks.translations = new Map(Object.entries(enUS))

    render(
      <ErrorBlock partId="part-1" error={makeClaudeCodeExitError(1, null, 'Authentication failed')} message={message} />
    )

    expect(screen.getByText(enUS['error.diagnosis.auth'])).toBeVisible()
    expect(
      screen.getByText('Claude Code exited unexpectedly (code 1). Diagnostic reference: diagnostic-ref')
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
    expect(diagnoseMessageError).not.toHaveBeenCalled()
  })

  it('keeps the generic heading for a legacy unknown Claude Code exit without a reference', () => {
    const error = makeClaudeCodeExitError(134)
    delete error.diagnosticReference

    render(<ErrorBlock partId="part-1" error={error} message={message} />)

    expect(screen.getByText('error.diagnosis.unknown')).toBeVisible()
    expect(screen.getByText('Claude Code process exited with code 134')).toBeVisible()
    expect(screen.queryByText(/Diagnostic reference:/)).not.toBeInTheDocument()
  })

  // Known NTSTATUS exits must be readable without opening details; unknown exits stay numeric.
  it.each([
    [3221225501, '3221225501 (STATUS_ILLEGAL_INSTRUCTION)'],
    [-1073741795, '-1073741795 (STATUS_ILLEGAL_INSTRUCTION)'],
    [12345, '12345']
  ])('shows safe inline exit status for code %s', (code, expected) => {
    mocks.translations.set('error.claude_code_exit.code', enUS['error.claude_code_exit.code'])
    const error = {
      name: 'ClaudeCodeProcessExitError',
      message: 'Untrusted error details',
      stack: null,
      claudeCodeExitCategory: 'unknown',
      diagnosticReference: 'inline-ref',
      processExitCode: code,
      processExitStatusName: 'UNTRUSTED_LABEL'
    }
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

    expect(
      screen.getByText(
        enUS['error.claude_code_exit.code'].replace('{{code}}', expected).replace('{{reference}}', 'inline-ref')
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/UNTRUSTED_LABEL|Untrusted error details/)).toBeNull()
    expect(error.processExitCode).toBe(code)
  })

  it('does not treat an unknown exit category as a Claude Code diagnostic', async () => {
    const diagnoseMessageError = vi.fn().mockResolvedValue('diagnosed')
    mocks.actions = { diagnoseMessageError }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ClaudeCodeProcessExitError',
          message: 'Opaque process failure',
          stack: null,
          claudeCodeExitCategory: 'future-category'
        }}
        message={message}
      />
    )

    expect(screen.queryByText('error.claude_code_exit.start')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL }))
    expect(await screen.findByText('diagnosed')).toBeInTheDocument()
  })

  it('does not promise a diagnostic reference the payload never carried', () => {
    mocks.actions = { diagnoseMessageError: vi.fn() }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ClaudeCodeProcessExitError',
          message: 'Claude Code process exited with code 1',
          stack: null,
          claudeCodeExitCategory: 'auth',
          processExitCode: 1
        }}
        message={message}
      />
    )

    expect(screen.queryByText('error.claude_code_exit.code')).toBeNull()
    expect(screen.getByText('error.diagnosis.auth')).toBeInTheDocument()
  })

  it('ignores non-serializable provider data when classifying an error', () => {
    const circularData: Record<string, unknown> = {}
    circularData.self = circularData

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'APICallError',
          message: 'Rate limit exceeded',
          stack: null,
          statusCode: 429,
          data: circularData as never
        }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.rate_limit')).toBeInTheDocument()
  })

  it('routes error actions through provider capabilities', async () => {
    const openErrorDetail = vi.fn()
    const removeMessageErrorPart = vi.fn().mockResolvedValue(undefined)
    const navigateErrorTarget = vi.fn()
    mocks.actions = {
      openErrorDetail,
      removeMessageErrorPart,
      navigateErrorTarget
    }
    mocks.translations.set('error.diagnosis.auth', 'API Key is invalid, please check and reconfigure')

    const { container } = render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'AuthError', message: 'Unauthorized', stack: null, status: 401, providerId: 'openai' }}
        message={message}
      />
    )

    fireEvent.click(container.firstElementChild as Element)
    expect(openErrorDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        message,
        partId: 'message-1-part-0',
        error: expect.objectContaining({ message: 'Unauthorized' }),
        localizedErrorMessage: 'API Key is invalid, please check and reconfigure'
      })
    )

    fireEvent.click(screen.getByRole('button', { name: 'common.close' }))
    await waitFor(() =>
      expect(removeMessageErrorPart).toHaveBeenCalledWith({
        messageId: 'message-1',
        partId: 'message-1-part-0'
      })
    )

    fireEvent.click(screen.getByText(GO_TO_SETTINGS_LABEL))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  it('offers provider settings recovery when a retry error wraps a 401', () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'AI_RetryError',
          message: 'Failed after 2 attempts. Last error:',
          stack: null,
          cause: null,
          reason: 'maxRetriesExceeded',
          lastError: {
            name: 'AI_APICallError',
            statusCode: 401,
            responseBody: '{"error":{"message":"Invalid Authentication"}}'
          },
          errors: [
            {
              name: 'AI_APICallError',
              statusCode: 401,
              responseBody: '{"error":{"message":"Invalid Authentication"}}'
            }
          ]
        }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.auth')).toBeInTheDocument()
    fireEvent.click(screen.getByText(GO_TO_SETTINGS_LABEL))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  // #26943: main refuses the built-in Cherry AI model while signed out and attaches the provider
  // sign-in identity; the card must offer that sign-in (Account settings), not network guidance.
  const cherryAiSignInRefusal = JSON.parse(
    JSON.stringify({
      ...serializeError(
        Object.assign(new Error('Sign in to Cherry AI to use this model'), {
          name: 'ModelUnavailableError',
          i18nKey: 'chat.provider_sign_in_required',
          providerId: CHERRYAI_PROVIDER_ID
        })
      ),
      streamStage: 'response-stream'
    })
  )
  const cherryAiMessage: MessageListItem = {
    ...message,
    status: 'error',
    model: { id: 'cherryai::qwen', name: 'Qwen', provider: CHERRYAI_PROVIDER_ID }
  }

  it('routes the built-in Cherry AI sign-in refusal to Account settings without network guidance', () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    const signInText = enUS['chat.input.quota_notice.sign_in_required']
    mocks.translations.set('chat.input.quota_notice.sign_in_required', signInText)
    mocks.translations.set('error.diagnosis.stream', enUS['error.diagnosis.stream'])

    render(<ErrorBlock partId="message-1-part-0" error={cherryAiSignInRefusal} message={cherryAiMessage} />)

    expect(screen.getAllByText(signInText)).toHaveLength(1)
    expect(screen.queryByText(enUS['error.diagnosis.stream'])).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledExactlyOnceWith('/settings/profile')
  })

  it('shows a neutral diagnosis and the provider message when a sign-in refusal carries no identity', () => {
    mocks.actions = { navigateErrorTarget: vi.fn() }
    mocks.translations.set('error.diagnosis.unknown', enUS['error.diagnosis.unknown'])
    mocks.translations.set('error.diagnosis.stream', enUS['error.diagnosis.stream'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ModelUnavailableError',
          message: 'Sign in to Cherry AI to use this model',
          stack: null,
          streamStage: 'response-stream'
        }}
        message={cherryAiMessage}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.unknown'])).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.stream'])).not.toBeInTheDocument()
    expect(screen.getByText('Sign in to Cherry AI to use this model')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
  })

  describe('DashScope errors', () => {
    function renderRejection(detail: string, source: 'Work' | 'Chat' = 'Work') {
      mocks.actions = { navigateErrorTarget: vi.fn() }
      for (const key of [
        'error.diagnosis.content',
        'error.diagnosis.bad_request',
        'error.diagnosis.go_to_settings'
      ] as const) {
        mocks.translations.set(key, enUS[key])
      }
      mocks.translations.set('HTTP 400', enUS['error.http.400'])
      const model = { id: 'qwen4-max', name: 'Qwen4 Max', provider: 'dashscope' }
      const error = { message: detail, type: 'invalid_request_error', code: 'bad_request' }
      const rejection =
        source === 'Work'
          ? new Error(`400: ${JSON.stringify({ message: detail, error })}`)
          : new APICallError({
              message: 'Bad Request',
              url: 'https://provider.invalid',
              requestBodyValues: {},
              statusCode: 400,
              responseBody: JSON.stringify({ error })
            })
      render(<ErrorBlock partId="message-1-part-0" error={serializeError(rejection)} message={{ ...message, model }} />)
    }

    it.each([
      ['Work', ''],
      ['Work', '\r\n\r\ndata: [DONE]'],
      ['Chat', '\r\n\r\ndata: [DONE]']
    ] as const)('shows moderation guidance without settings recovery for %s with suffix %j', (source, suffix) => {
      const sentence = 'Input text data may contain inappropriate content.'
      const code = 'data_inspection_failed'
      const body = JSON.stringify({
        error: { code, param: null, message: sentence, type: code },
        id: 'chatcmpl-<redacted>'
      })
      const frame = `data: ${body}`
      renderRejection(frame + suffix, source)

      expect(screen.getByText(enUS['error.diagnosis.content'])).toBeVisible()
      expect(screen.getByText(sentence)).toBeVisible()
      expect(screen.queryByText(enUS['error.diagnosis.bad_request'])).not.toBeInTheDocument()
      expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: enUS['error.diagnosis.go_to_settings'] })).not.toBeInTheDocument()
    })

    it('keeps settings recovery for a non-moderation frame ending in DONE', () => {
      renderRejection('data: {"error":{"message":"Invalid parameter: timeout"}}\r\n\r\ndata: [DONE]', 'Chat')

      expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
      expect(screen.getByRole('button', { name: enUS['error.diagnosis.go_to_settings'] })).toBeVisible()
    })

    it('keeps parameter recovery when only a previous attempt was moderated', () => {
      const frame = {
        error: { code: 'invalid_parameter', message: 'Invalid parameter: timeout' },
        previousAttempt: { code: 'data_inspection_failed' }
      }
      renderRejection(`data: ${JSON.stringify(frame)}\r\n\r\ndata: [DONE]`, 'Chat')

      expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
      expect(screen.getByRole('button', { name: enUS['error.diagnosis.go_to_settings'] })).toBeVisible()
    })

    it('keeps settings recovery for an ordinary validation error', () => {
      const detail = 'Invalid parameter: temperature'
      renderRejection(detail)

      expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
      expect(screen.getByText(detail, { exact: false })).toBeVisible()
      expect(screen.getByRole('button', { name: enUS['error.diagnosis.go_to_settings'] })).toBeVisible()
    })
  })

  it.each([
    ['openai', 'en-US', 'This request was blocked by our content filtering policy. Please revise your message.'],
    ['deepseek', 'en-US', 'Content Exists Risk (request_id: test-request)'],
    ['deepseek', 'zh-CN', 'Content Exists Risk (request_id: test-request)']
  ])(
    'shows a content rejection from %s in %s with the provider explanation and no settings recovery',
    (providerId, language, providerMessage) => {
      const catalog = language === 'zh-CN' ? zhCN : enUS
      mocks.actions = { navigateErrorTarget: vi.fn() }
      mocks.language = language
      mocks.translations.set('error.diagnosis.content', catalog['error.diagnosis.content'])
      mocks.translations.set('error.diagnosis.bad_request', catalog['error.diagnosis.bad_request'])
      mocks.translations.set('error.diagnosis.go_to_settings', catalog['error.diagnosis.go_to_settings'])
      mocks.translations.set('HTTP 400', catalog['error.http.400'])

      render(
        <ErrorBlock
          partId="message-1-part-0"
          error={{
            name: 'AI_APICallError',
            message: providerMessage,
            stack: null,
            statusCode: 400,
            providerId
          }}
          message={message}
        />
      )

      expect(screen.getByText(catalog['error.diagnosis.content'], { exact: true })).toBeVisible()
      expect(screen.queryByText(catalog['error.diagnosis.bad_request'], { exact: true })).not.toBeInTheDocument()
      expect(screen.queryByText(catalog['error.http.400'], { exact: false })).not.toBeInTheDocument()
      expect(screen.getByText(providerMessage, { exact: true })).toBeVisible()
      expect(screen.queryByRole('button', { name: catalog['error.diagnosis.go_to_settings'] })).not.toBeInTheDocument()
    }
  )

  it.each([
    [
      'en-US',
      'Content blocked by safety system, please modify and retry',
      'Response was blocked due to safety_settings (request id: req-26778)'
    ],
    [
      'en-US',
      'Content blocked by safety system, please modify and retry',
      'Response was blocked due to safety settings (request id: req-26778)'
    ],
    [
      'zh-CN',
      '内容被安全系统拦截，请修改后重试',
      'Response was blocked due to safety_settings (request id: req-26778)'
    ],
    [
      'zh-CN',
      '内容被安全系统拦截，请修改后重试',
      'Response was blocked due to safety settings (request id: req-26778)'
    ],
    [
      'en-US',
      'Content blocked by safety system, please modify and retry',
      'Response was blocked due to safety_settings'
    ],
    [
      'en-US',
      'Content blocked by safety system, please modify and retry',
      'Request was blocked due to safety_settings'
    ],
    [
      'en-US',
      'Content blocked by safety system, please modify and retry',
      'Response was blocked due to safety_settings: high risk content'
    ],
    ['zh-CN', '内容被安全系统拦截，请修改后重试', 'Response was blocked due to safety_settings'],
    [
      'en-US',
      'Content blocked by safety system, please modify and retry',
      'Response was blocked due to safety settings'
    ],
    ['zh-CN', '内容被安全系统拦截，请修改后重试', 'Response was blocked due to safety settings']
  ])(
    'shows a serialized content rejection in %s with title %s: %s',
    async (language, expectedTitle, providerMessage) => {
      const user = userEvent.setup()
      const catalog = language === 'zh-CN' ? zhCN : enUS
      const openErrorDetail = vi.fn()
      mocks.actions = { navigateErrorTarget: vi.fn(), openErrorDetail }
      mocks.language = language
      mocks.translations.set('error.diagnosis.content', catalog['error.diagnosis.content'])
      mocks.translations.set('error.diagnosis.bad_request', catalog['error.diagnosis.bad_request'])
      mocks.translations.set('error.diagnosis.go_to_settings', catalog['error.diagnosis.go_to_settings'])
      mocks.translations.set('HTTP 400', catalog['error.http.400'])

      const error = serializeError(
        new APICallError({
          message: 'Bad Request',
          url: 'https://gateway.example.com/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({ error: { message: providerMessage } })
        })
      )

      expect(error).toMatchObject({ statusCode: 400, providerErrorCategory: 'content', message: providerMessage })
      render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

      const title = screen.getByText(expectedTitle, { exact: true })
      expect(title).toBeVisible()
      expect(screen.queryByText(catalog['error.diagnosis.bad_request'], { exact: true })).not.toBeInTheDocument()
      expect(screen.getByText(providerMessage, { exact: true })).toBeVisible()
      expect(screen.queryByText(catalog['error.http.400'], { exact: false })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: catalog['error.diagnosis.go_to_settings'] })).not.toBeInTheDocument()

      await user.click(title)
      expect(openErrorDetail).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.objectContaining({ message: providerMessage, statusCode: 400 }) })
      )
    }
  )

  it('shows SenseNova security rejection as content without bad-request or settings hints', () => {
    const providerMessage = 'Inappropriate input/output rejected for security reasons'
    mocks.actions = { navigateErrorTarget: vi.fn() }
    mocks.translations.set('error.diagnosis.content', enUS['error.diagnosis.content'])
    mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
    mocks.translations.set('error.diagnosis.go_to_settings', enUS['error.diagnosis.go_to_settings'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])

    const error = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://api.sensenova.example/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: providerMessage, type: 'invalid_request_error', code: '18' }
        })
      })
    )

    expect(error).toMatchObject({ statusCode: 400, providerErrorCategory: 'content', message: providerMessage })
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

    expect(screen.getByText(enUS['error.diagnosis.content'], { exact: true })).toBeVisible()
    expect(screen.getByText(providerMessage, { exact: true })).toBeVisible()
    expect(screen.queryByText(enUS['error.diagnosis.bad_request'], { exact: true })).not.toBeInTheDocument()
    expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
  })

  it.each([
    ['invalid_value', 'Inappropriate input/output rejected for security reasons'],
    ['invalid_parameter', 'Input text data may contain inappropriate content.']
  ] as const)(
    'shows HTTP 400 parameter guidance and settings recovery when %s quotes a moderation sentence (%s)',
    async (code, quotedSentence) => {
      const user = userEvent.setup()
      const navigateErrorTarget = vi.fn()
      mocks.actions = { navigateErrorTarget }
      mocks.translations.set('error.diagnosis.content', enUS['error.diagnosis.content'])
      mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
      mocks.translations.set('error.diagnosis.go_to_settings', enUS['error.diagnosis.go_to_settings'])
      mocks.translations.set('HTTP 400', enUS['error.http.400'])

      const diagnostic = `Invalid value for 'response_format': "${quotedSentence}"`
      const error = serializeError(
        new APICallError({
          message: 'Bad Request',
          url: 'https://api.example.invalid/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({
            error: {
              message: diagnostic,
              type: 'invalid_request_error',
              param: 'response_format',
              code
            }
          })
        })
      )

      expect(error).toMatchObject({ statusCode: 400, providerErrorCategory: 'bad_request', message: diagnostic })
      render(<ErrorBlock partId={`message-quoted-${code}`} error={error} message={message} />)

      expect(screen.getByText(enUS['error.diagnosis.bad_request'], { exact: true })).toBeVisible()
      expect(screen.getByText(enUS['error.http.400'], { exact: false })).toBeVisible()
      expect(screen.getByText(diagnostic, { exact: false })).toBeVisible()
      expect(screen.queryByText(enUS['error.diagnosis.content'], { exact: true })).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
      expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
    }
  )

  it('shows a gateway pool balance rejection with its retry instruction instead of network or recharge advice', () => {
    const providerMessage = 'No pool key with enough balance for this request. Retry shortly.'
    const rejection = `400: ${JSON.stringify({ error: { message: providerMessage, type: 'server_error', code: 'bad_request' } })}`
    const error = serializeError(new Error(rejection))
    for (const key of ['error.diagnosis.bad_request', 'error.diagnosis.stream', 'error.diagnosis.quota'] as const) {
      mocks.translations.set(key, enUS[key])
    }

    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

    expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
    expect(screen.getByText(providerMessage, { exact: false })).toBeVisible()
    expect(screen.queryByText(enUS['error.diagnosis.stream'])).not.toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.quota'])).not.toBeInTheDocument()
  })

  it('shows the provider code and recovery guidance for unsupported thinking-off requests (#22112)', () => {
    mocks.translations = new Map(Object.entries(enUS))
    const error = serializeError(
      new APICallError({
        message: 'this model cannot preserve an explicit thinking-off request',
        statusCode: 422,
        data: { error: { code: 'reasoning_off_unsupported', type: 'cpa_error' } },
        url: 'https://relay.example/v1/chat/completions',
        requestBodyValues: {}
      })
    )
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)
    expect(screen.getByText(/Enable thinking or switch models.*reasoning_off_unsupported/)).toBeVisible()
    expect(screen.getByText(/this model cannot preserve/)).toBeVisible()
  })

  it.each(['cherryai-subscription', 'cherryai'])(
    'hides provider settings for a %s fallback rejection',
    (providerId) => {
      mocks.actions = { navigateErrorTarget: vi.fn() }
      mocks.translations = new Map(Object.entries(enUS))
      const error = { name: 'AI_APICallError', message: 'Bad request', stack: null, statusCode: 400, providerId }
      render(<ErrorBlock partId="part-1" error={error} message={message} />)
      expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
    }
  )

  it('renders the managed fallback name as text for incomplete streams', () => {
    mocks.actions = { navigateToRoute: vi.fn(), navigateErrorTarget: vi.fn() }
    mocks.i18nKeys.add('error.missing_finish_reason')
    mocks.translations = new Map(Object.entries(enUS))
    const providerId = 'cherryai-subscription'
    const error = {
      name: 'MissingFinishReasonError',
      message: 'Incomplete',
      stack: null,
      i18nKey: 'missing_finish_reason',
      providerId
    }
    render(<ErrorBlock partId="part-1" error={error} message={message} />)
    expect(screen.getByText(providerId)).toBeVisible()
    expect(screen.queryByRole('button', { name: providerId })).not.toBeInTheDocument()
  })

  // BUG-29078: a custom backup provider was labelled with its internal id instead of its settings name.
  describe('custom provider display name', () => {
    afterEach(() => {
      mockUseQuery.mockReset()
    })

    it('labels the incomplete-stream link with the backup provider name from settings', async () => {
      const navigateToRoute = vi.fn()
      mocks.actions = { navigateToRoute, navigateErrorTarget: vi.fn() }
      mocks.i18nKeys.add('error.missing_finish_reason')
      mocks.translations = new Map(Object.entries(enUS))
      const providerId = 'mcv-backup-1763624760000'
      MockUseDataApiUtils.mockQueryData('/providers/:providerId', {
        id: providerId,
        name: 'MCV Backup QA'
      } as unknown as Provider)

      render(
        <ErrorBlock
          partId="part-1"
          error={{
            name: 'MissingFinishReasonError',
            message: 'Incomplete',
            stack: null,
            i18nKey: 'missing_finish_reason',
            providerId
          }}
          message={message}
        />
      )

      const link = screen.getByRole('button', { name: 'MCV Backup QA' })
      expect(link).toBeVisible()
      expect(screen.queryByText(providerId)).not.toBeInTheDocument()
      await userEvent.setup().click(link)
      expect(navigateToRoute).toHaveBeenCalledWith({ path: '/settings/provider', query: { id: providerId } })
    })

    it('falls back to the provider ID when settings have no name for it', () => {
      mocks.actions = { navigateToRoute: vi.fn(), navigateErrorTarget: vi.fn() }
      mocks.i18nKeys.add('error.missing_finish_reason')
      mocks.translations = new Map(Object.entries(enUS))
      const providerId = 'mcv-backup-unknown'
      MockUseDataApiUtils.mockQueryResult('/providers/:providerId', { data: undefined })

      render(
        <ErrorBlock
          partId="part-1"
          error={{
            name: 'MissingFinishReasonError',
            message: 'Incomplete',
            stack: null,
            i18nKey: 'missing_finish_reason',
            providerId
          }}
          message={message}
        />
      )

      expect(screen.getByRole('button', { name: providerId })).toBeVisible()
    })

    it('falls back to the provider ID after the provider is deleted in settings', () => {
      mocks.actions = { navigateToRoute: vi.fn(), navigateErrorTarget: vi.fn() }
      mocks.i18nKeys.add('error.missing_finish_reason')
      mocks.translations = new Map(Object.entries(enUS))
      const providerId = 'mcv-backup-deleted'
      // Deleting the provider revalidates its entity read into a 404 while SWR keeps the
      // previously loaded row, so both the stale data and the error are present.
      MockUseDataApiUtils.mockQueryResult('/providers/:providerId', {
        data: { id: providerId, name: 'MCV Backup QA' } as unknown as Provider,
        error: DataApiErrorFactory.notFound('Provider', providerId)
      })

      render(
        <ErrorBlock
          partId="part-1"
          error={{
            name: 'MissingFinishReasonError',
            message: 'Incomplete',
            stack: null,
            i18nKey: 'missing_finish_reason',
            providerId
          }}
          message={message}
        />
      )

      expect(screen.getByRole('button', { name: providerId })).toBeVisible()
      expect(screen.queryByText('MCV Backup QA')).not.toBeInTheDocument()
    })
  })

  it('opens the full primary provider ID when the diagnostic context is truncated', async () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations = new Map(Object.entries(enUS))
    const provider = 'a'.repeat(129)
    const error = {
      name: 'AI_APICallError',
      message: 'Bad request',
      stack: null,
      statusCode: 400,
      executionFailure: { failure: { context: { providerId: provider.slice(0, 128) } } }
    }
    render(
      <ErrorBlock
        partId="part-1"
        error={error}
        message={{ ...message, model: { id: 'model', name: 'Model', provider } }}
      />
    )
    await userEvent.setup().click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith(`/settings/provider?id=${provider}`)
  })

  it.each([
    ['primary', {}, 'custom'],
    ['fallback', { providerId: 'backup' }, 'backup'],
    [
      'persisted fallback',
      {
        providerId: 'backup',
        modelId: 'local',
        executionFailure: { failure: { context: { providerId: 'backup', modelId: 'local' } } }
      },
      'backup'
    ]
  ] as const)(
    'explains server tool configuration and opens the %s provider settings',
    async (_, attribution, target) => {
      const navigateErrorTarget = vi.fn()
      mocks.actions = { navigateErrorTarget }
      mocks.translations = new Map(Object.entries(enUS))
      const detail = '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'
      const error = serializeError(
        new APICallError({
          message: detail,
          statusCode: 400,
          url: 'https://local.test/v1/chat/completions',
          requestBodyValues: {},
          responseBody: JSON.stringify({ error: { message: detail } })
        })
      )
      render(
        <ErrorBlock
          partId="part-1"
          error={{ ...error, ...attribution }}
          message={{ ...message, model: { id: 'custom::model', name: 'Model', provider: 'custom' } }}
        />
      )
      expect(screen.getByText(/turn off “Tool”/i)).toBeVisible()
      expect(screen.getByText(detail, { exact: false })).toBeVisible()
      await userEvent.setup().click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
      expect(navigateErrorTarget).toHaveBeenCalledExactlyOnceWith(`/settings/provider?id=${target}`)
    }
  )

  it('uses the persisted provider for both the API key link and settings action', async () => {
    const navigateToRoute = vi.fn()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateToRoute, navigateErrorTarget }
    mocks.i18nKeys.add('error.chat.no_api_key')
    mocks.translations.set('error.chat.no_api_key', enUS['error.chat.no_api_key'])
    render(
      <ErrorBlock
        partId="part-1"
        message={message}
        error={{
          name: 'Error',
          stack: null,
          message: 'Invalid API key',
          statusCode: 401,
          i18nKey: 'chat.no_api_key',
          providerId: 'backup',
          executionFailure: { failure: { context: { providerId: 'backup' } } }
        }}
      />
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'backup' }))
    expect(navigateToRoute).toHaveBeenCalledWith({ path: '/settings/provider', query: { id: 'backup' } })
    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=backup')
  })

  it.each([
    ['network', '/settings/general'],
    ['proxy', '/settings/general'],
    ['region', '/settings/general'],
    ['mcp', '/app/marketplace/mcp'],
    ['knowledge', '/app/knowledge'],
    ['content', null],
    ['unknown', null]
  ] as const)('preserves %s recovery on fallback failures', async (providerErrorCategory, target) => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    render(
      <ErrorBlock
        partId="part-1"
        message={message}
        error={{ ...unknownError, providerErrorCategory, providerId: 'backup' }}
      />
    )
    if (!target) {
      expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
      return
    }
    await userEvent.setup().click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledExactlyOnceWith(target)
  })

  it('explains a disabled Chat Completions endpoint and opens the rejected model provider settings', async () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations = new Map(Object.entries(enUS))
    const error = serializeError(
      new Error('400: {"error":{"code":"chat_completions_disabled","message":"请使用 Responses API"}}')
    )
    render(
      <ErrorBlock
        partId="part-1"
        error={error}
        message={{ ...message, model: { id: 'custom::model', name: 'Model', provider: 'custom' } }}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.chat_completions_disabled'])).toBeVisible()
    await userEvent.setup().click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledExactlyOnceWith('/settings/provider?id=custom')
  })

  it.each([
    ['en', enUS],
    ['zh-CN', zhCN]
  ] as const)('shows image rejection remedies in %s while keeping provider detail', (_language, catalog) => {
    const key = 'error.diagnosis.image_input_rejected'
    mocks.translations.set(key, catalog[key])
    const detail = 'The model is not a VLM (Vision Language Model). Please use text-only prompts.'
    const error = serializeError(
      new APICallError({
        message: detail,
        statusCode: 400,
        responseBody: JSON.stringify({ code: 20041, message: detail }),
        url: 'https://api.siliconflow.cn/v1/chat/completions',
        requestBodyValues: {}
      })
    )
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)
    expect(screen.getByText(catalog[key])).toBeVisible()
    expect(screen.getByText(detail, { exact: false })).toBeVisible()
  })

  it.each([
    ['en', enUS],
    ['zh-CN', zhCN]
  ])('shows image-count recovery in %s and preserves the exact provider limit (#22185)', (_language, catalog) => {
    const guidance = catalog['error.diagnosis.image_count_limit']
    mocks.translations.set('error.diagnosis.image_count_limit', guidance)
    mocks.translations.set('HTTP 400', enUS['error.http.400'])
    const detail = 'At most 10 image(s) may be provided in one prompt. (parameter=image)'
    const error = serializeError(
      _language === 'en'
        ? new APICallError({
            message: 'Bad Request',
            statusCode: 400,
            responseBody: JSON.stringify({
              error: { message: detail, type: 'BadRequestError', param: 'image', code: 'bad_request' }
            }),
            url: 'https://provider.test/v1/chat/completions',
            requestBodyValues: {}
          })
        : new Error(
            `400: ${JSON.stringify({ error: { message: detail, type: 'BadRequestError', param: 'image', code: 'bad_request' } })}`
          )
    )
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)
    expect(screen.getByText(guidance)).toBeVisible()
    expect(screen.getByText(detail, { exact: true })).toBeVisible()
    expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
  })

  it('keeps the rejected document location alongside recovery guidance (#27613)', () => {
    const key = 'error.diagnosis.document_input_rejected'
    mocks.translations.set(key, enUS[key])
    const detail =
      'API Error: 400 input[9].content[1]: file_data only accepts images; upload documents and text files through the Files API'
    render(<ErrorBlock partId="message-1-part-0" error={serializeError(new Error(detail))} message={message} />)
    expect(screen.getByText(enUS[key])).toBeVisible()
    expect(screen.getByText(/input\[9\]\.content\[1\]/)).toBeVisible()
  })

  it.each([
    ['Error code: 429 - Provider rejected request.', undefined, 'error.diagnosis.rate_limit'],
    ['Error code: 503 - Provider rejected request.', undefined, 'error.diagnosis.server'],
    ['Error code: 503 - Provider rejected request.', 429, 'error.diagnosis.rate_limit'],
    ['Provider rejected request. Upstream replied HTTP 503.', undefined, 'error.diagnosis.unknown']
  ] as const)('shows the correct stream diagnosis for %s (structured status %s)', (detail, statusCode, key) => {
    mocks.translations.set(key, enUS[key])
    const error = {
      name: 'StreamError',
      message: detail,
      stack: null,
      streamStage: 'response-stream',
      ...(statusCode !== undefined ? { statusCode } : {})
    }
    const persistedError = { ...error, executionFailure: toExecutionFailure(error, 'openai::gpt-test') }

    render(<ErrorBlock partId="part-1" error={persistedError} message={{ ...message, status: 'error' }} />)

    expect(screen.getByText(enUS[key])).toBeVisible()
  })

  describe('image-fetch provider failures (#27372)', () => {
    const imageDetail = 'Could not fetch the supplied image: connection reset by the image server'
    const streamDetail = `400: ${imageDetail}`
    const streamError = { name: null, message: streamDetail, stack: null, streamStage: 'response-stream' } as const
    const badRequestTitle = enUS['error.diagnosis.bad_request']
    const streamTitle = enUS['error.diagnosis.stream']

    beforeEach(() => {
      for (const key of [
        'error.diagnosis.bad_request',
        'error.diagnosis.stream',
        'error.diagnosis.auth',
        'error.diagnosis.rate_limit'
      ] as const) {
        mocks.translations.set(key, enUS[key])
      }
      mocks.translations.set('HTTP 400', enUS['error.http.400'])
    })

    it.each([
      ['status-less mid-stream throw', streamError, false],
      [
        'serialized HTTP 400',
        serializeError(
          new APICallError({
            message: 'Bad Request',
            statusCode: 400,
            responseBody: JSON.stringify({ error: { message: imageDetail } }),
            url: 'https://gateway.example.com/v1/chat/completions',
            requestBodyValues: {}
          })
        ),
        true
      ]
    ] as const)('shows provider request failure for a %s', async (_label, error, serialized) => {
      const openErrorDetail = vi.fn<NonNullable<MessageListActions['openErrorDetail']>>()
      mocks.actions = { openErrorDetail }
      if (serialized) expect(error).toMatchObject({ providerErrorCategory: 'stream' })
      render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

      const title = screen.getByText((text) => text === badRequestTitle || text === streamTitle)
      expect(title.textContent).toBe(badRequestTitle)
      expect(title).toBeVisible()
      expect(screen.queryByText(streamTitle)).not.toBeInTheDocument()
      expect(screen.getByText(imageDetail, { exact: false })).toBeVisible()

      if (!serialized) {
        await userEvent.setup().click(title)
        const openedError = openErrorDetail.mock.calls[0]?.[0].error
        expect(openedError).toBe(error)
        expect(openedError?.message).toBe(streamDetail)
      }
    })

    it.each([
      [
        'nested HTTP 401',
        { ...streamError, message: '400: Could not download supplied image: returned HTTP 401 Unauthorized' },
        enUS['error.diagnosis.auth']
      ],
      [
        'nested HTTP 429',
        { ...streamError, message: '400: The supplied image URL returned HTTP 429 Too Many Requests' },
        enUS['error.diagnosis.rate_limit']
      ],
      ['transport reset', { ...streamError, message: 'Upstream streaming connection reset by peer' }, streamTitle],
      ['structured HTTP 200', { ...streamError, name: 'StreamError', statusCode: 200 }, streamTitle]
    ] as const)('keeps the diagnosis for %s', (_label, error, title) => {
      render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

      expect(screen.getByText(title)).toBeVisible()
    })
  })

  describe.each([
    ['en-US', enUS],
    ['zh-CN', zhCN]
  ] as const)('serialized safety settings errors in %s', (language, catalog) => {
    beforeEach(() => {
      mocks.language = language
      mocks.translations.set('error.diagnosis.bad_request', catalog['error.diagnosis.bad_request'])
      mocks.translations.set('error.diagnosis.content', catalog['error.diagnosis.content'])
      mocks.translations.set('error.diagnosis.parse', catalog['error.diagnosis.parse'])
      mocks.translations.set('error.diagnosis.go_to_settings', catalog['error.diagnosis.go_to_settings'])
      mocks.translations.set('HTTP 400', catalog['error.http.400'])
    })

    it.each([
      'Request was blocked due to safety_settings being invalid',
      'Invalid value for safety settings[0].category',
      'Invalid JSON payload received. Unknown name "blocked due to safety_settings" at \'request\': Cannot find field.'
    ])('shows parameter guidance and opens the original error details: %s', async (providerMessage) => {
      const user = userEvent.setup()
      const navigateErrorTarget = vi.fn()
      const openErrorDetail = vi.fn()
      mocks.actions = { navigateErrorTarget, openErrorDetail }

      const error = serializeError(
        new APICallError({
          message: 'Bad Request',
          url: 'https://gateway.example.com/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({ error: { message: providerMessage } })
        })
      )

      expect(error).toMatchObject({ message: providerMessage, statusCode: 400, providerErrorCategory: 'bad_request' })
      render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

      const title = screen.getByText(catalog['error.diagnosis.bad_request'])
      expect(title).toBeVisible()
      expect(screen.queryByText(catalog['error.diagnosis.content'])).not.toBeInTheDocument()
      const description = screen.getByText(providerMessage, { exact: false })
      expect(description).toBeVisible()
      expect(description).toHaveTextContent(catalog['error.http.400'])
      const settingsButton = screen.getByRole('button', { name: catalog['error.diagnosis.go_to_settings'] })
      expect(settingsButton).toBeVisible()
      await user.click(settingsButton)
      expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')

      await user.click(title)
      expect(openErrorDetail).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.objectContaining({ message: providerMessage, statusCode: 400 }) })
      )
    })

    it('shows a parse diagnosis for a quoted field name and opens the original error details', async () => {
      const user = userEvent.setup()
      const providerMessage = 'Unexpected token in "blocked due to safety_settings"'
      const openErrorDetail = vi.fn()
      mocks.actions = { openErrorDetail }

      const error = serializeError(
        new APICallError({
          message: 'Bad Request',
          url: 'https://gateway.example.com/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({ error: { message: providerMessage } })
        })
      )

      expect(error).toMatchObject({ message: providerMessage, statusCode: 400, providerErrorCategory: 'parse' })
      render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

      const title = screen.getByText(catalog['error.diagnosis.parse'])
      expect(title).toBeVisible()
      expect(screen.queryByText(catalog['error.diagnosis.content'])).not.toBeInTheDocument()
      expect(screen.getByText(providerMessage, { exact: false })).toBeVisible()

      await user.click(title)
      expect(openErrorDetail).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.objectContaining({ message: providerMessage, statusCode: 400 }) })
      )
    })
  })

  it.each([
    "Invalid value for 'safety_settings[0].category': safety_settings are not supported for this model version.",
    'Invalid JSON payload received. Unknown name "safetySettings" at \'generation_config\': Cannot find field.',
    'Invalid JSON payload received. Invalid value at \'safety_settings[4].category\' (type.googleapis.com/google.ai.generativelanguage.v1beta.HarmCategory), "HARM_CATEGORY_CIVIC_INTEGRITY"'
  ])('shows parameter guidance and settings for a rejected safety_settings field: %s', async (providerMessage) => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
    mocks.translations.set('error.diagnosis.parse', enUS['error.diagnosis.parse'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])

    const error = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: providerMessage } })
      })
    )

    expect(error).toMatchObject({ providerErrorCategory: 'bad_request' })
    expect(error.providerErrorCategory).not.toBe('parse')
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

    expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
    expect(screen.queryByText(enUS['error.diagnosis.parse'])).not.toBeInTheDocument()
    const description = screen.getByText(providerMessage, { exact: false })
    expect(description).toBeVisible()
    expect(description).toHaveTextContent(enUS['error.http.400'])
    const settingsButton = screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL })
    expect(settingsButton).toBeVisible()
    await user.click(settingsButton)
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  it('keeps a code-only content rejection after provider payload redaction', () => {
    const providerMessage = 'Request declined.'
    mocks.actions = { navigateErrorTarget: vi.fn() }
    mocks.translations.set('error.diagnosis.content', enUS['error.diagnosis.content'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])

    const error = serializeError(
      new APICallError({
        message: 'Bad Request',
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        data: { error: { code: 'content_filter', message: providerMessage } }
      })
    )

    expect(error).toMatchObject({
      statusCode: 400,
      providerErrorCategory: 'content',
      message: providerMessage,
      responseBody: null,
      data: null
    })
    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

    expect(screen.getByText(enUS['error.diagnosis.content'])).toBeVisible()
    expect(screen.getByText(providerMessage)).toBeVisible()
    expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
  })

  it.each<SerializedError & { message: string }>([
    {
      name: null,
      message: 'Error code: 400 - At most 3 image(s) may be provided in one prompt.',
      stack: null,
      streamStage: 'response-stream'
    },
    {
      name: null,
      message: 'At most 3 image(s) may be provided in one prompt.',
      stack: null,
      statusCode: 400,
      providerErrorCategory: 'bad_request',
      streamStage: 'response-stream'
    }
  ])('shows image-count recovery and provider detail for a streamed rejection (#22185)', (error) => {
    mocks.actions = { navigateErrorTarget: vi.fn() }
    mocks.translations.set('error.diagnosis.image_count_limit', enUS['error.diagnosis.image_count_limit'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])

    render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)

    expect(screen.getByText(enUS['error.diagnosis.image_count_limit'])).toBeVisible()
    expect(screen.getByText(error.message, { exact: true })).toBeVisible()
    expect(screen.queryByText(enUS['error.http.400'], { exact: false })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
  })

  it('shows the HTTP 400 diagnosis and settings for a statusless streamed error with a leading code', () => {
    const providerMessage = 'Error code: 400 - Unsupported request parameter: custom_mode.'
    mocks.actions = { navigateErrorTarget: vi.fn() }
    mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
    mocks.translations.set('error.diagnosis.unknown', enUS['error.diagnosis.unknown'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: null, message: providerMessage, stack: null, streamStage: 'response-stream' }}
        message={message}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
    expect(screen.getByText(providerMessage)).toBeVisible()
    expect(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL })).toBeVisible()
    expect(screen.queryByText(enUS['error.diagnosis.unknown'])).not.toBeInTheDocument()
  })

  it('shows HTTP 400 guidance and provider detail for a structured streamed error', () => {
    const providerMessage = 'Unsupported request parameter: custom_mode.'
    mocks.actions = { navigateErrorTarget: vi.fn() }
    mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: null,
          message: providerMessage,
          stack: null,
          statusCode: 400,
          providerErrorCategory: 'bad_request',
          streamStage: 'response-stream'
        }}
        message={message}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.bad_request'])).toBeVisible()
    const description = screen.getByText(providerMessage, { exact: false })
    expect(description).toBeVisible()
    expect(description).toHaveTextContent(enUS['error.http.400'])
    expect(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL })).toBeVisible()
  })

  it('shows a Claude SDK request failure with its original error and provider settings', async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    const diagnoseMessageError = vi.fn().mockResolvedValue('AI summary')
    const providerMessage = 'API Error: 400 Provider returned error'
    mocks.actions = { navigateErrorTarget, diagnoseMessageError }
    mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
    mocks.translations.set('HTTP 400', enUS['error.http.400'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ClaudeCodeResultError',
          message: providerMessage,
          stack: null,
          statusCode: 400
        }}
        message={message}
      />
    )

    expect(screen.getByText('Provider request failed (HTTP 400)')).toBeInTheDocument()
    const description = screen.getByText(providerMessage, { exact: false })
    expect(description).toBeInTheDocument()
    expect(description).toHaveTextContent(enUS['error.http.400'])
    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
    expect(diagnoseMessageError).not.toHaveBeenCalled()
  })

  // #25526: Claude Code formats HTTP 400 rejections as `API Error: 400 {json}`; the upstream
  // reason must remain visible instead of being stripped by container filtering.
  it('surfaces the upstream message from a Claude Code JSON 400 error', () => {
    mocks.translations.set('error.diagnosis.bad_request', enUS['error.diagnosis.bad_request'])
    mocks.translations.set('error.http.400', enUS['error.http.400'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'ClaudeCodeResultError',
          message:
            'API Error: 400 {"code":"11-128","message":"Illegal API invocation from an unapproved channel","type":"error","error":{"code":"11-128","type":"invalid_request_error","message":"Illegal API invocation from an unapproved channel"}}',
          stack: null,
          statusCode: 400
        }}
        message={message}
      />
    )

    expect(screen.getByText('Provider request failed (HTTP 400)')).toBeInTheDocument()
    expect(screen.getByText(/Illegal API invocation from an unapproved channel/)).toBeInTheDocument()
  })

  it('requires another click to diagnose in a changed app language', async () => {
    const user = userEvent.setup()
    const diagnoseMessageError = vi.fn().mockResolvedValueOnce('English summary').mockResolvedValueOnce('中文摘要')
    mocks.actions = { diagnoseMessageError }
    const error = {
      name: 'UnknownError',
      message: 'unmapped provider failure',
      stack: null,
      i18nKey: 'missing_app_error'
    }

    const { rerender } = render(<ErrorBlock partId="message-1-part-0" error={error} message={message} />)
    await user.click(screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL }))
    expect(await screen.findByText('English summary')).toBeInTheDocument()

    mocks.language = 'zh-CN'
    rerender(<ErrorBlock partId="message-1-part-0" error={{ ...error }} message={message} />)

    expect(diagnoseMessageError).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL }))
    expect(await screen.findByText('中文摘要')).toBeInTheDocument()
    expect(diagnoseMessageError).toHaveBeenLastCalledWith(expect.objectContaining({ language: 'zh-CN' }))
  })

  it('hides the AI summary and the button when data collection is turned off after a diagnosis', async () => {
    const user = userEvent.setup()
    const diagnoseMessageError = vi.fn().mockResolvedValue('AI summary')
    mocks.actions = { diagnoseMessageError }

    const { rerender } = render(<ErrorBlock partId="message-1-part-0" error={unknownError} message={message} />)
    await user.click(screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL }))
    expect(await screen.findByText('AI summary')).toBeInTheDocument()

    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', false)
    // The mocked preference hook has no subscription, so a new prop identity re-renders the memoized block.
    rerender(<ErrorBlock partId="message-1-part-0" error={{ ...unknownError }} message={message} />)

    expect(screen.queryByText('AI summary')).toBeNull()
    expect(screen.queryByRole('button', { name: AI_DIAGNOSIS_LABEL })).toBeNull()
    expect(diagnoseMessageError).toHaveBeenCalledTimes(1)
  })

  it('sends a single diagnosis request for a double click', async () => {
    const user = userEvent.setup()
    let release!: (summary: string) => void
    const diagnoseMessageError = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve
        })
    )
    mocks.actions = { diagnoseMessageError }

    render(<ErrorBlock partId="message-1-part-0" error={unknownError} message={message} />)
    const button = screen.getByRole('button', { name: AI_DIAGNOSIS_LABEL })
    await user.click(button)
    expect(button).toBeDisabled()
    await user.click(button)
    release('AI summary')

    expect(await screen.findByText('AI summary')).toBeInTheDocument()
    expect(diagnoseMessageError).toHaveBeenCalledTimes(1)
  })

  it('offers network settings for a client-certificate authentication failure', async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'StreamError',
          message: 'net::ERR_SSL_CLIENT_AUTH_CERT_NEEDED',
          stack: 'Error: net::ERR_SSL_CLIENT_AUTH_CERT_NEEDED'
        }}
        message={message}
      />
    )

    expect(screen.getByText('error.diagnosis.proxy')).toBeInTheDocument()
    await user.click(screen.getByText(GO_TO_SETTINGS_LABEL))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/general')
  })

  it('identifies a deleted provider in a streamed turn and opens the provider list', () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set('error.diagnosis.provider_unavailable', enUS['error.diagnosis.provider_unavailable'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'Error',
          message: "Provider with id 'removed-provider' not found",
          streamStage: 'response-stream',
          stack: null
        }}
        message={message}
      />
    )

    expect(
      screen.getByText(
        'Provider removed-provider no longer exists in this app. Choose a model from another provider in this conversation.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText('error.diagnosis.stream')).toBeNull()
    fireEvent.click(screen.getByText(GO_TO_SETTINGS_LABEL))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider')
  })

  // #22571: the stale assistant-bound model is gone from the install, so the headline must name
  // that layer instead of the generic "no permission" text, and detail must not fall back to a
  // guessed provider/model.
  it('names the model that is missing from the app and keeps provider settings recovery', () => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set(
      'error.diagnosis.model_unavailable',
      'Model {{model}} no longer exists in this app — pick a replacement'
    )

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{
          name: 'DataApiError',
          message: "Model with id 'openai/gpt-test' not found",
          stack: null
        }}
        message={message}
      />
    )

    expect(
      screen.getByText('Model openai/gpt-test no longer exists in this app — pick a replacement')
    ).toBeInTheDocument()
    expect(screen.queryByText('error.diagnosis.bad_request')).toBeNull()
    fireEvent.click(screen.getByText(GO_TO_SETTINGS_LABEL))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  it.each([
    'Cannot resolve modelId: not in request and assistant has no model',
    'Cannot resolve providerId: not in request and assistant has no model'
  ])('shows configuration guidance without inventing a model for %s', (errorMessage) => {
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set('code.select_provider_model', enUS['code.select_provider_model'])
    mocks.translations.set('error.diagnosis.model_unavailable', enUS['error.diagnosis.model_unavailable'])

    render(
      <ErrorBlock
        partId="message-1-part-0"
        error={{ name: 'Error', message: errorMessage, stack: null }}
        message={message}
      />
    )

    expect(screen.getByText(enUS['code.select_provider_model'])).toBeInTheDocument()
    expect(screen.queryByText(/Model not no longer/)).toBeNull()
    expect(screen.queryByText(errorMessage)).toBeNull()
    expect(screen.queryByText('error.diagnosis.bad_request')).toBeNull()
    fireEvent.click(screen.getByText(GO_TO_SETTINGS_LABEL))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider?id=openai')
  })

  // #25414: Work conversations referencing a deleted/unavailable provider throw
  // DataApiErrorFactory.notFound('Provider', id) and must explain the missing provider
  // with provider-settings recovery instead of showing a stream/network interruption.
  it('names the missing custom provider and offers settings recovery instead of a stream interruption', async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set('error.diagnosis.provider_unavailable', enUS['error.diagnosis.provider_unavailable'])
    mocks.translations.set('error.diagnosis.stream', enUS['error.diagnosis.stream'])

    const workMessage: MessageListItem = {
      id: 'message-work-1',
      role: 'assistant',
      topicId: 'agent-topic-1',
      parentId: 'user-1',
      createdAt: '',
      status: 'error',
      modelId: 'deleted-provider::gpt-4o'
    }

    render(
      <ErrorBlock
        partId="message-work-1-part-0"
        error={{
          name: 'DataApiError',
          message: "Provider with id 'deleted-provider' not found",
          stack: null,
          streamStage: 'response-stream'
        }}
        message={workMessage}
      />
    )

    expect(
      screen.getByText(
        'Provider deleted-provider no longer exists in this app. Choose a model from another provider in this conversation.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.stream'])).not.toBeInTheDocument()
    expect(screen.queryByText("Provider with id 'deleted-provider' not found")).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider')
  })

  it('still identifies the missing provider and navigates to provider settings when message lacks a model', async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set('error.diagnosis.provider_unavailable', enUS['error.diagnosis.provider_unavailable'])
    mocks.translations.set('error.diagnosis.stream', enUS['error.diagnosis.stream'])

    const modellessMessage: MessageListItem = {
      id: 'message-work-2',
      role: 'assistant',
      topicId: 'agent-topic-1',
      parentId: 'user-1',
      createdAt: '',
      status: 'error'
    }

    render(
      <ErrorBlock
        partId="message-work-2-part-0"
        error={{
          name: 'DataApiError',
          message: "Provider with id 'missing-provider' not found",
          stack: null,
          streamStage: 'response-stream'
        }}
        message={modellessMessage}
      />
    )

    expect(
      screen.getByText(
        'Provider missing-provider no longer exists in this app. Choose a model from another provider in this conversation.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.stream'])).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider')
  })

  it('translates registered missing providers and interpolates unknown IDs like common.close literally', () => {
    mocks.translations.set('error.diagnosis.provider_unavailable', enUS['error.diagnosis.provider_unavailable'])
    mocks.translations.set('provider.openai', enUS['provider.openai'])
    mocks.translations.set('common.close', enUS['common.close'])

    const { rerender } = render(
      <ErrorBlock
        partId="message-work-label-1"
        error={JSON.parse(
          JSON.stringify({
            ...serializeError(DataApiErrorFactory.notFound('Provider', 'common.close')),
            streamStage: 'response-stream'
          })
        )}
        message={message}
      />
    )

    expect(
      screen.getByText(
        'Provider common.close no longer exists in this app. Choose a model from another provider in this conversation.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/Provider Close no longer exists/)).not.toBeInTheDocument()

    rerender(
      <ErrorBlock
        partId="message-work-label-2"
        error={JSON.parse(
          JSON.stringify({
            ...serializeError(DataApiErrorFactory.notFound('Provider', 'openai')),
            streamStage: 'response-stream'
          })
        )}
        message={message}
      />
    )

    expect(
      screen.getByText(
        'Provider OpenAI no longer exists in this app. Choose a model from another provider in this conversation.'
      )
    ).toBeInTheDocument()
  })

  it("delivers apostrophe provider IDs (team's-relay) through the serialized Work error path", async () => {
    const user = userEvent.setup()
    const navigateErrorTarget = vi.fn()
    mocks.actions = { navigateErrorTarget }
    mocks.translations.set('error.diagnosis.provider_unavailable', enUS['error.diagnosis.provider_unavailable'])
    mocks.translations.set('error.diagnosis.stream', enUS['error.diagnosis.stream'])

    const serializedWorkError = JSON.parse(
      JSON.stringify({
        ...serializeError(DataApiErrorFactory.notFound('Provider', "team's-relay")),
        streamStage: 'response-stream'
      })
    ) as SerializedError

    render(
      <ErrorBlock
        partId="message-work-apostrophe"
        error={serializedWorkError}
        message={{ ...message, topicId: 'agent-topic-1', modelId: "team's-relay::gpt-4o" }}
      />
    )

    expect(
      screen.getByText(
        "Provider team's-relay no longer exists in this app. Choose a model from another provider in this conversation."
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.stream'])).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: GO_TO_SETTINGS_LABEL }))
    expect(navigateErrorTarget).toHaveBeenCalledWith('/settings/provider')
  })

  it.each([
    [402, 'error.diagnosis.quota'],
    [429, 'error.diagnosis.rate_limit']
  ] as const)(
    'preserves %i (%s) diagnosis in serialized upstream responses mimicking missing-provider text',
    (statusCode, expectedHeadlineKey) => {
      const apiError = new APICallError({
        message: "Provider with id 'custom-1' not found",
        url: 'https://gateway.example.com/v1/chat/completions',
        requestBodyValues: {},
        statusCode,
        responseBody: JSON.stringify({ error: { message: "Provider with id 'custom-1' not found" } })
      })
      const serialized = JSON.parse(JSON.stringify(serializeError(apiError))) as SerializedError

      render(<ErrorBlock partId={`message-upstream-${statusCode}`} error={serialized} message={message} />)

      expect(screen.getByText(expectedHeadlineKey)).toBeInTheDocument()
      expect(screen.queryByText('error.diagnosis.provider_unavailable')).not.toBeInTheDocument()
    }
  )

  it.each<{ label: string; error: SerializedError }>([
    {
      label: 'fresh tagged error',
      error: {
        name: 'Error',
        message: 'Compaction failed: Summarization failed: Provider finish_reason: content_filter',
        stack: null,
        i18nKey: 'compaction_content_filtered'
      }
    },
    {
      label: 'historical persisted error',
      error: {
        name: 'Error',
        message: 'Compaction failed: Summarization failed: Provider finish_reason: content_filter',
        stack: null
      }
    }
  ])('renders compaction content filter heading, raw detail, and recovery actions ($label)', ({ error }) => {
    const renderCompactionRecoveryActions = vi.fn(() => <div data-testid="recovery-actions">Recovery</div>)
    mocks.actions = { renderCompactionRecoveryActions }
    mocks.translations = new Map(Object.entries(enUS))
    mocks.i18nKeys = new Set(mocks.translations.keys())

    render(<ErrorBlock partId="compaction-part" error={error} message={message} />)

    expect(screen.getByText(enUS['error.diagnosis.compaction_content_filtered'])).toBeInTheDocument()
    expect(screen.getByText(error.message!)).toBeInTheDocument()
    expect(screen.queryByText(enUS['error.diagnosis.content'])).not.toBeInTheDocument()
    expect(renderCompactionRecoveryActions).toHaveBeenCalledExactlyOnceWith(message)
    expect(screen.getByTestId('recovery-actions')).toBeInTheDocument()
  })

  it('does not render compaction recovery actions for ordinary content_filter errors', () => {
    const renderCompactionRecoveryActions = vi.fn(() => <div data-testid="recovery-actions">Recovery</div>)
    mocks.actions = { renderCompactionRecoveryActions }
    mocks.translations = new Map(Object.entries(enUS))
    mocks.i18nKeys = new Set(mocks.translations.keys())

    render(
      <ErrorBlock
        partId="content-part"
        error={{ name: 'Error', message: 'Provider finish_reason: content_filter', stack: null }}
        message={message}
      />
    )

    expect(screen.getByText(enUS['error.diagnosis.content'])).toBeInTheDocument()
    expect(renderCompactionRecoveryActions).not.toHaveBeenCalled()
    expect(screen.queryByTestId('recovery-actions')).not.toBeInTheDocument()
  })

  it.each<{ label: string; error: SerializedError }>([
    {
      label: 'serialized with providerErrorCategory',
      error: {
        name: 'ClaudeCodeResultError',
        message:
          'CherryIN / google/gemini-3.6-flash declined this request due to its safety policy. Modify your prompt, switch to another model, or start a new session to continue.',
        stack: null,
        finishReason: 'refusal',
        providerErrorCategory: 'content'
      }
    },
    {
      label: 'serialized with finishReason only',
      error: {
        name: 'ClaudeCodeResultError',
        message:
          'CherryIN / google/gemini-3.6-flash declined this request due to its safety policy. Modify your prompt, switch to another model, or start a new session to continue.',
        stack: null,
        finishReason: 'refusal'
      }
    }
  ])(
    'renders a non-Anthropic Claude refusal as content without AUP link, settings link, or AI diagnosis ($label)',
    ({ error }) => {
      mocks.translations = new Map(Object.entries(enUS))
      mocks.i18nKeys = new Set(mocks.translations.keys())
      const navigateErrorTarget = vi.fn()
      const diagnoseMessageError = vi.fn()
      mocks.actions = { navigateErrorTarget, diagnoseMessageError }

      render(<ErrorBlock partId="refusal-part" error={error} message={{ ...message, status: 'error' }} />)

      expect(screen.getByText(enUS['error.diagnosis.content'])).toBeInTheDocument()
      expect(screen.queryByText(enUS['error.diagnosis.unknown'])).not.toBeInTheDocument()
      expect(screen.queryByText(enUS['error.diagnosis.auth'])).not.toBeInTheDocument()
      expect(screen.queryByText(enUS['error.diagnosis.permission'])).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: GO_TO_SETTINGS_LABEL })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: AI_DIAGNOSIS_LABEL })).not.toBeInTheDocument()
      expect(screen.getByText(/CherryIN \/ google\/gemini-3\.6-flash/)).toBeInTheDocument()
      expect(screen.getByText(/switch to another model/i)).toBeInTheDocument()
      expect(screen.queryByText(/anthropic\.com\/legal\/aup/i)).not.toBeInTheDocument()
    }
  )

  // #25237 / #25401: AI SDK tool-input JSON parse failures must report an invalid AI response
  // naming the tool and parse failure instead of blaming network/stream stability.
  it.each([
    {
      language: 'en-US' as const,
      toolName: 'write',
      toolInput: '{"path": "/workspace/doc.md", "content": "# Private draft mentioning network timeout'
    },
    {
      language: 'zh-CN' as const,
      toolName: 'AskUserQuestion',
      toolInput: '{"questions": [{"description": "私密草稿截断内容'
    }
  ])(
    'renders parse diagnosis and safe tool failure detail for $toolName ($language)',
    ({ language, toolName, toolInput }) => {
      const catalog = language === 'en-US' ? enUS : zhCN
      mocks.language = language
      mocks.translations = new Map(Object.entries(catalog))

      const { container } = render(
        <ErrorBlock
          partId="message-1-part-0"
          error={{
            name: 'AI_InvalidToolInputError',
            message: `Invalid input for tool ${toolName}: JSON parsing failed: Text: ${toolInput}`,
            toolName,
            toolInput,
            stack: null,
            streamStage: 'response-stream'
          }}
          message={message}
        />
      )

      expect(screen.getByText(catalog['error.diagnosis.tool_arguments'], { exact: true })).toBeInTheDocument()
      expect(
        screen.getByText(`Invalid input for tool ${toolName}: JSON parsing failed`, { exact: true })
      ).toBeInTheDocument()
      expect(screen.queryByText(catalog['error.diagnosis.stream'], { exact: true })).not.toBeInTheDocument()
      expect(screen.queryByText(catalog['error.diagnosis.network'], { exact: true })).not.toBeInTheDocument()
      expect(screen.queryByText(catalog['error.diagnosis.go_to_settings'], { exact: true })).not.toBeInTheDocument()
      expect(container).not.toHaveTextContent(toolInput)
    }
  )
})
