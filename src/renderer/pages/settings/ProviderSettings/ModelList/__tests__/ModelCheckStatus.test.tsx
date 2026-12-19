import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type { ApiKeyWithStatus, ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { HealthStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import type { SerializedError } from '@renderer/types/error'
import type { Model } from '@shared/data/types/model'
import type { ApiKeyEntry } from '@shared/data/types/provider'

import ModelCheckStatus from '../ModelCheckStatus'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mockUseModels = vi.hoisted(() => ({ models: [] as Model[] }))
vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({ models: mockUseModels.models, isLoading: false, error: undefined, refetch: vi.fn() })
}))

const translations: Record<string, string> = {
  'settings.models.check.failed': 'Failed',
  'settings.models.check.generation_output_image': 'an image',
  'settings.models.check.keys_failed_count': '{{failed}}/{{total}} keys failed',
  'settings.models.check.latency': 'Latency {{latency}} milliseconds',
  'settings.models.check.passed': 'Passed',
  'settings.models.check.skip_reason_generation_cost':
    'Checking this model would generate {{output}} and consume quota, so it is skipped by default.',
  'settings.models.check.status_checking': 'Checking…',
  'settings.models.check.status_skipped': 'Skipped',
  'settings.models.check.unavailable.free_disclaimer': 'Third-party free availability can change at any time.',
  'settings.models.check.unavailable.last_checked': 'Last checked {{time}}',
  'settings.models.check.unavailable.retired': 'Retired by the provider.',
  'settings.models.check.unavailable.temporary': 'Temporary provider failure.',
  'settings.models.check.unavailable.unknown': 'Unknown state.',
  'settings.models.check.unavailable.title': 'This model is currently unavailable',
  'settings.models.check.unavailable.view_alternatives': 'View alternatives',
  'settings.models.check.unavailable.details': 'Provider details'
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string | number>) => {
      const template = translations[key] ?? key
      return Object.entries(values ?? {}).reduce(
        (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
        template
      )
    },
    i18n: { language: 'en' }
  })
}))

const model: Model = {
  id: 'openai::chat',
  providerId: 'openai',
  name: 'Chat',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
}

const apiKeyEntries: ApiKeyEntry[] = [
  { id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true },
  { id: 'key-2', key: 'sk-secondary', label: 'Secondary', isEnabled: true },
  { id: 'key-3', key: 'sk-tertiary', label: 'Tertiary', isEnabled: true }
]

function error(message: string, name = 'Error'): SerializedError {
  return { name, message, stack: null }
}

function keyResult(
  entry: ApiKeyEntry,
  result: { kind: 'ok'; latency: number } | { kind: 'failed'; error: SerializedError }
): ApiKeyWithStatus {
  const credential = { kind: 'api-key' as const, entry }
  if (result.kind === 'ok') {
    return {
      kind: 'ok',
      credential,
      status: HealthStatus.SUCCESS,
      checking: false,
      latency: result.latency
    }
  }
  return {
    kind: 'failed',
    credential,
    status: HealthStatus.FAILED,
    checking: false,
    error: result.error
  }
}

function renderStatus(result: ModelWithStatus, entries: readonly ApiKeyEntry[] = apiKeyEntries) {
  return render(
    <div data-testid="model-row">
      <ModelCheckStatus
        result={result}
        apiKeyEntries={entries}
        savingKeyId={null}
        onToggleKey={vi.fn(async () => undefined)}
      />
    </div>
  )
}

describe('ModelCheckStatus', () => {
  it('announces that the model is being checked', () => {
    renderStatus({
      kind: 'checking',
      model,
      status: HealthStatus.NOT_CHECKED,
      checking: true,
      keyResults: []
    })

    expect(screen.getByLabelText('Chat: Checking…')).toBeInTheDocument()
    expect(screen.getByText('Checking…')).toBeInTheDocument()
  })

  it('summarizes how many API keys failed when only some checks fail', () => {
    renderStatus({
      kind: 'failed',
      model,
      status: HealthStatus.FAILED,
      checking: false,
      keyResults: [
        keyResult(apiKeyEntries[0], { kind: 'ok', latency: 42 }),
        keyResult(apiKeyEntries[1], { kind: 'failed', error: error('secondary key failed') })
      ],
      error: error('secondary key failed'),
      latency: 42
    })

    expect(screen.getByRole('button', { name: 'Chat: 1/2 keys failed' })).toBeInTheDocument()
  })

  it('shows Failed without an inline error summary and portals every complete error', async () => {
    const user = userEvent.setup()
    renderStatus({
      kind: 'failed',
      model,
      status: HealthStatus.FAILED,
      checking: false,
      keyResults: [
        keyResult(apiKeyEntries[0], { kind: 'failed', error: error(' ', '') }),
        keyResult(apiKeyEntries[1], { kind: 'failed', error: error('first key failure details') }),
        keyResult(apiKeyEntries[2], { kind: 'failed', error: error('second key failure details') })
      ],
      error: error('aggregate provider failure')
    })
    const trigger = screen.getByRole('button', { name: 'Chat: Failed' })
    await user.click(trigger)

    let popover: HTMLElement | null = null
    await waitFor(() => {
      popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]')
      expect(popover).toBeInTheDocument()
    })

    expect(within(popover!).queryByText('aggregate provider failure')).not.toBeInTheDocument()
    expect(within(popover!).getByText('first key failure details')).toBeInTheDocument()
    expect(within(popover!).getByText('second key failure details')).toBeInTheDocument()
  })

  it('shows a complete reason for a skipped model', async () => {
    const user = userEvent.setup()
    renderStatus(
      {
        kind: 'skipped',
        model,
        status: HealthStatus.NOT_CHECKED,
        checking: false,
        keyResults: [],
        skipReason: { kind: 'generation_cost', output: 'image' }
      },
      []
    )

    await user.click(screen.getByRole('button', { name: 'Chat: Skipped' }))

    expect(
      await screen.findByText(
        'Checking this model would generate an image and consume quota, so it is skipped by default.'
      )
    ).toBeInTheDocument()
  })

  it('explains an unavailable CherryIN model with reason, last checked, and alternatives', async () => {
    const user = userEvent.setup()
    const cherryInModel: Model = {
      id: 'cherryin::stepfun-step-3-5-flash-free',
      providerId: 'cherryin',
      apiModelId: 'stepfun/step-3.5-flash:free',
      name: 'Step 3.5 Flash (Free)',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    const alternative: Model = {
      id: 'cherryin::qwen-free',
      providerId: 'cherryin',
      apiModelId: 'qwen/qwen3.5-9b(free)',
      name: 'Qwen Free',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    mockUseModels.models = [cherryInModel, alternative]
    const onViewAlternatives = vi.fn()
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'failed',
            model: cherryInModel,
            status: HealthStatus.FAILED,
            checking: false,
            keyResults: [keyResult(apiKeyEntries[0], { kind: 'failed', error: error('model has been retired') })],
            checkedAt: new Date('2026-12-01T10:00:00Z').getTime()
          }}
          apiKeyEntries={apiKeyEntries}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
          provider={{ websites: { models: 'https://open.cherryin.ai/pricing' } } as never}
          onViewAlternatives={onViewAlternatives}
          onOpenProviderDetails={vi.fn()}
        />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Step 3.5 Flash (Free): Failed' }))
    expect(await screen.findByText('This model is currently unavailable')).toBeInTheDocument()
    expect(screen.getByText('Retired by the provider.')).toBeInTheDocument()
    expect(screen.getByText('Third-party free availability can change at any time.')).toBeInTheDocument()
    expect(screen.getByText(/Last checked /)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Qwen Free' }))
    expect(onViewAlternatives).toHaveBeenCalledWith(alternative)
    mockUseModels.models = []
  })

  it('uses structured status over misleading text for CherryIN failures', async () => {
    const user = userEvent.setup()
    const cherryInModel: Model = {
      id: 'cherryin::stepfun-step-3-5-flash-free',
      providerId: 'cherryin',
      apiModelId: 'stepfun/step-3.5-flash:free',
      name: 'Step 3.5 Flash (Free)',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    mockUseModels.models = [cherryInModel]
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'failed',
            model: cherryInModel,
            status: HealthStatus.FAILED,
            checking: false,
            keyResults: [
              keyResult(apiKeyEntries[0], {
                kind: 'failed',
                error: {
                  name: 'AI_APICallError',
                  message: 'model unavailable',
                  stack: null,
                  statusCode: 503,
                  providerErrorCategory: 'server'
                }
              })
            ],
            checkedAt: Date.now()
          }}
          apiKeyEntries={apiKeyEntries}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
        />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Step 3.5 Flash (Free): Failed' }))
    expect(await screen.findByText('This model is currently unavailable')).toBeInTheDocument()
    expect(screen.getByText('Temporary provider failure.')).toBeInTheDocument()
    mockUseModels.models = []
  })

  it('excludes already-failed alternatives from CherryIN suggestions', async () => {
    const user = userEvent.setup()
    const cherryInModel: Model = {
      id: 'cherryin::stepfun-step-3-5-flash-free',
      providerId: 'cherryin',
      apiModelId: 'stepfun/step-3.5-flash:free',
      name: 'Step 3.5 Flash (Free)',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    const failedAlt: Model = {
      id: 'cherryin::aaa-failed',
      providerId: 'cherryin',
      apiModelId: 'aaa-failed',
      name: 'AAA Failed',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    const workingAlt: Model = {
      id: 'cherryin::zzz-working',
      providerId: 'cherryin',
      apiModelId: 'zzz-working',
      name: 'ZZZ Working',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    mockUseModels.models = [cherryInModel, failedAlt, workingAlt]
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'failed',
            model: cherryInModel,
            status: HealthStatus.FAILED,
            checking: false,
            keyResults: [keyResult(apiKeyEntries[0], { kind: 'failed', error: error('model has been retired') })],
            checkedAt: Date.now()
          }}
          apiKeyEntries={apiKeyEntries}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
          failedModelIds={new Set([failedAlt.id])}
        />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Step 3.5 Flash (Free): Failed' }))
    expect(await screen.findByText('This model is currently unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'AAA Failed' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ZZZ Working' })).toBeInTheDocument()
    mockUseModels.models = []
  })

  it('does not mark partially successful CherryIN models as unavailable', async () => {
    const user = userEvent.setup()
    const cherryInModel: Model = {
      id: 'cherryin::stepfun-step-3-5-flash-free',
      providerId: 'cherryin',
      apiModelId: 'stepfun/step-3.5-flash:free',
      name: 'Step 3.5 Flash (Free)',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    mockUseModels.models = [cherryInModel]
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'failed',
            model: cherryInModel,
            status: HealthStatus.FAILED,
            checking: false,
            keyResults: [
              keyResult(apiKeyEntries[0], { kind: 'ok', latency: 42 }),
              keyResult(apiKeyEntries[1], { kind: 'failed', error: error('secondary key failed') })
            ],
            error: error('secondary key failed'),
            latency: 42
          }}
          apiKeyEntries={apiKeyEntries}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
        />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Step 3.5 Flash (Free): 1/2 keys failed' }))
    expect(screen.queryByText('This model is currently unavailable')).not.toBeInTheDocument()
    mockUseModels.models = []
  })

  it('does not mark skipped CherryIN models as unavailable', async () => {
    const user = userEvent.setup()
    const cherryInModel: Model = {
      id: 'cherryin::image-model',
      providerId: 'cherryin',
      apiModelId: 'image-model',
      name: 'Image Model',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    mockUseModels.models = [cherryInModel]
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'skipped',
            model: cherryInModel,
            status: HealthStatus.NOT_CHECKED,
            checking: false,
            keyResults: [],
            skipReason: { kind: 'generation_cost', output: 'image' }
          }}
          apiKeyEntries={[]}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
        />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Image Model: Skipped' }))
    expect(screen.queryByText('This model is currently unavailable')).not.toBeInTheDocument()
    mockUseModels.models = []
  })

  it('shows the retired explanation for a deprecated model whose probe was skipped', async () => {
    const user = userEvent.setup()
    const deprecatedModel: Model = {
      id: 'cherryin::image-model',
      providerId: 'cherryin',
      apiModelId: 'image-model',
      name: 'Image Model',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false,
      isDeprecated: true
    }
    mockUseModels.models = [deprecatedModel]
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'skipped',
            model: deprecatedModel,
            status: HealthStatus.NOT_CHECKED,
            checking: false,
            keyResults: [],
            skipReason: { kind: 'generation_cost', output: 'image' }
          }}
          apiKeyEntries={[]}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
          provider={{ id: 'cherryin' } as never}
        />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Image Model: Skipped' }))

    // Deprecation is metadata-backed, so the explanation (without a
    // last-checked timestamp — no probe ran) appears alongside the skip text.
    expect(await screen.findByText('This model is currently unavailable')).toBeInTheDocument()
    expect(screen.getByText('Retired by the provider.')).toBeInTheDocument()
    expect(screen.queryByText(/Last checked /)).not.toBeInTheDocument()
    expect(
      screen.getByText('Checking this model would generate an image and consume quota, so it is skipped by default.')
    ).toBeInTheDocument()
    mockUseModels.models = []
  })

  it('does not mark single-key failures as unavailable when other keys were not checked', async () => {
    const user = userEvent.setup()
    const cherryInModel: Model = {
      id: 'cherryin::stepfun-step-3-5-flash-free',
      providerId: 'cherryin',
      apiModelId: 'stepfun/step-3.5-flash:free',
      name: 'Step 3.5 Flash (Free)',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    mockUseModels.models = [cherryInModel]
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'failed',
            model: cherryInModel,
            status: HealthStatus.FAILED,
            checking: false,
            keyResults: [keyResult(apiKeyEntries[0], { kind: 'failed', error: error('rejected key') })],
            checkedAt: Date.now(),
            allEnabledCredentialsChecked: false
          }}
          apiKeyEntries={apiKeyEntries}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
          provider={{ id: 'cherryin' } as never}
        />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Step 3.5 Flash (Free): Failed' }))
    expect(screen.queryByText('This model is currently unavailable')).not.toBeInTheDocument()
    mockUseModels.models = []
  })

  it('keeps the retired explanation for deprecated models after a single-key pass', async () => {
    const user = userEvent.setup()
    const deprecatedModel: Model = {
      id: 'cherryin::stepfun-step-3-5-flash-free',
      providerId: 'cherryin',
      apiModelId: 'stepfun/step-3.5-flash:free',
      name: 'Step 3.5 Flash (Free)',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false,
      isDeprecated: true
    }
    mockUseModels.models = [deprecatedModel]
    render(
      <div data-testid="model-row">
        <ModelCheckStatus
          result={{
            kind: 'ok',
            model: deprecatedModel,
            status: HealthStatus.SUCCESS,
            checking: false,
            keyResults: [keyResult(apiKeyEntries[0], { kind: 'ok', latency: 42 })],
            checkedAt: Date.now(),
            allEnabledCredentialsChecked: false
          }}
          apiKeyEntries={apiKeyEntries}
          savingKeyId={null}
          onToggleKey={vi.fn(async () => undefined)}
          provider={{ id: 'cherryin' } as never}
        />
      </div>
    )

    // Deprecation is metadata-backed: a partial-coverage pass does not
    // suppress the unavailable explanation the badge promises.
    await user.click(screen.getByRole('button', { name: 'Step 3.5 Flash (Free): Passed' }))
    expect(screen.getByText('This model is currently unavailable')).toBeInTheDocument()
    expect(screen.getByText('Retired by the provider.')).toBeInTheDocument()
    mockUseModels.models = []
  })
})
