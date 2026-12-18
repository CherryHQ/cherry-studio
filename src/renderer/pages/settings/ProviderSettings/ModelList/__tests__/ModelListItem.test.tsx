import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import ModelListItem from '../ModelListItem'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key
    })
  }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn()
    })
  }
}))

vi.mock('@cherrystudio/ui/icons', () => ({
  useIcon: () => ({
    Avatar: ({ size, shape }: { size: number; shape: string }) => (
      <span data-testid="model-icon" data-size={size} data-shape={shape} />
    )
  })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    Avatar: ({ children }: any) => <span>{children}</span>,
    AvatarFallback: ({ children }: any) => <span>{children}</span>,
    RowFlex: ({ children, ...props }: any) => <div {...props}>{children}</div>,
    Tooltip: ({ children, content }: any) => <span data-tooltip-content={content}>{children}</span>
  }
})

vi.mock('@renderer/utils/model', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getModelLogoRef: () => undefined
}))

vi.mock('../../components/FreeTrialModelTag', () => ({
  FreeTrialModelTag: () => null
}))

vi.mock('../../components/ModelTagsWithLabel', () => ({
  default: () => null
}))

describe('ModelListItem', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockResolvedValue(undefined)
      }
    })
  })

  it('labels unknown and manual prices and exposes automatic freshness without editing', () => {
    const model = {
      id: 'openai::free',
      name: 'Free',
      providerId: 'openai',
      supportsStreaming: true,
      isHidden: false,
      isEnabled: true
    } as const
    const pricing = { input: { perMillionTokens: 0 }, output: { perMillionTokens: 0 } }
    const props = { onEdit: vi.fn(), onDelete: vi.fn() }
    const { rerender } = render(<ModelListItem {...props} model={{ ...model, capabilities: [] }} />)
    const row = screen.getByText('Free').closest('[data-pricing-status]')
    expect(row).toHaveAttribute('data-pricing-status', 'unknown')
    expect(row).toHaveAttribute('data-pricing-fetched-at', '')
    expect(screen.getByText('settings.models.pricing.unknown')).toBeVisible()
    rerender(<ModelListItem {...props} model={{ ...model, capabilities: [], pricing, hasCustomPricing: true }} />)
    expect(row).toHaveAttribute('data-pricing-manual', 'true')
    expect(screen.getByText('settings.models.pricing.manual')).toBeVisible()
    expect(screen.queryByText('settings.models.filter.free')).toBeNull()
    const pricingFetchedAt = '2026-10-16T00:00:00.000Z'
    rerender(<ModelListItem {...props} model={{ ...model, capabilities: [], pricing, pricingFetchedAt }} />)
    expect(row).toHaveAttribute('data-pricing-fetched-at', pricingFetchedAt)
    expect(screen.getByText('settings.models.filter.free')).toBeVisible()
  })

  it('opens the model drawer only from the settings button', async () => {
    const onEdit = vi.fn()
    const onDelete = vi.fn()

    render(
      <ModelListItem
        model={
          {
            id: 'openai::alpha',
            providerId: 'openai',
            name: 'Alpha',
            isEnabled: true,
            capabilities: []
          } as any
        }
        onEdit={onEdit}
        onDelete={onDelete}
      />
    )

    fireEvent.click(screen.getByText('Alpha'))

    expect(onEdit).not.toHaveBeenCalled()
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()

    fireEvent.click(screen.getByLabelText('common.settings'))

    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai::alpha' }))
    expect(onDelete).not.toHaveBeenCalled()
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
  })

  it('deletes the model from the row delete button without opening edit', () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const onEdit = vi.fn()

    render(
      <ModelListItem
        model={
          {
            id: 'openai::alpha',
            providerId: 'openai',
            name: 'Alpha',
            isEnabled: true,
            capabilities: []
          } as any
        }
        onEdit={onEdit}
        onDelete={onDelete}
      />
    )

    fireEvent.click(screen.getByLabelText('settings.models.manage.remove_model'))

    expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai::alpha' }))
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('disables row mutations while model checks are running', () => {
    const onDelete = vi.fn()
    const onEdit = vi.fn()

    render(
      <ModelListItem
        model={
          {
            id: 'openai::alpha',
            providerId: 'openai',
            name: 'Alpha',
            isEnabled: true,
            capabilities: []
          } as any
        }
        disabled
        onEdit={onEdit}
        onDelete={onDelete}
      />
    )

    const settingsButton = screen.getByLabelText('common.settings')
    const deleteButton = screen.getByLabelText('settings.models.manage.remove_model')
    expect(settingsButton).toBeDisabled()
    expect(deleteButton).toBeDisabled()

    fireEvent.click(settingsButton)
    fireEvent.click(deleteButton)
    expect(onEdit).not.toHaveBeenCalled()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('explains why a default model cannot be removed', () => {
    render(
      <ModelListItem
        model={
          {
            id: 'openai::alpha',
            providerId: 'openai',
            name: 'Alpha',
            isEnabled: true,
            capabilities: []
          } as any
        }
        isDefaultModel
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />
    )

    const deleteButton = screen.getByLabelText('settings.models.manage.remove_model')
    expect(deleteButton).toBeDisabled()
    expect(deleteButton.parentElement).toHaveAttribute(
      'data-tooltip-content',
      'settings.models.manage.default_model_cannot_remove'
    )
  })

  it('shows an error toast when deleting a model fails', async () => {
    const onDelete = vi.fn().mockRejectedValue(new Error('delete failed'))

    render(
      <ModelListItem
        model={
          {
            id: 'openai::alpha',
            providerId: 'openai',
            name: 'Alpha',
            isEnabled: true,
            capabilities: []
          } as any
        }
        onEdit={vi.fn()}
        onDelete={onDelete}
      />
    )

    fireEvent.click(screen.getByLabelText('settings.models.manage.remove_model'))

    expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai::alpha' }))
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.models.manage.operation_failed')
    })
  })

  it('shows a localized knowledge base in-use message when deleting a model fails', async () => {
    const error = DataApiErrorFactory.invalidOperation(
      'delete model openai/alpha',
      'model is in use by a knowledge base'
    )
    const onDelete = vi.fn().mockRejectedValue(error)

    render(
      <ModelListItem
        model={
          {
            id: 'openai::alpha',
            providerId: 'openai',
            name: 'Alpha',
            isEnabled: true,
            capabilities: []
          } as any
        }
        onEdit={vi.fn()}
        onDelete={onDelete}
      />
    )

    fireEvent.click(screen.getByLabelText('settings.models.manage.remove_model'))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.models.manage.model_in_use_by_knowledge_base')
    })
  })
})
