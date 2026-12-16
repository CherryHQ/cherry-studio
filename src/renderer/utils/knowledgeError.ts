import {
  KNOWLEDGE_ITEM_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED,
  type KnowledgeBase,
  type KnowledgeBaseErrorCode,
  KnowledgeBaseErrorCodeSchema,
  type KnowledgeItem,
  type KnowledgeItemErrorCode,
  KnowledgeItemErrorCodeSchema,
  parseKnowledgeItemReindexScheduleFailedError
} from '@shared/data/types/knowledge'

type KnowledgeErrorTranslator = (
  key:
    | 'knowledge.error.failed_base_unknown'
    | 'knowledge.error.missing_embedding_model'
    | 'knowledge.error.missing_vector_store'
    | 'knowledge.error.directory_not_migrated'
    | 'knowledge.error.empty_indexable_text'
    | 'knowledge.error.indexing_interrupted'
    | 'knowledge.error.local_ocr_model_not_downloaded'
    | 'knowledge.reindex.schedule_failed',
  options?: { message: string }
) => string

// Historical production value persisted before empty-text failures used an item error code.
const LEGACY_EMPTY_INDEXABLE_TEXT_ERROR =
  'No indexable text was extracted. Check the source, OCR, or document processing settings, then reindex.'

// Preserve the exact prefixes persisted by #28027 independently of future translation edits.
const LEGACY_REINDEX_SCHEDULE_FAILED_PREFIXES: readonly string[] = [
  'Po resetování se nepodařilo naplánovat nové indexování: ',
  'Die erneute Indexierung konnte nach dem Zurücksetzen nicht eingeplant werden: ',
  'Δεν ήταν δυνατός ο προγραμματισμός της εκ νέου ευρετηρίασης μετά την επαναφορά: ',
  'Failed to schedule reindex after reset: ',
  'No se pudo programar la reindexación tras el restablecimiento: ',
  'Impossible de planifier la réindexation après la réinitialisation\xa0: ',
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

function extractReindexScheduleFailedDetail(error: string): string | null {
  const detail = parseKnowledgeItemReindexScheduleFailedError(error)
  if (detail !== null) return detail

  for (const prefix of LEGACY_REINDEX_SCHEDULE_FAILED_PREFIXES) {
    if (error.startsWith(prefix)) return error.slice(prefix.length)
    if (error === prefix.trim()) return ''
  }
  return null
}

const LEGACY_LOCAL_OCR_ERROR_PREFIX =
  /^(?:Failed to schedule knowledge (?:child )?item job|File processing task [^\s:]+ failed): /

// Keep the exact messages persisted by #27788, #27891 and #28004 even when the live translations change.
const LEGACY_LOCAL_OCR_MODEL_NOT_DOWNLOADED_ERRORS: ReadonlySet<string> = new Set([
  'Lokální model OCR ještě není stažený. Stáhněte ho v části Nastavení → Lokální modely → Lokální model OCR a poté spusťte indexování znovu. Nastavení jazyka systémového OCR nemá vliv na lokální analýzu dokumentů, která používá model PaddleOCR.',
  'Das lokale OCR-Modell wurde noch nicht heruntergeladen. Laden Sie es unter Einstellungen → Lokale Modelle → Lokale OCR herunter und starten Sie anschließend die Neuindizierung. Die Spracheinstellungen der systemeigenen OCR haben keinen Einfluss auf die lokale Dokumentenanalyse mit dem PaddleOCR-Modell.',
  'Δεν έχει γίνει λήψη του τοπικού μοντέλου OCR. Μεταβείτε στις Ρυθμίσεις → Τοπικά Μοντέλα → Τοπικό OCR για να το κατεβάσετε και έπειτα επιλέξτε «Επανεισαγωγή ευρετηρίου». Οι ρυθμίσεις γλώσσας του OCR του συστήματος δεν επηρεάζουν την τοπική ανάλυση εγγράφων, η οποία χρησιμοποιεί το μοντέλο PaddleOCR.',
  'Δεν έχει γίνει λήψη του τοπικού μοντέλου OCR. Μεταβείτε στις Ρυθμίσεις → Τοπικά Μοντέλα → Τοπικό OCR για να το κατεβάσετε και έπειτα επιλέξτε «Επανευρετηρίαση». Οι ρυθμίσεις γλώσσας του OCR του συστήματος δεν επηρεάζουν την τοπική ανάλυση εγγράφων, η οποία χρησιμοποιεί το μοντέλο PaddleOCR.',
  'Local OCR model is not downloaded. Open Settings → Local Models → OCR to download it, then reindex. System OCR language settings do not affect local document parsing, which uses the PaddleOCR model.',
  'Aún no se ha descargado el modelo de OCR local. Descárgalo en Configuración → Modelos Locales → OCR local y, a continuación, selecciona «Reindexar». La configuración de idioma del OCR del sistema no afecta al análisis local de documentos, que utiliza el modelo PaddleOCR.',
  'Le modèle OCR local n’a pas encore été téléchargé. Téléchargez-le dans Paramètres → Modèles locaux → OCR local, puis sélectionnez « Réindexer ». Les paramètres de langue de l’OCR du système n’ont aucun effet sur l’analyse locale des documents, qui utilise le modèle PaddleOCR.',
  'Il modello OCR locale non è ancora stato scaricato. Scaricalo da Impostazioni → Modelli locali → OCR locale, quindi seleziona «Reindicizza». Le impostazioni della lingua dell’OCR di sistema non influiscono sull’analisi locale dei documenti, che utilizza il modello PaddleOCR.',
  'ローカルOCRモデルがまだダウンロードされていません。「設定 → ローカルモデル → ローカルOCR」からダウンロードし、「再インデックス」を選択してください。ローカルでのドキュメント解析にはPaddleOCRモデルを使用するため、システムのOCR言語設定は影響しません。',
  '로컬 OCR 모델을 아직 다운로드하지 않았습니다. 설정 → 로컬 모델 → 로컬 OCR에서 모델을 다운로드한 후 ‘다시 색인’을 선택하세요. 로컬 문서 분석에는 PaddleOCR 모델을 사용하므로 시스템 OCR 언어 설정의 영향을 받지 않습니다.',
  'Lokalny model OCR nie został jeszcze pobrany. Pobierz go w sekcji Ustawienia → Modele lokalne → Lokalny OCR, a następnie wybierz „Zindeksuj ponownie”. Ustawienia języka systemowego OCR nie wpływają na lokalną analizę dokumentów, która korzysta z modelu PaddleOCR.',
  'O modelo de OCR local ainda não foi transferido. Transfira-o em Configurações → Modelos Locais → OCR Local e, em seguida, selecione «Reindexar». As definições de idioma do OCR do sistema não afetam a análise local de documentos, que utiliza o modelo PaddleOCR.',
  'O modelo de OCR local ainda não foi descarregado. Em Configurações → Modelos Locais → OCR Local, clique em «Descarregar» e, em seguida, selecione «Reindexar». As definições de idioma do OCR do sistema não afetam a análise local de documentos, que utiliza o modelo PaddleOCR.',
  'Modelul OCR local nu a fost încă descărcat. Descarcă-l din Setări → Modele Locale → OCR local, apoi selectează „Reindexare”. Setările de limbă pentru OCR din sistem nu afectează analiza locală a documentelor, care folosește modelul PaddleOCR.',
  'Локальная модель OCR ещё не загружена. Загрузите её в разделе «Настройки → Локальные модели → Локальное распознавание текста», затем выберите «Переиндексация». Языковые настройки системного распознавания текста не влияют на локальный анализ документов, для которого используется модель PaddleOCR.',
  'ยังไม่ได้ดาวน์โหลดโมเดล OCR ในเครื่อง ไปที่ การตั้งค่า → โมเดลในเครื่อง → OCR ในเครื่อง เพื่อดาวน์โหลดโมเดล แล้วเลือก “ทำดัชนีใหม่” การตั้งค่าภาษา OCR ของระบบไม่มีผลต่อการวิเคราะห์เอกสารในเครื่องซึ่งใช้โมเดล PaddleOCR',
  'Yerel OCR modeli henüz indirilmedi. Modeli Ayarlar → Yerel Modeller → Yerel OCR bölümünden indirin, ardından “Yeniden Dizine Ekle” seçeneğini seçin. Sistemin OCR dil ayarları, PaddleOCR modelini kullanan yerel belge çözümlemesini etkilemez.',
  'Mô hình OCR cục bộ chưa được tải xuống. Vào Cài đặt → Mô hình cục bộ → OCR cục bộ để tải mô hình xuống, sau đó chọn “Lập chỉ mục lại”. Cài đặt ngôn ngữ OCR của hệ thống không ảnh hưởng đến quá trình phân tích tài liệu cục bộ vì quá trình này sử dụng mô hình PaddleOCR.',
  '尚未下载本地 OCR 模型。请前往「设置 → 本地模型 → 本地 OCR 模型」下载，完成后重新索引。本地文档解析使用 PaddleOCR 模型，不受系统 OCR 语言设置的影响。',
  '尚未下載本機 OCR 模型。請前往「設定 → 本機模型 → 本機 OCR 模型」下載，完成後重新索引。本機文件解析使用 PaddleOCR 模型，不受系統 OCR 語言設定的影響。'
])

/** Localized copy for a known base error code. Exhaustive over `KnowledgeBaseErrorCode`. */
const translateKnowledgeBaseErrorCode = (code: KnowledgeBaseErrorCode, t: KnowledgeErrorTranslator): string => {
  switch (code) {
    case 'missing_embedding_model':
      return t('knowledge.error.missing_embedding_model')
    case 'missing_vector_store':
      return t('knowledge.error.missing_vector_store')
    default:
      return code satisfies never
  }
}

/**
 * Failed-base tooltip text. `KnowledgeBase.error` is a nullable error-code enum
 * (`KnowledgeBaseErrorCodeSchema.nullable()`), so a recognized code maps to localized copy and the
 * only other reachable value — `null` — falls back to the generic reason. (Unlike the item helper
 * below, a base never carries a free-form message to pass through.)
 */
export const getKnowledgeBaseFailureReason = (base: Pick<KnowledgeBase, 'error'>, t: KnowledgeErrorTranslator) => {
  const parsedCode = KnowledgeBaseErrorCodeSchema.safeParse(base.error)
  if (parsedCode.success) {
    return translateKnowledgeBaseErrorCode(parsedCode.data, t)
  }

  return t('knowledge.error.failed_base_unknown')
}

/** Localized copy for a known item error code. Exhaustive over `KnowledgeItemErrorCode`. */
const translateKnowledgeItemErrorCode = (code: KnowledgeItemErrorCode, t: KnowledgeErrorTranslator): string => {
  switch (code) {
    case 'directory_not_migrated':
      return t('knowledge.error.directory_not_migrated')
    case 'empty_indexable_text':
      return t('knowledge.error.empty_indexable_text')
    case 'local_ocr_model_not_downloaded':
      return t('knowledge.error.local_ocr_model_not_downloaded')
    case 'indexing_interrupted':
      return t('knowledge.error.indexing_interrupted')
    default:
      return code satisfies never
  }
}

/** Failed item reason: known codes and recognized legacy messages are localized; other messages pass through. */
export const getKnowledgeItemFailureReason = (item: Pick<KnowledgeItem, 'error'>, t: KnowledgeErrorTranslator) => {
  const parsedCode = KnowledgeItemErrorCodeSchema.safeParse(item.error)
  if (parsedCode.success) {
    return translateKnowledgeItemErrorCode(parsedCode.data, t)
  }

  if (item.error === LEGACY_EMPTY_INDEXABLE_TEXT_ERROR) {
    return t('knowledge.error.empty_indexable_text')
  }

  const detail = item.error ? extractReindexScheduleFailedDetail(item.error) : null
  if (detail !== null) {
    if (
      detail === KNOWLEDGE_ITEM_ERROR_LOCAL_OCR_MODEL_NOT_DOWNLOADED ||
      LEGACY_LOCAL_OCR_MODEL_NOT_DOWNLOADED_ERRORS.has(detail)
    ) {
      return t('knowledge.error.local_ocr_model_not_downloaded')
    }

    const code = KnowledgeItemErrorCodeSchema.safeParse(detail)
    const message = code.success
      ? translateKnowledgeItemErrorCode(code.data, t)
      : detail === LEGACY_EMPTY_INDEXABLE_TEXT_ERROR
        ? t('knowledge.error.empty_indexable_text')
        : detail
    return t('knowledge.reindex.schedule_failed', { message }).trim()
  }

  if (
    item.error &&
    LEGACY_LOCAL_OCR_MODEL_NOT_DOWNLOADED_ERRORS.has(item.error.replace(LEGACY_LOCAL_OCR_ERROR_PREFIX, ''))
  ) {
    return t('knowledge.error.local_ocr_model_not_downloaded')
  }

  return item.error
}

export const normalizeKnowledgeError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error
  }

  return new Error(String(error))
}
