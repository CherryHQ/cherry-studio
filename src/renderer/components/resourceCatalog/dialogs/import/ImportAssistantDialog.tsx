import { Clipboard, FileJson, Import, Link } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { sanitizeUrl } from 'strict-url-sanitise'

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  Dropzone,
  DropzoneEmptyState,
  Input,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea
} from '@cherrystudio/ui'
import { useImportAssistantMutation } from '@renderer/hooks/resourceCatalog'
import { toast } from '@renderer/services/toast'
import { AssistantTransferError, parseAssistantImportContent } from '@renderer/utils/assistantTransfer'
import type { ImportAssistantDto } from '@shared/data/api/schemas/assistants'

const ALLOWED_FETCH_PROTOCOLS = new Set(['http:', 'https:'])
const ALLOWED_FETCH_HOSTS = new Set(['gist.githubusercontent.com', 'raw.githubusercontent.com'])
const FETCH_TIMEOUT_MS = 15_000
const MAX_IMPORT_BYTES = 5 * 1024 * 1024 // 5 MB
const AUTO_CLOSE_DELAY_MS = 1200

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported?: () => Promise<void> | void
}

type ImportTab = 'file' | 'clipboard' | 'url'
type ImportStatus = { kind: 'idle' } | { kind: 'success'; message: string } | { kind: 'error'; message: string }
type CompletedImportStatus = Exclude<ImportStatus, { kind: 'idle' }>
interface ImportSession {
  counts: Map<ImportTab, Map<string, number>>
  importing: boolean
  timer?: ReturnType<typeof setTimeout>
}

type DraftOutcome = { kind: 'ok' } | { kind: 'skipped' } | { kind: 'failed'; name: string; error: string }
const IMPORT_ERROR_I18N_KEYS = {
  invalid_format: 'assistants.presets.import.error.invalid_format'
} as const

type ImportUrlValidation =
  | { ok: true; url: string }
  | {
      ok: false
      errorKey: 'library.import_dialog.error.invalid_url' | 'library.import_dialog.error.unsupported_protocol'
    }

export function validateAssistantImportUrl(raw: string): ImportUrlValidation {
  try {
    const rawUrl = new URL(raw)
    if (!ALLOWED_FETCH_PROTOCOLS.has(rawUrl.protocol)) {
      return { ok: false, errorKey: 'library.import_dialog.error.unsupported_protocol' }
    }
    const safeUrl = sanitizeUrl(raw)
    const parsed = new URL(safeUrl)
    if (!ALLOWED_FETCH_PROTOCOLS.has(parsed.protocol)) {
      return { ok: false, errorKey: 'library.import_dialog.error.unsupported_protocol' }
    }
    if (!ALLOWED_FETCH_HOSTS.has(parsed.hostname)) {
      return { ok: false, errorKey: 'library.import_dialog.error.invalid_url' }
    }
    return { ok: true, url: safeUrl }
  } catch {
    return { ok: false, errorKey: 'library.import_dialog.error.invalid_url' }
  }
}

export function isAssistantImportResponseTooLarge(headers: Pick<Headers, 'get'>): boolean {
  const declaredLength = Number(headers.get('content-length') ?? '')
  return Number.isFinite(declaredLength) && declaredLength > MAX_IMPORT_BYTES
}

export function isAssistantImportContentTooLarge(content: string): boolean {
  return content.length > MAX_IMPORT_BYTES
}

export function createAssistantImportFetchInit(): RequestInit {
  return {
    credentials: 'omit',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  }
}

export function buildAssistantImportFingerprint(payload: ImportAssistantDto): string {
  const { name, prompt, emoji, description, groupName, settings, regularPhrases } = payload
  return JSON.stringify({
    name,
    prompt,
    emoji,
    description,
    groupName: groupName?.trim() ?? '',
    settings,
    regularPhrases: regularPhrases?.map(({ title, content }) => ({ title, content })) ?? []
  })
}

export function summarizeAssistantImportOutcomes(
  outcomes: DraftOutcome[],
  t: (key: string, values?: Record<string, unknown>) => string,
  fileName?: string
): CompletedImportStatus {
  const successes = outcomes.filter((o) => o.kind === 'ok').length
  const failures = outcomes.filter((o): o is { kind: 'failed'; name: string; error: string } => o.kind === 'failed')

  if (failures.length === 0) {
    return {
      kind: 'success',
      message: fileName
        ? t('library.import_dialog.success', { name: fileName })
        : t('message.agents.imported', { count: successes })
    }
  }

  const first = failures[0]
  if (successes > 0) {
    return {
      kind: 'error',
      message: t('library.import_dialog.partial_success', {
        success: successes,
        failed: failures.length,
        first_name: first.name,
        first_error: first.error
      })
    }
  }

  return {
    kind: 'error',
    message: t('library.import_dialog.failure', { error: first.error })
  }
}

/**
 * Import-config dialog for assistants — visual layout mirrors the ui-design
 * `ImportModal` (file / clipboard / URL tabs). Each record is sent through the
 * dedicated import endpoint so optional group resolution and assistant
 * creation are atomic. `dto.modelId` stays unset so the backend fills it from
 * the user's default-model preference.
 */
export function ImportAssistantDialog({ open, onOpenChange, onImported }: Props) {
  const { t } = useTranslation()
  const { importAssistant } = useImportAssistantMutation()

  const [tab, setTab] = useState<ImportTab>('file')
  const [clipboardText, setClipboardText] = useState('')
  const [urlText, setUrlText] = useState('')
  const [status, setStatus] = useState<ImportStatus>({ kind: 'idle' })
  const [phase, setPhase] = useState<'idle' | 'loading' | 'closing'>('idle')
  const loading = phase === 'loading'
  const sessionRef = useRef<ImportSession | null>(null)

  useEffect(() => {
    if (!open) {
      setTab('file')
      setClipboardText('')
      setUrlText('')
      setStatus({ kind: 'idle' })
      setPhase('idle')
      return
    }

    const session: ImportSession = { counts: new Map(), importing: false }
    sessionRef.current = session
    return () => {
      clearTimeout(session.timer)
      sessionRef.current = null
    }
  }, [open])

  const close = () => {
    if (loading) return
    onOpenChange(false)
  }

  const importDrafts = async (session: ImportSession, source: ImportTab, content: string, fileName?: string) => {
    const drafts = parseAssistantImportContent(content)
    const counts = session.counts.get(source) ?? new Map<string, number>()
    session.counts.set(source, counts)
    // Only prior attempts can consume duplicates. Identical records in this batch are intentional.
    const remainingSkipCounts = new Map(counts)
    const outcomes: DraftOutcome[] = []
    for (const draft of drafts) {
      if (!draft.dto.name.trim()) {
        outcomes.push({
          kind: 'failed',
          name: t('common.unnamed'),
          error: t('assistants.presets.import.error.name_required')
        })
        continue
      }
      const groupName = draft.groupName?.trim()
      const payload = { ...draft.dto, ...(groupName ? { groupName } : {}) }
      const fingerprint = buildAssistantImportFingerprint(payload)
      const remaining = remainingSkipCounts.get(fingerprint) ?? 0
      if (remaining > 0) {
        remainingSkipCounts.set(fingerprint, remaining - 1)
        outcomes.push({ kind: 'skipped' })
        continue
      }

      try {
        await importAssistant(payload)
        if (sessionRef.current !== session) return
        counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1)
        outcomes.push({ kind: 'ok' })
      } catch (error) {
        if (sessionRef.current !== session) return
        outcomes.push({
          kind: 'failed',
          name: draft.dto.name,
          error: error instanceof Error ? error.message : t('message.agents.import.error')
        })
      }
    }

    await onImported?.()
    if (sessionRef.current !== session) return

    const nextStatus = summarizeAssistantImportOutcomes(outcomes, t, fileName)
    setStatus(nextStatus)

    if (nextStatus.kind === 'success') {
      toast.success(nextStatus.message)
      // File-mode banner stays so the filename echo is visible;
      // clipboard / URL auto-close after a short delay.
      if (source !== 'file') {
        session.timer = setTimeout(() => {
          onOpenChange(false)
        }, AUTO_CLOSE_DELAY_MS)
      }
    } else {
      toast.error(nextStatus.message)
    }
  }

  const runImport = async (source: ImportTab, input: string | (() => Promise<string>), fileName?: string) => {
    const session = sessionRef.current
    if (!session || session.importing || session.timer !== undefined) return
    session.importing = true
    setPhase('loading')
    setStatus({ kind: 'idle' })
    try {
      const content = typeof input === 'string' ? input : await input()
      if (sessionRef.current !== session) return
      await importDrafts(session, source, content, fileName)
    } catch (error) {
      if (sessionRef.current !== session) return
      const message =
        error instanceof AssistantTransferError
          ? t(IMPORT_ERROR_I18N_KEYS[error.code])
          : error instanceof DOMException && error.name === 'TimeoutError'
            ? t('library.import_dialog.error.timeout')
            : error instanceof Error
              ? error.message
              : t('message.agents.import.error')
      setStatus({ kind: 'error', message })
    } finally {
      session.importing = false
      if (sessionRef.current === session) setPhase(session.timer === undefined ? 'idle' : 'closing')
    }
  }

  // ---- File tab ----
  const handleFileDrop = (file?: File) => {
    if (!file) return
    if (file.size > MAX_IMPORT_BYTES) {
      setStatus({ kind: 'error', message: t('library.import_dialog.error.file_too_large') })
      return
    }
    void runImport('file', () => file.text(), file.name)
  }

  // ---- Clipboard tab ----
  const handleClipboardImport = () => {
    if (!clipboardText.trim()) return
    if (clipboardText.length > MAX_IMPORT_BYTES) {
      setStatus({ kind: 'error', message: t('library.import_dialog.error.content_too_large') })
      return
    }
    void runImport('clipboard', clipboardText)
  }

  // ---- URL tab ----
  /**
   * Hardening applied before `fetch`:
   *   1. `strict-url-sanitise` strips dangerous patterns
   *   2. protocol whitelist (http / https only — no file://, javascript:, data:)
   *   3. host allowlist for raw GitHub/Gist content
   *   4. 15s `AbortSignal.timeout` so a hanging server can't freeze the UI
   *   5. Content-Length + downloaded-length guard against oversized payloads
   */
  const handleUrlImport = () => {
    const raw = urlText.trim()
    if (!raw) return

    const validation = validateAssistantImportUrl(raw)
    if (!validation.ok) {
      setStatus({ kind: 'error', message: t(validation.errorKey) })
      return
    }

    void runImport('url', async () => {
      const response = await fetch(validation.url, createAssistantImportFetchInit())
      if (!response.ok) {
        throw new Error(t('assistants.presets.import.error.fetch_failed'))
      }
      if (isAssistantImportResponseTooLarge(response.headers)) {
        throw new Error(t('library.import_dialog.error.response_too_large'))
      }
      const content = await response.text()
      if (isAssistantImportContentTooLarge(content)) {
        throw new Error(t('library.import_dialog.error.response_too_large'))
      }
      return content
    })
  }

  const tabs: { id: ImportTab; label: string; icon: typeof Import }[] = [
    { id: 'file', label: t('library.import_dialog.tab.file'), icon: Import },
    { id: 'clipboard', label: t('library.import_dialog.tab.clipboard'), icon: Clipboard },
    { id: 'url', label: t('library.import_dialog.tab.url'), icon: Link }
  ]

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v && !loading) close()
      }}>
      <DialogContent
        closeOnOverlayClick={!loading}
        guardDismiss={loading}
        className="overflow-hidden"
        onPointerDownOutside={(event) => loading && event.preventDefault()}>
        {/* Header */}
        <div>
          <div>
            <h3 className="text-lg leading-none font-semibold text-foreground">
              {t('assistants.presets.import.title')}
            </h3>
            <p className="mt-2 text-sm text-muted-foreground">{t('library.import_dialog.subtitle')}</p>
          </div>
        </div>

        {/* TabsList keeps a11y/keyboard navigation while the content area owns the animated transitions. */}
        <Tabs value={tab} onValueChange={(v) => setTab(v as ImportTab)}>
          <TabsList className="h-auto w-auto justify-start gap-1 bg-transparent p-0">
            {tabs.map((tabDef) => {
              const Icon = tabDef.icon
              return (
                <TabsTrigger
                  key={tabDef.id}
                  value={tabDef.id}
                  className="flex h-8 flex-none items-center gap-1.5 rounded-md border-0 bg-transparent px-3 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground data-[state=active]:bg-secondary data-[state=active]:text-secondary-foreground data-[state=active]:shadow-none">
                  <Icon size={12} />
                  <span>{tabDef.label}</span>
                </TabsTrigger>
              )
            })}
          </TabsList>
        </Tabs>

        {/* Content */}
        <div className="min-h-52">
          <AnimatePresence mode="wait">
            {tab === 'file' && (
              <motion.div
                key="file"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}>
                <Dropzone
                  accept={{ 'application/json': ['.json'] }}
                  disabled={phase !== 'idle'}
                  maxFiles={1}
                  onDrop={(files) => handleFileDrop(files[0])}
                  onError={() =>
                    setStatus({ kind: 'error', message: t('assistants.presets.import.error.invalid_format') })
                  }
                  className="flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-border-subtle bg-transparent p-8 text-center shadow-none transition-colors hover:border-border-strong hover:bg-accent disabled:pointer-events-none disabled:opacity-60">
                  <DropzoneEmptyState>
                    <Import size={24} strokeWidth={1.2} className="mb-3 text-foreground-tertiary" />
                    <p className="mb-1 text-xs text-muted-foreground">{t('library.import_dialog.file.drop_hint')}</p>
                    <p className="text-xs text-muted-foreground">{t('library.import_dialog.file.formats')}</p>
                  </DropzoneEmptyState>
                </Dropzone>
              </motion.div>
            )}
            {tab === 'clipboard' && (
              <motion.div
                key="clipboard"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}>
                <Textarea.Input
                  value={clipboardText}
                  onValueChange={setClipboardText}
                  disabled={phase !== 'idle'}
                  placeholder={t('library.import_dialog.clipboard.placeholder')}
                  className="h-32 min-h-0 w-full resize-none rounded-md border border-input bg-background p-3 font-mono text-xs text-foreground shadow-none placeholder:text-muted-foreground disabled:cursor-not-allowed [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[var(--scrollbar-thumb)]"
                />
                <Button
                  variant="emphasis"
                  size="sm"
                  onClick={handleClipboardImport}
                  disabled={!clipboardText.trim() || phase !== 'idle'}
                  className="mt-3">
                  <FileJson size={12} className="lucide-custom" />
                  <span>{t('library.import_dialog.clipboard.button')}</span>
                </Button>
              </motion.div>
            )}
            {tab === 'url' && (
              <motion.div
                key="url"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}>
                <p className="mb-3 text-xs text-muted-foreground">{t('library.import_dialog.url.hint')}</p>
                <Input
                  value={urlText}
                  onChange={(e) => setUrlText(e.target.value)}
                  disabled={phase !== 'idle'}
                  placeholder="https://gist.github.com/..."
                  className="font-mono text-xs placeholder:text-muted-foreground disabled:cursor-not-allowed"
                />
                <div className="mt-3 flex items-center gap-3">
                  <Button
                    variant="emphasis"
                    size="sm"
                    onClick={handleUrlImport}
                    disabled={!urlText.trim() || phase !== 'idle'}>
                    <Link size={12} className="lucide-custom" />
                    <span>{t('library.import_dialog.url.button')}</span>
                  </Button>
                  <p className="text-xs text-muted-foreground">{t('library.import_dialog.url.supports')}</p>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          <StatusBanner status={status} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

function StatusBanner({ status }: { status: ImportStatus }) {
  return (
    <AnimatePresence>
      {status.kind === 'success' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          className="mt-4">
          <Alert
            type="success"
            showIcon
            message={status.message}
            className="rounded-md px-3 py-2 text-xs shadow-none"
          />
        </motion.div>
      )}
      {status.kind === 'error' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          className="mt-4">
          <Alert type="error" showIcon message={status.message} className="rounded-md px-3 py-2 text-xs shadow-none" />
        </motion.div>
      )}
    </AnimatePresence>
  )
}
