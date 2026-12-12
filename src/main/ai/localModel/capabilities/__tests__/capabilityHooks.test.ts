import { MockMainPreferenceServiceExport, MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it } from 'vitest'

import { capabilityHooksFor } from '../capabilityHooks'

describe('OCR capability removal', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('clears every default processor that depends on the removed OCR model', async () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.file_processing.default_image_to_text': 'local-paddleocr',
      'feature.file_processing.default_document_to_markdown': 'local-document'
    })

    await capabilityHooksFor('ocr', 'pp-ocrv6-medium').afterRemove?.()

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

  it('preserves both processor defaults when removing an unselected bundle', async () => {
    const imageKey = 'feature.file_processing.default_image_to_text'
    const documentKey = 'feature.file_processing.default_document_to_markdown'
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      [imageKey]: 'local-paddleocr',
      [documentKey]: 'local-document',
      'feature.local_model.ocr.model_id': 'pp-ocrv6-medium-cyrillic'
    })

    await capabilityHooksFor('ocr', 'pp-ocrv6-medium').afterRemove?.()

    expect(MockMainPreferenceServiceUtils.getPreferenceValue(imageKey)).toBe('local-paddleocr')
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(documentKey)).toBe('local-document')
  })

  it('preserves the model preference and an unrelated processor when removing the selected bundle', async () => {
    const imageKey = 'feature.file_processing.default_image_to_text'
    const documentKey = 'feature.file_processing.default_document_to_markdown'
    const modelKey = 'feature.local_model.ocr.model_id'
    const selected = 'pp-ocrv6-medium-cyrillic'
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      [imageKey]: 'system',
      [documentKey]: 'local-document',
      [modelKey]: selected
    })

    await capabilityHooksFor('ocr', selected).afterRemove?.()

    expect(MockMainPreferenceServiceUtils.getPreferenceValue(imageKey)).toBe('system')
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(documentKey)).toBeNull()
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(modelKey)).toBe(selected)
  })
})
