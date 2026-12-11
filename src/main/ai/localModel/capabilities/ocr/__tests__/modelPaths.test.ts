import path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { localModelStorageService } from '../../../installation/LocalModelStorageService'
import { resolveOcrModelPaths, resolveSelectedOcrModelId } from '../modelPaths'

const standard = 'pp-ocrv6-medium'
const cyrillic = 'pp-ocrv6-medium-cyrillic'

beforeEach(() => MockMainPreferenceServiceUtils.resetMocks())
afterEach(() => vi.restoreAllMocks())

describe('local OCR model selection', () => {
  it('uses the standard bundle by default and when persisted data contains an unknown ID', () => {
    expect(resolveSelectedOcrModelId()).toBe(standard)

    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.local_model.ocr.model_id': 'unknown-bundle'
    })
    expect(resolveSelectedOcrModelId()).toBe(standard)
  })

  it('honors a persisted Cyrillic selection', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.local_model.ocr.model_id', cyrillic)

    expect(resolveSelectedOcrModelId()).toBe(cyrillic)
  })

  it('uses separate install directories and applies padding only to the Cyrillic bundle', () => {
    vi.spyOn(localModelStorageService, 'resolveInstalledDir').mockImplementation((bundle) =>
      path.resolve(bundle.installDirKey)
    )
    vi.spyOn(localModelStorageService, 'isArtifactReady').mockReturnValue(true)

    const standardPaths = resolveOcrModelPaths(standard)
    const cyrillicPaths = resolveOcrModelPaths(cyrillic)

    for (const key of ['detection', 'recognition', 'charactersDictionary'] as const) {
      expect(path.dirname(standardPaths[key])).toBe(path.resolve('feature.ocr.paddleocr'))
      expect(path.dirname(cyrillicPaths[key])).toBe(path.resolve('feature.ocr.paddleocr_cyrillic'))
    }
    expect(standardPaths.recognitionWidthPadding).toBeUndefined()
    expect(cyrillicPaths.recognitionWidthPadding).toEqual({ minWidth: 640, widthScale: 1.5 })
  })
})
