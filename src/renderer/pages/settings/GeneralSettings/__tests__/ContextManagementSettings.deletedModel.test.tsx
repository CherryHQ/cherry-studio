import '@testing-library/jest-dom/vitest'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import type { DefaultModelSelectorProps } from '@renderer/components/DefaultModelSelector'
import { useModelMutations } from '@renderer/hooks/useModel'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { Model } from '@shared/data/types/model'

vi.unmock('@data/hooks/useDataApi')

const prefs = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  setters: {} as Record<string, ReturnType<typeof vi.fn>>
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    prefs.setters[key] ??= vi.fn()
    return [prefs.state[key], prefs.setters[key]]
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryStudioUi>()),
  Divider: () => <hr />,
  Switch: ({ checked, onCheckedChange }: { checked: boolean; onCheckedChange: (checked: boolean) => void }) => (
    <input
      type="checkbox"
      role="switch"
      checked={!!checked}
      onChange={(event) => onCheckedChange(event.currentTarget.checked)}
    />
  ),
  HelpTooltip: ({ content, ariaLabel }: { content: string; ariaLabel?: string }) => (
    <span aria-label={ariaLabel} data-tooltip-content={content} />
  )
}))

vi.mock('@renderer/hooks/useProvider', () => ({ useProviders: () => ({ providers: [] }) }))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/components/DefaultModelSelector', () => ({
  DefaultModelSelector: ({ model, placeholder }: DefaultModelSelectorProps) => (
    <button type="button">{model?.name ?? placeholder}</button>
  )
}))

import { ContextManagementSettings } from '../ContextManagementSettings'

const testModel: Model = {
  id: 'custom::test-compress',
  providerId: 'custom',
  apiModelId: 'test-compress',
  name: 'Test Compress Model',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
}

describe('ContextManagementSettings live model deletion', () => {
  let exists = true

  beforeEach(() => {
    vi.clearAllMocks()
    exists = true
    prefs.state = {
      'chat.context_settings.enabled': true,
      'chat.context_settings.max_messages': null,
      'chat.context_settings.truncate_threshold': 50_000,
      'chat.context_settings.compress.enabled': true,
      'chat.context_settings.compress.model_id': testModel.id,
      'chat.context_settings.compress.threshold_percent': 80
    }
    vi.spyOn(dataApiService, 'get').mockImplementation(async (path: string) => {
      if (path === `/models/${testModel.id}`) {
        if (!exists) throw DataApiErrorFactory.notFound('Model', 'custom/test-compress')
        return testModel as never
      }
      return [] as never
    })
    vi.spyOn(dataApiService, 'delete').mockImplementation(async (path: string) => {
      if (path === `/models/${testModel.id}`) {
        exists = false
      }
      return undefined as never
    })
  })

  it('shows the unavailable warning on an already open page when the saved compression model is deleted via DataApi notification', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextManagementSettings />
      </SWRConfig>
    )

    expect(await screen.findByRole('button', { name: 'Test Compress Model' })).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    exists = false
    await act(async () => {
      MockUseDataApiUtils.emitDataChange([{ endpoint: '/models', kind: 'membership', entityIds: [testModel.id] }])
    })

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'settings.models.context_management.compress_model_unavailable'
      )
    })
    expect(
      screen.getByRole('button', { name: 'settings.models.context_management.compress_model_follow' })
    ).toBeEnabled()
    expect(prefs.setters['chat.context_settings.compress.model_id']).not.toHaveBeenCalled()
  })

  it('shows the unavailable warning on an already open page when deleteModel runs in the same window within the deduping window', async () => {
    let deleteCurrentModel!: () => Promise<void>
    const Deleter = () => {
      const { deleteModel } = useModelMutations()
      deleteCurrentModel = () => deleteModel('custom', 'test-compress')
      return null
    }

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContextManagementSettings />
        <Deleter />
      </SWRConfig>
    )

    expect(await screen.findByRole('button', { name: 'Test Compress Model' })).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    await act(async () => {
      await deleteCurrentModel()
    })

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'settings.models.context_management.compress_model_unavailable'
      )
    })
    expect(
      screen.getByRole('button', { name: 'settings.models.context_management.compress_model_follow' })
    ).toBeEnabled()
  })
})
