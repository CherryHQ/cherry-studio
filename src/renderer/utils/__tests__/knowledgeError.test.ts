import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'

import enUs from '@renderer/i18n/locales/en-us.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'

import { getKnowledgeBaseFailureReason, getKnowledgeItemFailureReason } from '../knowledgeError'

// Identity translator: returns the i18n key itself, so each assertion pins exactly which key the
// mapping selected without coupling to real locale copy.
const t = ((key: string) => key) as Parameters<typeof getKnowledgeBaseFailureReason>[1]
const FILE_PROCESSING_TASK_ID = '0195d62c-a3c0-7a14-90d8-4e6d38ca0a72'
const FILE_PROCESSING_TASK = `File processing task ${FILE_PROCESSING_TASK_ID}`

describe('getKnowledgeBaseFailureReason', () => {
  it('maps each known base error code to its localized key (exhaustive over the enum)', () => {
    expect(getKnowledgeBaseFailureReason({ error: 'missing_embedding_model' }, t)).toBe(
      'knowledge.error.missing_embedding_model'
    )
    expect(getKnowledgeBaseFailureReason({ error: 'missing_vector_store' }, t)).toBe(
      'knowledge.error.missing_vector_store'
    )
  })

  it('falls back to the generic reason when the error is null', () => {
    expect(getKnowledgeBaseFailureReason({ error: null }, t)).toBe('knowledge.error.failed_base_unknown')
  })
})

describe('getKnowledgeItemFailureReason', () => {
  it('maps a known item error code to its localized key', () => {
    expect(getKnowledgeItemFailureReason({ error: 'directory_not_migrated' }, t)).toBe(
      'knowledge.error.directory_not_migrated'
    )
  })

  it('passes a free-form item error message through unchanged', () => {
    expect(getKnowledgeItemFailureReason({ error: 'boom: something broke' }, t)).toBe('boom: something broke')
    const diagnostic =
      'Parser error: No indexable text was extracted. Check the source, OCR, or document processing settings, then reindex.'
    expect(getKnowledgeItemFailureReason({ error: diagnostic }, t)).toBe(diagnostic)
  })

  it('localizes new and persisted legacy empty-text failures', async () => {
    const i18n = createInstance()
    await i18n.init({
      lng: 'en-US',
      fallbackLng: false,
      keySeparator: false,
      resources: {
        'en-US': { translation: enUs },
        'zh-CN': { translation: zhCn }
      }
    })
    const legacyError =
      'No indexable text was extracted. Check the source, OCR, or document processing settings, then reindex.'

    for (const [locale, expected] of [
      ['en-US', legacyError],
      ['zh-CN', '未提取到可索引的文本。请检查源内容、OCR 或文档处理设置，然后重新索引。']
    ]) {
      const translate = i18n.getFixedT(locale)
      expect(getKnowledgeItemFailureReason({ error: 'empty_indexable_text' }, translate)).toBe(expected)
      expect(getKnowledgeItemFailureReason({ error: legacyError }, translate)).toBe(expected)
    }
  })

  it('shows the full OCR diagnostic and reindex guidance for a blank scan', () => {
    const reason =
      'Local OCR produced no readable text for 1 pages (rendered 1/1, recognized 0/1). ' +
      'The scan may be blank, too low-contrast, handwritten, or in an unsupported language. ' +
      'If the pages contain readable text, re-download the local OCR model (Settings → Local Models → OCR) and reindex. ' +
      'Note: System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.'
    const error = `${FILE_PROCESSING_TASK} failed: ${reason}`

    expect(getKnowledgeItemFailureReason({ error }, t)).toBe(reason)
  })

  it.each([
    'Parsing stopped on page 2.\nTry splitting the PDF.',
    '该 PDF 超过当前文档解析服务的 1000 页上限，请手动拆分 PDF 后重新添加。'
  ])('preserves the failure detail %j', (detail) => {
    const error = `${FILE_PROCESSING_TASK} failed:  ${detail}\n  `

    expect(getKnowledgeItemFailureReason({ error }, t)).toBe(detail)
  })

  it.each([
    'empty_indexable_text',
    'No indexable text was extracted. Check the source, OCR, or document processing settings, then reindex.'
  ])('localizes the wrapped failure detail %j', (detail) => {
    const error = `${FILE_PROCESSING_TASK} failed: ${detail}`

    expect(getKnowledgeItemFailureReason({ error }, t)).toBe('knowledge.error.empty_indexable_text')
  })

  it.each([
    `${FILE_PROCESSING_TASK} failed:`,
    `${FILE_PROCESSING_TASK} failed:   \n  `,
    `${FILE_PROCESSING_TASK} failed: no error details`,
    `File processing task not found: ${FILE_PROCESSING_TASK_ID}`,
    `Invalid file processing result for task ${FILE_PROCESSING_TASK_ID}`
  ])('uses the localized unknown error for %j', async (error) => {
    const i18n = createInstance()
    await i18n.init({
      lng: 'en-US',
      fallbackLng: false,
      keySeparator: false,
      resources: {
        'en-US': { translation: enUs },
        'zh-CN': { translation: zhCn }
      }
    })

    expect(getKnowledgeItemFailureReason({ error }, t)).toBe('error.unknown')
    expect(getKnowledgeItemFailureReason({ error }, i18n.getFixedT('en-US'))).toBe(enUs['error.unknown'])
    expect(getKnowledgeItemFailureReason({ error }, i18n.getFixedT('zh-CN'))).toBe(zhCn['error.unknown'])
  })

  it.each(['JobManager shutdown', '  JobManager shutdown \n'])('localizes shutdown cancellation %j', (detail) => {
    const error = `${FILE_PROCESSING_TASK} cancelled: ${detail}`

    expect(getKnowledgeItemFailureReason({ error }, t)).toBe('knowledge.error.indexing_interrupted')
  })

  it.each([
    `${FILE_PROCESSING_TASK} cancelled: Job cancelled`,
    `${FILE_PROCESSING_TASK} cancelled: Job cancelled: knowledge-add-replace`,
    `${FILE_PROCESSING_TASK} cancelled:`,
    `${FILE_PROCESSING_TASK} cancelled: no error details`
  ])('uses the unknown error for other cancellations (%j)', (error) => {
    expect(getKnowledgeItemFailureReason({ error }, t)).toBe('error.unknown')
  })

  it('preserves a null error', () => {
    expect(getKnowledgeItemFailureReason({ error: null }, t)).toBeNull()
  })

  it.each([
    'Embedding request failed: Request ID 273b923e-0bbc-4b84-a97b-f89a8306717e',
    `Upstream: ${FILE_PROCESSING_TASK} failed: timeout`,
    `File processing task not found: ${FILE_PROCESSING_TASK_ID} extra`,
    `${FILE_PROCESSING_TASK} failed:no-space`,
    'no error details'
  ])('passes through unrelated diagnostics (%j)', (error) => {
    expect(getKnowledgeItemFailureReason({ error }, t)).toBe(error)
  })
})
