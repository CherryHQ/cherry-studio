import { Trash2 } from 'lucide-react'
import type { FC, PropsWithChildren } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  ConfirmDialog,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { dataApiService } from '@renderer/data/DataApiService'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { ARCHIVE_DOMAINS, type ArchiveDomain } from '@shared/data/api/schemas/archives'
import {
  type AgentSessionMessageRefDetail,
  type FileEntryRefCount,
  REF_COUNTS_MAX_ENTRY_IDS
} from '@shared/data/api/schemas/files'
import type { FileRef } from '@shared/data/types/file'

import AllArchiveSection from './AllArchiveSection'
import {
  AgentArchiveSection,
  AssistantArchiveSection,
  FileArchiveSection,
  PaintingArchiveSection,
  SessionArchiveSection,
  TopicArchiveSection,
  type ArchiveDomainSectionProps
} from './ArchiveDomainSections'
import type { PendingPermanentDelete, PermanentDeleteOptions } from './ArchiveSection'

const logger = loggerService.withContext('ArchiveSettings')

type ArchiveCategory = 'all' | 'topics' | 'agents' | 'sessions' | 'assistants' | 'paintings' | 'files'

const categoryLabelKeys: Record<ArchiveCategory, string> = {
  all: 'common.all',
  assistants: 'settings.data.trash.domain.assistants',
  agents: 'settings.data.trash.domain.agents',
  topics: 'settings.data.trash.domain.topics',
  sessions: 'settings.data.trash.domain.sessions',
  paintings: 'settings.data.trash.domain.paintings',
  files: 'settings.data.trash.domain.files'
}

const CATEGORIES: ArchiveCategory[] = ['all', 'assistants', 'agents', 'topics', 'sessions', 'paintings', 'files']

const DELETE_SCOPE_KEYS: Record<ArchiveDomain, string> = {
  topics: 'settings.data.trash.permanent_delete.scope.topics',
  sessions: 'settings.data.trash.permanent_delete.scope.sessions',
  assistants: 'settings.data.trash.permanent_delete.scope.assistants',
  agents: 'settings.data.trash.permanent_delete.scope.agents',
  paintings: 'settings.data.trash.permanent_delete.scope.paintings',
  files: 'settings.data.trash.permanent_delete.scope.files'
}

const archiveConfirmContentClassName = 'max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]'

const ArchiveDeleteWarning: FC<PropsWithChildren> = ({ children }) => (
  <Alert type="warning" className="min-h-0 items-stretch border-warning-border/40 bg-warning-subtle/20 shadow-none">
    <ScrollArea type="auto" className="h-full" contentProps={{ className: 'space-y-2 pr-3' }}>
      {children}
    </ScrollArea>
  </Alert>
)

const DeleteScope: FC<{ domains: readonly ArchiveDomain[] }> = ({ domains }) => {
  const { t } = useTranslation()
  if (domains.length === 0) return null
  return (
    <ul className="list-none space-y-1.5 text-xs leading-5 text-muted-foreground">
      {domains.map((domain) => (
        <li key={domain}>
          <span className="font-medium text-foreground">{t(categoryLabelKeys[domain])}</span>{' '}
          {t(DELETE_SCOPE_KEYS[domain])}
        </li>
      ))}
    </ul>
  )
}

const SECTION_BY_CATEGORY: Record<ArchiveCategory, FC<ArchiveDomainSectionProps>> = {
  all: AllArchiveSection,
  topics: TopicArchiveSection,
  agents: AgentArchiveSection,
  sessions: SessionArchiveSection,
  assistants: AssistantArchiveSection,
  paintings: PaintingArchiveSection,
  files: FileArchiveSection
}

const PURGE_INVALIDATE_PATHS = [
  '/archives',
  '/topics',
  '/topics/*',
  '/agents',
  '/agents/*',
  '/agent-sessions',
  '/agent-sessions/*',
  '/assistants',
  '/assistants/*',
  '/paintings',
  '/paintings/*',
  '/files/entries',
  '/files/entries/*'
]

type FileReferencePreview =
  | { status: 'idle' | 'loading' }
  | { status: 'error' }
  | {
      status: 'ready'
      referencedFiles: number
      totalReferences: number
      refsByEntryId: Map<string, FileRef[]>
      agentSessionMessageDetailsByRefId: Map<string, AgentSessionMessageRefDetail>
      jobTypesById: Map<string, string | null>
    }

function getFileReferenceBlockedKey(fileCount: number, referenceCount: number) {
  if (fileCount === 1) {
    return referenceCount === 1
      ? 'settings.data.trash.file_refs.blocked_one_one'
      : 'settings.data.trash.file_refs.blocked_one_other'
  }
  return referenceCount === 1
    ? 'settings.data.trash.file_refs.blocked_other_one'
    : 'settings.data.trash.file_refs.blocked_other_other'
}

/** `0` = keep forever. */
const RETENTION_DAY_OPTIONS = [7, 30, 90, 0]

const ArchiveSettings: FC = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const [retentionDays, setRetentionDays] = usePreference('data.trash.retention_days')
  const retentionLabel = t('settings.data.trash.retention.label')

  const [category, setCategory] = useState<ArchiveCategory>('all')
  const [isBatchMode, setIsBatchMode] = useState(false)
  const [batchToolbarContainer, setBatchToolbarContainer] = useState<HTMLDivElement | null>(null)
  const [canBatchManage, setCanBatchManage] = useState(false)
  const ActiveSection = SECTION_BY_CATEGORY[category]
  const activeCategoryItem = categoryLabelKeys[category]

  const [pendingDelete, setPendingDelete] = useState<PendingPermanentDelete | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [fileReferencePreview, setFileReferencePreview] = useState<FileReferencePreview>({ status: 'idle' })
  const referenceRequestToken = useRef(0)
  const [emptyArchiveOpen, setEmptyArchiveOpen] = useState(false)
  const [isEmptying, setIsEmptying] = useState(false)

  const closePendingDelete = useCallback(() => {
    referenceRequestToken.current += 1
    setPendingDelete(null)
    setFileReferencePreview({ status: 'idle' })
  }, [])

  const loadFileReferencePreview = useCallback(async (entryIds: string[]) => {
    const token = ++referenceRequestToken.current
    setFileReferencePreview({ status: 'loading' })
    try {
      const requests: Array<Promise<FileEntryRefCount[]>> = []
      for (let index = 0; index < entryIds.length; index += REF_COUNTS_MAX_ENTRY_IDS) {
        requests.push(
          dataApiService.get('/files/entries/ref-counts', {
            query: { entryIds: entryIds.slice(index, index + REF_COUNTS_MAX_ENTRY_IDS) }
          })
        )
      }
      const counts = (await Promise.all(requests)).flat()
      if (referenceRequestToken.current !== token) return
      const referencedIds = new Set(counts.filter(({ refCount }) => refCount > 0).map(({ entryId }) => entryId))
      const referencedEntryIds = entryIds.filter((entryId) => referencedIds.has(entryId))
      const refsByEntryId = new Map<string, FileRef[]>()
      for (let index = 0; index < referencedEntryIds.length; index += 8) {
        if (referenceRequestToken.current !== token) return
        const wave = referencedEntryIds.slice(index, index + 8)
        const results = await Promise.allSettled(
          wave.map((entryId) => dataApiService.get(`/files/entries/${entryId}/refs`) as Promise<FileRef[]>)
        )
        if (referenceRequestToken.current !== token) return
        for (const [offset, result] of results.entries()) {
          if (result.status === 'rejected') throw result.reason
          if (result.value.length === 0) throw new Error('Referenced file no longer has reference details')
          refsByEntryId.set(wave[offset], result.value)
        }
      }
      const jobIds = [
        ...new Set(
          [...refsByEntryId.values()]
            .flat()
            .filter((ref) => ref.sourceType === 'job')
            .map((ref) => ref.sourceId)
        )
      ]
      const jobTypesById = new Map<string, string | null>()
      for (let index = 0; index < jobIds.length; index += 8) {
        if (referenceRequestToken.current !== token) return
        const wave = jobIds.slice(index, index + 8)
        const results = await Promise.allSettled(
          wave.map((jobId) => dataApiService.get(`/jobs/${jobId}`).then(({ type }) => type))
        )
        if (referenceRequestToken.current !== token) return
        for (const [offset, result] of results.entries()) {
          jobTypesById.set(wave[offset], result.status === 'fulfilled' ? result.value : null)
        }
      }
      const agentSessionMessageEntryIds = [...refsByEntryId.entries()]
        .filter(([, refs]) => refs.some((ref) => ref.sourceType === 'agent_session_message'))
        .map(([entryId]) => entryId)
      const agentSessionMessageDetailsByRefId = new Map<string, AgentSessionMessageRefDetail>()
      for (let index = 0; index < agentSessionMessageEntryIds.length; index += 8) {
        if (referenceRequestToken.current !== token) return
        const wave = agentSessionMessageEntryIds.slice(index, index + 8)
        const results = await Promise.allSettled(
          wave.map(
            (entryId) =>
              dataApiService.get(`/files/entries/${entryId}/agent-session-message-details`) as Promise<
                AgentSessionMessageRefDetail[]
              >
          )
        )
        if (referenceRequestToken.current !== token) return
        for (const [offset, result] of results.entries()) {
          if (result.status === 'rejected') throw result.reason
          const entryRefs = refsByEntryId.get(wave[offset]) ?? []
          const expectedCount = entryRefs.filter((ref) => ref.sourceType === 'agent_session_message').length
          if (result.value.length !== expectedCount) throw new Error('Agent-session reference details are incomplete')
          for (const detail of result.value) agentSessionMessageDetailsByRefId.set(detail.refId, detail)
        }
      }
      if (referenceRequestToken.current !== token) return
      setFileReferencePreview({
        status: 'ready',
        refsByEntryId,
        agentSessionMessageDetailsByRefId,
        jobTypesById,
        referencedFiles: counts.filter(({ refCount }) => refCount > 0).length,
        totalReferences: counts.reduce((total, { refCount }) => total + refCount, 0)
      })
    } catch (error) {
      if (referenceRequestToken.current !== token) return
      logger.error('file reference preview failed', error as Error)
      setFileReferencePreview({ status: 'error' })
    }
  }, [])

  useEffect(() => {
    if (!pendingDelete?.fileEntryIds) {
      setFileReferencePreview({ status: 'idle' })
      return
    }
    void loadFileReferencePreview(pendingDelete.fileEntryIds)
    return () => {
      referenceRequestToken.current += 1
    }
  }, [loadFileReferencePreview, pendingDelete])

  const handleRequestDelete = (request: PendingPermanentDelete) => {
    setPendingDelete(request)
  }

  const handleConfirmDelete = async (options?: PermanentDeleteOptions) => {
    if (!pendingDelete) return
    setIsDeleting(true)
    try {
      if (options) await pendingDelete.run(pendingDelete.items, options)
      else await pendingDelete.run(pendingDelete.items)
    } catch (error) {
      logger.error('permanent delete failed', error as Error)
      toast.error(t('settings.data.trash.permanent_delete.error'))
    } finally {
      setIsDeleting(false)
      closePendingDelete()
    }
  }

  const handleEmptyArchive = async () => {
    setIsEmptying(true)
    try {
      const { status, reclaimed, deletedCount, retainedReferencedFileCount } = await ipcApi.request('trash.purge_now')
      await invalidate(PURGE_INVALIDATE_PATHS)
      if (status === 'completed') {
        toast.success(
          retainedReferencedFileCount > 0
            ? t('settings.data.trash.empty_trash.retained', {
                deleted: deletedCount,
                count: retainedReferencedFileCount
              })
            : t(reclaimed ? 'settings.data.trash.empty_trash.success' : 'settings.data.trash.empty_trash.partial')
        )
        if (retainedReferencedFileCount > 0 && !reclaimed) {
          toast.info(t('settings.data.trash.empty_trash.partial'))
        }
      } else {
        logger.error(`empty trash finished with non-completed status: ${status}`)
        toast.error(t('settings.data.trash.empty_trash.error'))
      }
    } catch (error) {
      logger.error('empty trash failed', error as Error)
      toast.error(t('settings.data.trash.empty_trash.error'))
    } finally {
      setIsEmptying(false)
      setEmptyArchiveOpen(false)
    }
  }

  const sectionProps = {
    onBatchAvailabilityChange: setCanBatchManage,
    retentionDays,
    isBatchMode,
    batchToolbarContainer,
    isPermanentDeleting: isDeleting,
    onRequestDelete: handleRequestDelete
  }
  const isFilePreview = pendingDelete?.fileEntryIds !== undefined
  const hasReferencedFiles =
    isFilePreview && fileReferencePreview.status === 'ready' && fileReferencePreview.referencedFiles > 0
  const fileReferenceBlocksDelete = isFilePreview && (fileReferencePreview.status !== 'ready' || hasReferencedFiles)

  const fileReferenceContent = isFilePreview ? (
    <>
      {fileReferencePreview.status === 'loading' && (
        <p className="text-xs text-muted-foreground">{t('settings.data.trash.file_refs.loading')}</p>
      )}
      {fileReferencePreview.status === 'error' && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-error-subtle-foreground">{t('settings.data.trash.file_refs.error')}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => pendingDelete?.fileEntryIds && loadFileReferencePreview(pendingDelete.fileEntryIds)}>
            {t('settings.data.trash.file_refs.retry')}
          </Button>
        </div>
      )}
      {hasReferencedFiles && (
        <div className="space-y-3 text-xs leading-5 break-words">
          {pendingDelete.items.map((item) => {
            const entryId = category === 'all' ? (item.id.startsWith('files:') ? item.id.slice(6) : undefined) : item.id
            const refs = entryId ? fileReferencePreview.refsByEntryId.get(entryId) : undefined
            if (!refs) return null
            return (
              <section key={item.id} aria-label={item.name} className="space-y-1">
                <p className="font-medium text-foreground">{item.name}</p>
                <ul className="space-y-1 text-muted-foreground">
                  {refs.map((ref) => {
                    if (ref.sourceType === 'agent_session_message') {
                      const detail = fileReferencePreview.agentSessionMessageDetailsByRefId.get(ref.id)
                      if (!detail) return null
                      const sessionName = detail.sessionName || t('common.unknown')
                      return (
                        <li key={ref.id} className="space-y-1">
                          <div className="flex flex-wrap items-center gap-x-2">
                            <button
                              type="button"
                              className="cursor-pointer text-link hover:underline"
                              onClick={() => {
                                closePendingDelete()
                                openRoute('/app/agents', { sessionId: detail.sessionId })
                              }}>
                              {sessionName}
                            </button>
                            <time>{new Date(detail.messageCreatedAt).toLocaleString()}</time>
                          </div>
                          <p>{detail.messageSummary || t('common.unknown')}</p>
                        </li>
                      )
                    }
                    const type = fileReferencePreview.jobTypesById.get(ref.sourceId)
                    const role = 'role' in ref ? ref.role : '—'
                    const key =
                      ref.sourceType !== 'job'
                        ? 'settings.data.trash.file_refs.holder_other'
                        : type == null
                          ? 'settings.data.trash.file_refs.holder_job_unresolved'
                          : type === 'image-generation.generate' && role === 'input'
                            ? 'settings.data.trash.file_refs.holder_image_input'
                            : type === 'image-generation.generate' && role === 'mask'
                              ? 'settings.data.trash.file_refs.holder_image_mask'
                              : 'settings.data.trash.file_refs.holder_job'
                    return <li key={ref.id}>{t(key, { id: ref.sourceId, type, role, sourceType: ref.sourceType })}</li>
                  })}
                </ul>
              </section>
            )
          })}
          {[...fileReferencePreview.jobTypesById.values()].includes('image-generation.generate') && (
            <p className="text-muted-foreground">{t('settings.data.trash.file_refs.job_release')}</p>
          )}
          <div className="space-y-2 border-border border-t pt-3">
            <p className="text-error-subtle-foreground">{t('settings.data.trash.file_refs.force_delete_warning')}</p>
            <Button
              variant="destructive"
              size="sm"
              disabled={isDeleting}
              onClick={() => handleConfirmDelete({ detachReferences: true })}>
              {t('settings.data.trash.file_refs.force_delete')}
            </Button>
          </div>
        </div>
      )}
    </>
  ) : undefined

  return (
    <SettingsContentColumn>
      <SettingsPageHeader
        title={t('settings.data.trash.title')}
        description={t('settings.data.trash.description')}
        className="@sm/settings:grid @sm/settings:grid-cols-[minmax(0,1fr)_auto]"
        action={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 text-muted-foreground hover:text-destructive focus-visible:text-destructive"
            onClick={() => setEmptyArchiveOpen(true)}>
            <Trash2 aria-hidden="true" />
            {t('settings.data.trash.empty_trash.button')}
          </Button>
        }
      />
      <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow role="group" aria-label={retentionLabel}>
          <SettingRowTitle>{retentionLabel}</SettingRowTitle>
          <Select value={String(retentionDays)} onValueChange={(value) => setRetentionDays(Number(value))}>
            <SelectTrigger
              size="sm"
              className={cn(settingsControlClasses.compact, 'ml-auto')}
              aria-label={retentionLabel}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName}>
              {RETENTION_DAY_OPTIONS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {days === 0
                    ? t('settings.data.trash.retention.forever')
                    : t('settings.data.trash.retention.days', { count: days })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingRow className={cn('gap-x-3', isBatchMode && 'justify-end')}>
          {!isBatchMode && (
            <ToggleGroup
              type="single"
              size="sm"
              className="min-w-0 flex-wrap"
              aria-label={t('settings.data.trash.filter.label')}
              value={category}
              onValueChange={(value) => {
                if (!value) return
                closePendingDelete()
                setCanBatchManage(false)
                setCategory(value as ArchiveCategory)
              }}>
              {CATEGORIES.map((id) => (
                <ToggleGroupItem key={id} value={id} className="h-8">
                  {t(categoryLabelKeys[id])}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          )}
          <div ref={setBatchToolbarContainer} className={isBatchMode ? 'contents' : 'hidden'} />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn('min-h-8 max-w-full py-1 text-center whitespace-normal', !isBatchMode && 'ml-auto')}
            disabled={!isBatchMode && !canBatchManage}
            aria-pressed={isBatchMode}
            onClick={() => setIsBatchMode((current) => !current)}>
            {t(isBatchMode ? 'settings.data.trash.selection.done' : 'settings.data.trash.selection.manage')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <div role="region" aria-label={t(activeCategoryItem)}>
          <ActiveSection key={category} {...sectionProps} />
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !isDeleting) closePendingDelete()
        }}
        destructive
        title={
          pendingDelete && pendingDelete.items.length > 1
            ? t('settings.data.trash.permanent_delete.batch_confirm_title', { count: pendingDelete.items.length })
            : t('settings.data.trash.permanent_delete.confirm_title', {
                name: pendingDelete?.items[0]?.name.trim() || t('common.unnamed')
              })
        }
        description={t('settings.data.trash.permanent_delete.confirm_content')}
        contentClassName={archiveConfirmContentClassName}
        content={
          pendingDelete && (
            <ArchiveDeleteWarning>
              <DeleteScope domains={pendingDelete.domains} />
              {hasReferencedFiles && (
                <p className="text-xs leading-5 font-medium text-foreground">
                  {t(
                    getFileReferenceBlockedKey(
                      fileReferencePreview.referencedFiles,
                      fileReferencePreview.totalReferences
                    ),
                    { count: fileReferencePreview.referencedFiles, records: fileReferencePreview.totalReferences }
                  )}
                </p>
              )}
              {fileReferenceContent}
            </ArchiveDeleteWarning>
          )
        }
        confirmText={t('settings.data.trash.permanent_delete.label')}
        cancelText={t('common.cancel')}
        confirmLoading={isDeleting}
        confirmDisabled={fileReferenceBlocksDelete}
        onConfirm={handleConfirmDelete}
      />
      <ConfirmDialog
        open={emptyArchiveOpen}
        onOpenChange={(open) => {
          if (!open && !isEmptying) setEmptyArchiveOpen(false)
        }}
        destructive
        title={t('settings.data.trash.empty_trash.confirm_title')}
        description={t('settings.data.trash.empty_trash.confirm_content')}
        contentClassName={archiveConfirmContentClassName}
        content={
          <ArchiveDeleteWarning>
            <DeleteScope domains={ARCHIVE_DOMAINS} />
          </ArchiveDeleteWarning>
        }
        confirmText={t('settings.data.trash.empty_trash.button')}
        cancelText={t('common.cancel')}
        confirmLoading={isEmptying}
        onConfirm={handleEmptyArchive}
      />
    </SettingsContentColumn>
  )
}

export default ArchiveSettings
