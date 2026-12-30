import { MockMainPreferenceServiceExport, MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

import { taskHooksFor } from '../taskHooks'

describe('OCR task removal', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('clears every default processor that depends on the removed OCR model', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.file_processing.default_image_to_text': 'local-paddleocr',
      'feature.file_processing.default_document_to_markdown': 'local-document'
    })

    await taskHooksFor('ocr', 'pp-ocrv6-medium').afterRemove?.()

    expect(MockMainPreferenceServiceExport.preferenceService.setMultiple).toHaveBeenCalledWith({
      'feature.file_processing.default_image_to_text': null,
      'feature.file_processing.default_document_to_markdown': null
    })
    expect(MockMainPreferenceServiceExport.preferenceService.set).not.toHaveBeenCalled()
    expect(
      MockMainPreferenceServiceUtils.getPreferenceValue('feature.file_processing.default_image_to_text')
    ).toBeNull()
    expect(
      MockMainPreferenceServiceUtils.getPreferenceValue('feature.file_processing.default_document_to_markdown')
    ).toBeNull()
  })
})

describe('Redaction task removal', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('disables layers.localModel when the local redaction bundle is removed', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      layers: { ...DEFAULT_REDACTION_SETTINGS.layers, localModel: true }
    })

    await taskHooksFor('redaction', 'astrlink-guard-int8').afterRemove?.()

    const updated = MockMainPreferenceServiceUtils.getPreferenceValue('feature.redaction.settings')
    expect(updated?.layers.localModel).toBe(false)
    expect(updated?.enabled).toBe(true)
  })
})
