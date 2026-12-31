import { MockApplicationUtils } from '@test-mocks/main/application'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileProcessingService } from '../FileProcessingService'

const applyFileProcessorOptionEdit = vi.fn()

describe('FileProcessingService.editProcessorOption', () => {
  let service: FileProcessingService

  beforeAll(() => {
    service = new FileProcessingService()
  })

  beforeEach(() => {
    applyFileProcessorOptionEdit.mockReset()
    MockApplicationUtils.setService('PreferenceService', { applyFileProcessorOptionEdit } as never)
  })

  it('clears a MiniCPM field set back to its preset value so the preset inherits again', async () => {
    await service.editProcessorOption({
      processorId: 'minicpm',
      edit: { type: 'capability', feature: 'image_to_text', field: 'apiHost', value: 'http://127.0.0.1:8000/v1' }
    })

    expect(applyFileProcessorOptionEdit).toHaveBeenCalledWith('minicpm', {
      type: 'clearCapabilityField',
      feature: 'image_to_text',
      field: 'apiHost'
    })
  })

  it('stores a MiniCPM value that differs from the preset', async () => {
    const edit = {
      type: 'capability' as const,
      feature: 'image_to_text' as const,
      field: 'apiHost' as const,
      value: 'http://localhost:11434/v1'
    }

    await service.editProcessorOption({ processorId: 'minicpm', edit })

    expect(applyFileProcessorOptionEdit).toHaveBeenCalledWith('minicpm', edit)
  })

  it('leaves other processors and non-preset fields untouched', async () => {
    const other = {
      type: 'capability' as const,
      feature: 'image_to_text' as const,
      field: 'modelId' as const,
      value: 'minicpm-ocr'
    }
    await service.editProcessorOption({ processorId: 'mistral', edit: other })
    expect(applyFileProcessorOptionEdit).toHaveBeenLastCalledWith('mistral', other)

    const keys = { type: 'apiKeys' as const, apiKeys: ['key'] }
    await service.editProcessorOption({ processorId: 'minicpm', edit: keys })
    expect(applyFileProcessorOptionEdit).toHaveBeenLastCalledWith('minicpm', keys)
  })
})
