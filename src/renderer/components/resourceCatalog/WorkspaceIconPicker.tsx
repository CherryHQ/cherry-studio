import { CircleAlert, FileImage, FolderOpen, RefreshCw, Shapes, Smile } from 'lucide-react'
import { type KeyboardEvent, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  FieldError,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { IconTooltip } from '@cherrystudio/ui/components/composites/icon-tooltips'
import { cn } from '@cherrystudio/ui/lib/utils'
import { EmojiPicker } from '@renderer/components/EmojiPicker'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useWorkspaceIcon } from '@renderer/hooks/agent/useWorkspaceIcon'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { workspaceIconService } from '@renderer/services/WorkspaceIconService'
import { getRelativePath } from '@renderer/utils/path'
import {
  AgentWorkspaceIconSchema,
  parseWorkspaceIcon,
  PROJECT_ICON_MARKER,
  WORKSPACE_ICON_IDS
} from '@shared/data/api/schemas/agentWorkspaces'
import type { WorkspaceIconPreview } from '@shared/ipc/schemas/workspaceIcon'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { MB } from '@shared/utils/constants'
import { iconFormat, WORKSPACE_ICON_EXTENSIONS, WORKSPACE_ICON_MAX_IMAGE_BYTES } from '@shared/utils/workspaceIcon'

import { WORKSPACE_LUCIDE_ICONS, WorkspaceIcon } from './WorkspaceIcon'
import { createWorkspaceIconPreview } from './workspaceIconPreview'

const ICON_GRID_COLS = 7
const ACCEPTED_IMAGES = WORKSPACE_ICON_EXTENSIONS.map((extension) => `.${extension}`).join(',')

export interface WorkspaceIconPickerProps {
  readonly workspaceId?: string
  readonly selectionId?: string
  readonly workspacePath?: string
  readonly value: string | null
  readonly onChange: (icon: string | null) => void
  readonly previewPending: boolean
  readonly onPreviewPendingChange: (pending: boolean) => void
  readonly disabled?: boolean
  readonly portalContainer?: HTMLElement | null
}

function ProjectImage({ thumbnail, icon }: { readonly thumbnail?: string; readonly icon?: string | null }) {
  return thumbnail ? (
    <img src={thumbnail} alt="" width={18} height={18} className="size-[18px] shrink-0 object-contain" />
  ) : (
    <WorkspaceIcon icon={icon} size={18} />
  )
}

function ProjectFilesTab({
  value,
  workspaceId,
  workspacePath,
  disabled,
  onChange,
  manualPath,
  onPreview,
  detection,
  onDetect,
  previewPending,
  preview
}: Omit<WorkspaceIconPickerProps, 'onChange' | 'onPreviewPendingChange'> & {
  readonly detection?: WorkspaceIconPreview
  readonly onDetect: () => void
  readonly onPreview?: (icon: string, file: File) => Promise<string | undefined>
  readonly manualPath?: string
  readonly preview?: string
  readonly onChange: (icon: string | null, thumbnail?: string) => void
}) {
  const { t } = useTranslation()
  const switchId = useId()
  const [error, setError] = useState<string>()
  const inputRef = useRef<HTMLInputElement>(null)
  const folder = AbsoluteFilePathSchema.safeParse(workspacePath).data
  const automatic = value === null
  const manual = value === PROJECT_ICON_MARKER || manualPath !== undefined
  const savedId = automatic || manual ? workspaceId : undefined
  const saved = useWorkspaceIcon(savedId, { current: true, includeSource: true, icon: value })
  const snapshot = detection ?? saved
  const path = manualPath ?? snapshot?.source
  const status = snapshot?.status ?? 'scanning'
  const busy = status === 'queued' || status === 'scanning'
  // A sidebar thumbnail can arrive before the editor gets its project-relative source.
  const awaitingSource = automatic && !!savedId && !path && (busy || !!snapshot?.thumbnail)
  const refreshLabel = t('agent.workspace.icon.refresh')

  function validateImagePath(relative: string | null) {
    const icon = relative && `project:${relative}`
    const parsed = AgentWorkspaceIconSchema.safeParse(icon)
    if (!parsed.success || parsed.data !== icon) {
      const tooLong = !parsed.success && parsed.error.issues.some((issue) => issue.code === 'too_big')
      setError(tooLong ? t('agent.workspace.icon.path_too_long') : t('agent.workspace.icon.invalid_path'))
      return
    }
    setError(undefined)
    return parsed.data
  }

  function toggleAutomatic(checked: boolean) {
    if (!checked && snapshot?.source) {
      const icon = validateImagePath(snapshot.source)
      if (icon) onChange(icon, snapshot.thumbnail)
      else onChange('lucide:folder')
      return
    }
    setError(undefined)
    onChange(checked ? null : 'lucide:folder')
  }

  async function chooseImage(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ''
    if (!folder || !file || !onPreview || previewPending || disabled) return
    try {
      const selected = AbsoluteFilePathSchema.safeParse(window.api.file.getPathForFile(file))
      const relative = selected.success ? getRelativePath(folder, selected.data) : null
      const icon = validateImagePath(relative && iconFormat(relative, 'bitmap') ? relative : null)
      if (!icon) return
      if (file.size > WORKSPACE_ICON_MAX_IMAGE_BYTES) {
        setError(t('message.error.avatar_image_too_large', { limit: `${WORKSPACE_ICON_MAX_IMAGE_BYTES / MB} MiB` }))
        return
      }
      const failure = await onPreview(icon, file)
      if (!failure) return
      if (input.isConnected && !input.closest('[data-state="closed"]')) setError(failure)
      else toast.error(failure)
    } catch {
      setError(t('agent.workspace.icon.choose_failed'))
    }
  }

  function feedback() {
    if (!folder) return t('agent.workspace.icon.no_folder')
    if (!savedId && !detection) return automatic ? t('agent.workspace.icon.on_save') : null
    if (awaitingSource && snapshot?.thumbnail) return t('agent.workspace.icon.scanning')
    switch (status) {
      case 'queued':
        return t('agent.workspace.icon.queued')
      case 'scanning':
        return t('agent.workspace.icon.scanning')
      case 'unavailable':
        return t('agent.workspace.icon.unavailable')
      case 'incomplete':
        return t('agent.workspace.icon.incomplete')
      case 'missing':
        return t('agent.workspace.icon.missing')
      case 'ambiguous':
        return t('agent.workspace.icon.ambiguous')
      default:
        return null
    }
  }

  const message = feedback()
  const image = <ProjectImage thumbnail={preview ?? snapshot?.thumbnail} icon={value} />

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1">
          <Label htmlFor={switchId} className="text-sm">
            {t('agent.workspace.icon.automatic')}
          </Label>
          <IconTooltip
            icon={CircleAlert}
            ariaLabel={t('common.help')}
            content={t('agent.workspace.icon.automatic_hint')}
            iconProps={{ className: 'size-5 cursor-help p-[3px] text-muted-foreground hover:text-foreground' }}
            className="max-w-64"
          />
        </div>
        <Switch
          id={switchId}
          size="sm"
          checked={automatic}
          disabled={disabled || previewPending || awaitingSource}
          onCheckedChange={toggleAutomatic}
        />
      </div>
      <div className="flex items-center gap-2 border-t border-border-subtle pt-2">
        {path ? (
          <div
            className="flex min-w-0 flex-1 items-center gap-2"
            role="group"
            aria-label={t('agent.workspace.icon.path')}>
            {image}
            <OverflowTitle title={path}>
              <span dir="ltr" className="min-w-0 select-all truncate font-mono text-xs">
                {path}
              </span>
            </OverflowTitle>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {image}
            <span role="status" className="min-w-0 text-muted-foreground text-xs">
              {message ?? (value === 'lucide:folder' ? t('agent.workspace.icon.folder') : '—')}
            </span>
          </div>
        )}
        {automatic && (savedId || detection) && (
          <Tooltip content={refreshLabel}>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="shrink-0 text-muted-foreground aria-disabled:pointer-events-none aria-disabled:opacity-40"
              disabled={disabled || previewPending}
              aria-label={refreshLabel}
              aria-disabled={busy || undefined}
              aria-busy={busy}
              onClick={() => {
                if (busy) return
                if (savedId) void workspaceIconService.refresh(savedId)
                else onDetect()
              }}>
              <RefreshCw className={cn('size-3.5', busy && 'motion-safe:animate-spin')} aria-hidden="true" />
            </Button>
          </Tooltip>
        )}
        <input
          ref={inputRef}
          type="file"
          hidden
          accept={ACCEPTED_IMAGES}
          disabled={disabled || !onPreview || !folder}
          onChange={(event) => void chooseImage(event.currentTarget)}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8 min-w-0 max-w-1/2 gap-1.5 text-xs"
          loading={previewPending}
          disabled={disabled || !onPreview || !folder || previewPending}
          onClick={() => inputRef.current?.click()}>
          <FolderOpen className="size-3.5" aria-hidden="true" />
          <span className="truncate">
            {manual ? t('agent.workspace.icon.change_image') : t('agent.workspace.icon.choose_image')}
          </span>
        </Button>
      </div>
      {error ? (
        <FieldError>{error}</FieldError>
      ) : path && message ? (
        <p role="status" className="text-muted-foreground text-xs">
          {message}
        </p>
      ) : null}
    </div>
  )
}

export function WorkspaceIconPicker({
  value,
  workspaceId,
  selectionId,
  workspacePath,
  onChange: commitDraft,
  previewPending,
  onPreviewPendingChange,
  disabled,
  portalContainer
}: WorkspaceIconPickerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [retained, setRetained] = useState<{ icon: string; thumbnail: string; folder?: string }>()
  const [automaticPreview, setAutomaticPreview] = useState<{ target: string; result?: WorkspaceIconPreview }>()
  const target = selectionId ?? workspaceId
  const draft = value === null && automaticPreview?.target === target ? automaticPreview : undefined
  const detection: WorkspaceIconPreview | undefined = draft && (draft.result ?? { status: 'scanning' })
  const preview =
    retained?.icon === value && retained.folder === workspacePath ? retained.thumbnail : detection?.thumbnail
  // Only the saved choice may subscribe to the workspace-wide sidebar cache.
  const savedId = detection || preview ? undefined : workspaceId
  const parsed = parseWorkspaceIcon(value)
  const defaultTab =
    !value || value === PROJECT_ICON_MARKER || parsed?.kind === 'project'
      ? 'files'
      : parsed?.kind === 'emoji'
        ? 'emoji'
        : 'icons'
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([])

  // The popover can close while a file decodes. Its draft lives as long as the form does.
  const pendingPreview = useRef<Promise<boolean> | null>(null)
  const cancelPreview = useCallback(() => {
    if (!pendingPreview.current) return
    pendingPreview.current = null
    onPreviewPendingChange(false)
  }, [onPreviewPendingChange])
  useLayoutEffect(() => cancelPreview, [cancelPreview, target, workspacePath])

  function detect() {
    if (target) setAutomaticPreview({ target })
  }

  // A local folder is previewable before registration, even with the picker closed.
  useEffect(() => {
    if (selectionId && value === null) setAutomaticPreview({ target: selectionId })
  }, [selectionId, value])

  useEffect(() => {
    if (!draft || draft.result) return
    let active: string | undefined
    const cancel = () => {
      if (!active) return
      void ipcApi.request('ai.agent.workspace.icon.cancel_preview', { requestId: active }).catch(() => undefined)
      active = undefined
    }
    const sync = () => {
      if (document.hidden) return cancel()
      if (active) return
      const requestId = crypto.randomUUID()
      active = requestId
      void ipcApi
        .request(
          'ai.agent.workspace.icon.preview',
          selectionId ? { selectionId, requestId } : { workspaceId: draft.target, requestId }
        )
        .catch(() => ({ status: 'incomplete' }) as const)
        .then((result) => {
          if (active !== requestId) return
          active = undefined
          setAutomaticPreview((current) => (current === draft ? { ...draft, result } : current))
        })
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      cancel()
    }
  }, [draft, selectionId])

  function onChange(icon: string | null, thumbnail?: string) {
    cancelPreview()
    setRetained(icon && thumbnail ? { icon, thumbnail, folder: workspacePath } : undefined)
    if (icon === null && workspaceId) detect()
    else setAutomaticPreview(undefined)
    commitDraft(icon)
  }

  async function previewFile(icon: string, file: File) {
    if (!target) return t('agent.workspace.icon.choose_failed')
    const request = ipcApi.request(
      'ai.agent.workspace.icon.can_pin',
      selectionId ? { selectionId, icon } : { workspaceId: target, icon }
    )
    pendingPreview.current = request
    onPreviewPendingChange(true)
    try {
      const allowed = await request
      if (pendingPreview.current !== request) return
      if (!allowed) return t('agent.workspace.icon.choose_failed')
      const thumbnail = await createWorkspaceIconPreview(file)
      if (pendingPreview.current === request) onChange(icon, thumbnail)
    } catch {
      if (pendingPreview.current === request) return t('agent.workspace.icon.choose_failed')
    } finally {
      if (pendingPreview.current === request) cancelPreview()
    }
    return undefined
  }

  const activeIconIndex = useMemo(() => {
    const idx = WORKSPACE_ICON_IDS.findIndex((iconId) => value === `lucide:${iconId}`)
    return idx >= 0 ? idx : 0
  }, [value])

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const total = WORKSPACE_ICON_IDS.length
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % total
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + total) % total
    } else if (event.key === 'ArrowDown') {
      nextIndex = (index + ICON_GRID_COLS) % total
    } else if (event.key === 'ArrowUp') {
      nextIndex = (index - ICON_GRID_COLS + total) % total
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = total - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const nextId = WORKSPACE_ICON_IDS[nextIndex]
    if (!nextId) return
    onChange(`lucide:${nextId}`)
    buttonRefs.current[nextIndex]?.focus()
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={t('agent.workspace.create.icon_aria')}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon"
            disabled={disabled}
            aria-label={t('agent.workspace.create.icon_aria')}
            className="size-9 shrink-0 rounded-lg border-border bg-background text-foreground shadow-none hover:bg-muted/60">
            {preview || (parsed?.kind === 'project' && !savedId) ? (
              <ProjectImage thumbnail={preview} />
            ) : (
              <WorkspaceIcon icon={value} workspaceId={savedId} current size={18} />
            )}
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        portalContainer={portalContainer ?? undefined}
        align="start"
        className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-2rem)] overflow-x-hidden overflow-y-auto p-0">
        <Tabs defaultValue={defaultTab} className="gap-0 pt-3">
          <div className="px-3">
            <TabsList
              className="grid w-full grid-cols-[1fr_1fr_1.4fr]"
              aria-label={t('agent.workspace.create.icon_aria')}>
              <TabsTrigger value="icons" className="min-w-0 px-1.5 text-xs">
                <Shapes className="size-3.5" aria-hidden="true" />
                <span className="truncate">{t('agent.workspace.create.icon_tab_icons')}</span>
              </TabsTrigger>
              <TabsTrigger value="emoji" className="min-w-0 px-1.5 text-xs">
                <Smile className="size-3.5" aria-hidden="true" />
                <span className="truncate">{t('agent.workspace.create.icon_tab_emoji')}</span>
              </TabsTrigger>
              <TabsTrigger value="files" className="min-w-0 px-1.5 text-xs">
                <FileImage className="size-3.5" aria-hidden="true" />
                <span className="truncate">{t('agent.workspace.icon.files')}</span>
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="icons" className="m-0 p-3">
            <div
              role="radiogroup"
              aria-label={t('agent.workspace.create.icon_tab_icons')}
              className="grid grid-cols-7 gap-1.5">
              {WORKSPACE_ICON_IDS.map((iconId, index) => {
                const IconComponent = WORKSPACE_LUCIDE_ICONS[iconId]
                const iconValue = `lucide:${iconId}`
                const selected = value === iconValue
                return (
                  <button
                    key={iconId}
                    ref={(el) => {
                      buttonRefs.current[index] = el
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={disabled}
                    aria-label={iconId === 'folder' ? t('agent.workspace.icon.folder') : iconId}
                    title={iconId === 'folder' ? t('agent.workspace.icon.folder') : undefined}
                    tabIndex={disabled ? -1 : index === activeIconIndex ? 0 : -1}
                    onKeyDown={(event) => handleRadioKeyDown(event, index)}
                    onClick={() => {
                      onChange(iconValue)
                      setOpen(false)
                    }}
                    className={cn(
                      'flex size-9 cursor-pointer items-center justify-center rounded-lg border text-foreground transition-colors hover:bg-muted/70',
                      selected
                        ? 'border-border-selected bg-muted text-foreground'
                        : 'border-transparent bg-transparent text-muted-foreground'
                    )}>
                    <IconComponent className="size-4" aria-hidden="true" />
                  </button>
                )
              })}
            </div>
          </TabsContent>

          <TabsContent value="emoji" className="m-0 w-full min-w-0">
            <EmojiPicker
              onEmojiClick={(emoji) => {
                onChange(`emoji:${emoji}`)
                setOpen(false)
              }}
            />
          </TabsContent>
          <TabsContent value="files" className="m-0 p-3">
            <ProjectFilesTab
              key={workspacePath}
              workspacePath={workspacePath}
              workspaceId={savedId}
              detection={detection}
              onDetect={detect}
              value={value}
              manualPath={parsed?.kind === 'project' ? parsed.path : undefined}
              disabled={disabled}
              preview={preview}
              previewPending={previewPending}
              onPreview={target ? previewFile : undefined}
              onChange={onChange}
            />
          </TabsContent>
        </Tabs>
      </PopoverContent>
    </Popover>
  )
}
