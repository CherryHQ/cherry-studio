import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'

import enUs from '@renderer/i18n/locales/en-us.json'
import ptPt from '@renderer/i18n/locales/pt-pt.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'

import { getKnowledgeBaseFailureReason, getKnowledgeItemFailureReason } from '../knowledgeError'

// Identity translator: returns the i18n key itself, so each assertion pins exactly which key the
// mapping selected without coupling to real locale copy.
const t = ((key: string) => key) as Parameters<typeof getKnowledgeBaseFailureReason>[1]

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
    expect(getKnowledgeItemFailureReason({ error: 'document_too_large' }, t)).toBe('knowledge.error.document_too_large')
    expect(getKnowledgeItemFailureReason({ error: 'indexing_timed_out' }, t)).toBe('knowledge.error.indexing_timed_out')
  })

  it('passes a free-form item error message through unchanged', () => {
    expect(getKnowledgeItemFailureReason({ error: 'boom: something broke' }, t)).toBe('boom: something broke')
    const diagnostic =
      'Parser error: No indexable text was extracted. Check the source, OCR, or document processing settings, then reindex.'
    expect(getKnowledgeItemFailureReason({ error: diagnostic }, t)).toBe(diagnostic)
  })

  it('translates stored OCR codes and legacy guidance in the active language without changing other diagnostics', async () => {
    const english =
      'Local OCR model is not downloaded. Open Settings → Local Models → Local OCR to download it, then reindex. System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.'
    const originalEnglish =
      'Local OCR model is not downloaded. Open Settings → Local Models → OCR to download it, then reindex. System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.'
    const chinese =
      '尚未下载本地 OCR 模型。请前往「设置 → 本地模型 → 本地 OCR 模型」下载，完成后重新索引。本地文档解析使用 PaddleOCR 模型，不受系统 OCR 语言设置的影响。'
    const originalGreek =
      'Δεν έχει γίνει λήψη του τοπικού μοντέλου OCR. Μεταβείτε στις Ρυθμίσεις → Τοπικά Μοντέλα → Τοπικό OCR για να το κατεβάσετε και έπειτα επιλέξτε «Επανεισαγωγή ευρετηρίου». Οι ρυθμίσεις γλώσσας του OCR του συστήματος δεν επηρεάζουν την τοπική ανάλυση εγγράφων, η οποία χρησιμοποιεί το μοντέλο PaddleOCR.'
    const originalPortuguese =
      'O modelo de OCR local ainda não foi transferido. Transfira-o em Configurações → Modelos Locais → OCR Local e, em seguida, selecione «Reindexar». As definições de idioma do OCR do sistema não afetam a análise local de documentos, que utiliza o modelo PaddleOCR.'
    const portuguese =
      'O modelo de OCR local ainda não foi descarregado. Em Configurações → Modelos Locais → OCR Local, clique em «Descarregar» e, em seguida, selecione «Reindexar». As definições de idioma do OCR do sistema não afetam a análise local de documentos, que utiliza o modelo PaddleOCR.'
    const reindexPrefixes = [
      'Po resetování se nepodařilo naplánovat nové indexování: ',
      'Die erneute Indexierung konnte nach dem Zurücksetzen nicht eingeplant werden: ',
      'Δεν ήταν δυνατός ο προγραμματισμός της εκ νέου ευρετηρίασης μετά την επαναφορά: ',
      'Failed to schedule reindex after reset: ',
      'No se pudo programar la reindexación tras el restablecimiento: ',
      'Impossible de planifier la réindexation après la réinitialisation\u00A0: ',
      'Impossibile pianificare la reindicizzazione dopo il ripristino: ',
      'リセット後に再インデックス作成をスケジュールできませんでした：',
      '초기화 후 재색인 일정을 예약하지 못했습니다: ',
      'Nie udało się zaplanować ponownego indeksowania po zresetowaniu: ',
      'Não foi possível agendar a reindexação após a reposição: ',
      'Nu s-a putut programa reindexarea după resetare: ',
      'Не удалось запланировать повторную индексацию после сброса: ',
      'ไม่สามารถกำหนดเวลาสร้างดัชนีใหม่หลังจากรีเซ็ตได้: ',
      'Sıfırlamadan sonra yeniden dizine ekleme planlanamadı: ',
      'Không thể lên lịch lập chỉ mục lại sau khi đặt lại: ',
      '重置后调度重新索引失败：',
      '重設後無法排程重新索引：'
    ]
    const i18n = createInstance()
    await i18n.init({
      lng: 'en-US',
      fallbackLng: false,
      keySeparator: false,
      resources: { 'en-US': { translation: enUs }, 'zh-CN': { translation: zhCn }, 'pt-PT': { translation: ptPt } }
    })

    for (const [locale, expected] of [
      ['zh-CN', chinese],
      ['en-US', english],
      ['pt-PT', portuguese]
    ]) {
      const translate = i18n.getFixedT(locale)
      for (const error of [
        originalEnglish,
        english,
        chinese,
        `Failed to schedule reindex after reset: ${originalEnglish}`,
        originalGreek,
        `Failed to schedule reindex after reset: ${originalGreek}`,
        ...reindexPrefixes.map((prefix) => prefix + originalPortuguese),
        `Não foi possível agendar a reindexação após a reposição: ${portuguese}`,
        originalPortuguese,
        portuguese,
        'local_ocr_model_not_downloaded',
        `Failed to schedule reindex after reset: ${english}`,
        `Failed to schedule knowledge child item job: ${english}`,
        `Failed to schedule knowledge child item job: ${chinese}`,
        `Failed to schedule knowledge item job: ${english}`,
        `File processing task fp-task-1 failed: ${english}`
      ]) {
        expect.soft(getKnowledgeItemFailureReason({ error }, translate), `${locale}: ${error}`).toBe(expected)
      }
      for (const error of [
        `Parser error: ${english}`,
        'enqueue failed',
        'Não foi possível agendar a reindexação após a reposição: unknown',
        '重置后调度重新索引失败：unknown',
        'Failed to schedule reindex after reset: unknown',
        'Failed to schedule knowledge child item job: unknown',
        'File processing task fp-task-1 failed: unknown'
      ]) {
        expect(getKnowledgeItemFailureReason({ error }, translate)).toBe(error)
      }
    }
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

  it('localizes indexing_timed_out and document_too_large in en-US and zh-CN', async () => {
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

    for (const [locale, timedOut, tooLarge] of [
      ['en-US', enUs['knowledge.error.indexing_timed_out'], enUs['knowledge.error.document_too_large']],
      ['zh-CN', zhCn['knowledge.error.indexing_timed_out'], zhCn['knowledge.error.document_too_large']]
    ]) {
      const translate = i18n.getFixedT(locale)
      expect(getKnowledgeItemFailureReason({ error: 'indexing_timed_out' }, translate)).toBe(timedOut)
      expect(getKnowledgeItemFailureReason({ error: 'document_too_large' }, translate)).toBe(tooLarge)
    }
  })
})
