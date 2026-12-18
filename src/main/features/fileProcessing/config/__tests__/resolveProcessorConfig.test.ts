import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LocalOcrModelNotDownloadedError } from '../../errors'

const { isSupportedSystemMock, isLocalModelReadyMock } = vi.hoisted(() => ({
  isSupportedSystemMock: vi.fn(() => true),
  isLocalModelReadyMock: vi.fn(() => true)
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'LocalModelService') return { isDefaultModelReady: isLocalModelReadyMock }
    return originalGet(name)
  })
  return result
})

vi.mock('../../processors/registry', () => ({
  processorRegistry: {
    tesseract: { isSupported: () => true },
    system: { isSupported: isSupportedSystemMock },
    paddleocr: { isSupported: () => true },
    'local-paddleocr': { isSupported: () => true },
    'local-document': { isSupported: () => true },
    ovocr: { isSupported: () => true },
    mineru: { isSupported: () => true },
    doc2x: { isSupported: () => true },
    mistral: { isSupported: () => true },
    'open-mineru': { isSupported: () => true }
  }
}))

const { resolveDefaultImageToTextProcessorMock } = vi.hoisted(() => ({
  resolveDefaultImageToTextProcessorMock: vi.fn(() => 'tesseract' as const)
}))

vi.mock('../defaultImageToTextProcessor', () => ({
  resolveDefaultImageToTextProcessor: resolveDefaultImageToTextProcessorMock
}))

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'

import { getFileProcessorConfigById, resolveProcessorConfigByFeature } from '../resolveProcessorConfig'

describe('resolveProcessorConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    isSupportedSystemMock.mockReturnValue(true)
    isLocalModelReadyMock.mockReturnValue(true)
    resolveDefaultImageToTextProcessorMock.mockReturnValue('tesseract')
  })

  it('getFileProcessorConfigById merges preference override into preset config', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.overrides', {
      'open-mineru': {
        apiKeys: ['secret-key'],
        capabilities: {
          document_to_markdown: {
            apiHost: 'http://127.0.0.1:9000'
          }
        },
        options: {
          langs: ['eng']
        }
      }
    })

    expect(getFileProcessorConfigById('open-mineru')).toMatchObject({
      id: 'open-mineru',
      type: 'api',
      capabilities: [
        {
          feature: 'document_to_markdown',
          inputs: ['document'],
          output: 'markdown',
          apiHost: 'http://127.0.0.1:9000'
        }
      ],
      apiKeys: ['secret-key'],
      options: {
        langs: ['eng']
      }
    })
  })

  it('merges Doc2X export options into the main-process capability config', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.overrides', {
      doc2x: {
        capabilities: {
          document_to_markdown: {
            modelId: 'v3-2026',
            formulaLevel: 2,
            mergeCrossPageForms: true
          }
        }
      }
    })

    expect(getFileProcessorConfigById('doc2x').capabilities[0]).toEqual(
      expect.objectContaining({
        modelId: 'v3-2026',
        formulaLevel: 2,
        mergeCrossPageForms: true
      })
    )
  })

  it('getFileProcessorConfigById throws notFound for an unknown processor id', () => {
    expect(() => getFileProcessorConfigById('missing' as never)).toThrowError('File processor not found: missing')
  })

  it('uses the explicit processor when one is provided', () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.file_processing.default_document_to_markdown': 'open-mineru',
      'feature.file_processing.overrides': {
        paddleocr: {
          capabilities: {
            document_to_markdown: {
              modelId: 'paddle-custom'
            }
          }
        }
      }
    })

    const config = resolveProcessorConfigByFeature('document_to_markdown', 'paddleocr')

    expect(config.id).toBe('paddleocr')
    expect(config.capabilities.find((capability) => capability.feature === 'document_to_markdown')).toEqual(
      expect.objectContaining({
        feature: 'document_to_markdown',
        modelId: 'paddle-custom'
      })
    )
  })

  it('throws when the explicit processor does not support the requested feature', () => {
    expect(() => resolveProcessorConfigByFeature('document_to_markdown', 'tesseract')).toThrowError(
      'File processor tesseract does not support document_to_markdown'
    )
  })

  it('uses the feature default processor when processorId is omitted', () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.file_processing.default_image_to_text': 'mistral',
      'feature.file_processing.overrides': {
        mistral: {
          apiKeys: ['mistral-key']
        }
      }
    })

    expect(resolveProcessorConfigByFeature('image_to_text')).toEqual(
      expect.objectContaining({
        id: 'mistral',
        apiKeys: ['mistral-key']
      })
    )
  })

  it('fails fast when no default processor is configured and the feature has no fallback', () => {
    expect(() => resolveProcessorConfigByFeature('document_to_markdown')).toThrowError(
      'Default file processor for document_to_markdown is not configured'
    )
  })

  it('falls back to the platform default for image_to_text when the pref is unset', () => {
    resolveDefaultImageToTextProcessorMock.mockReturnValue('tesseract')

    expect(resolveProcessorConfigByFeature('image_to_text')).toEqual(expect.objectContaining({ id: 'tesseract' }))
  })

  it('uses mistral when it is the default markdown processor', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.default_document_to_markdown', 'mistral')

    expect(resolveProcessorConfigByFeature('document_to_markdown')).toEqual(
      expect.objectContaining({
        id: 'mistral'
      })
    )
  })

  it('throws when the configured default processor does not support the requested feature', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.default_image_to_text', 'open-mineru')

    expect(() => resolveProcessorConfigByFeature('image_to_text')).toThrowError(
      'File processor open-mineru does not support image_to_text'
    )
  })

  it('throws when the configured default processor is not available on this platform', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.default_image_to_text', 'system')
    isSupportedSystemMock.mockReturnValue(false)

    expect(() => resolveProcessorConfigByFeature('image_to_text')).toThrowError(
      'File processor system is not available on this platform'
    )
  })

  // A missing model is fixable in one click; a missing platform API never is.
  // The two must not share a message — the platform wording sent users hunting
  // for an OS problem when all they had to do was download the model.
  it('reports missing local document OCR guidance in the current app language', () => {
    isLocalModelReadyMock.mockReturnValue(false)

    const resolve = () => resolveProcessorConfigByFeature('document_to_markdown', 'local-document')
    expect(resolve).toThrow(LocalOcrModelNotDownloadedError)
    expect(resolve).toThrow(expect.objectContaining({ code: 'local_ocr_model_not_downloaded' }))

    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
    expect(resolve).toThrowError(
      expect.objectContaining({
        message:
          '尚未下载本地 OCR 模型。请前往「设置 → 本地模型 → 本地 OCR 模型」下载，完成后重新索引。本地文档解析使用 PaddleOCR 模型，不受系统 OCR 语言设置的影响。'
      })
    )

    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    expect(resolve).toThrowError(
      expect.objectContaining({
        message:
          'Local OCR model is not downloaded. Open Settings → Local Models → Local OCR to download it, then reindex. ' +
          'System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.'
      })
    )

    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'pt-PT')
    expect(resolve).toThrowError(
      expect.objectContaining({
        message:
          'O modelo de OCR local ainda não foi descarregado. Em Configurações → Modelos Locais → OCR Local, ' +
          'clique em «Descarregar» e, em seguida, selecione «Reindexar». ' +
          'As definições de idioma do OCR do sistema não afetam a análise local de documentos, que utiliza o modelo PaddleOCR.'
      })
    )
    expect(isLocalModelReadyMock).toHaveBeenCalledWith('ocr')
  })

  it('keeps the generic missing model message for local-paddleocr', () => {
    isLocalModelReadyMock.mockReturnValue(false)

    expect(() => resolveProcessorConfigByFeature('image_to_text', 'local-paddleocr')).toThrowError(
      new Error('File processor local-paddleocr needs the local ocr model to be downloaded first')
    )
    expect(isLocalModelReadyMock).toHaveBeenCalledWith('ocr')
  })

  it('accepts a local model processor once its model is ready', () => {
    expect(resolveProcessorConfigByFeature('document_to_markdown', 'local-document')).toEqual(
      expect.objectContaining({ id: 'local-document' })
    )
  })

  it('does not probe a local model for processors that need none', () => {
    isLocalModelReadyMock.mockReturnValue(false)

    expect(resolveProcessorConfigByFeature('document_to_markdown', 'paddleocr')).toEqual(
      expect.objectContaining({ id: 'paddleocr' })
    )
    expect(isLocalModelReadyMock).not.toHaveBeenCalled()
  })
})

it('merges MinerU options including explicit false values', () => {
  const options = {
    isOcr: true,
    language: 'en',
    enableFormula: false,
    enableTable: false,
    keepExtractedImages: false,
    pageRanges: '2',
    extraFormats: ['html' as const]
  }
  MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.overrides', {
    mineru: { capabilities: { document_to_markdown: options } }
  })
  expect(getFileProcessorConfigById('mineru').capabilities[0]).toMatchObject(options)
})
