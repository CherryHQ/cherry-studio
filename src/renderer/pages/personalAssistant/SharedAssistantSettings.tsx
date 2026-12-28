import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { AgentChannels } from '@renderer/components/channel/AgentChannels'
import { PermissionModeSelect } from '@renderer/components/PermissionModeOption'
import { BuiltinToolsField } from '@renderer/components/resourceCatalog/dialogs/components/BuiltinToolsField'
import { McpCapabilityList } from '@renderer/components/resourceCatalog/dialogs/components/McpCapabilityList'
import { SkillCatalogPicker } from '@renderer/components/resourceCatalog/dialogs/skill'
import { useMutation } from '@renderer/data/hooks/useDataApi'
import { useReconcileSkillsOnOpen } from '@renderer/hooks/useSkills'
import { getPermissionModeCards } from '@renderer/utils/agent'
import type { PaPermissionMode, PaSettings, UpdatePaSettings } from '@shared/data/api/schemas/paSettings'

import { useSharedAssistantSettings } from './usePaComposerSettings'

type ChoiceChanges = Record<string, boolean>
type Draft = {
  mcps?: ChoiceChanges
  disabledTools?: ChoiceChanges
  skills?: ChoiceChanges
  permissionMode?: PaPermissionMode
}

function applyChoices(base: readonly string[], changes: ChoiceChanges = {}) {
  const next = new Set(base)
  for (const [id, enabled] of Object.entries(changes)) {
    if (enabled) next.add(id)
    else next.delete(id)
  }
  return [...next]
}

function choiceChanges(base: readonly string[], next: readonly string[]): ChoiceChanges {
  const baseline = new Set(base)
  const selection = new Set(next)
  return Object.fromEntries(
    [...new Set([...base, ...next])]
      .filter((id) => baseline.has(id) !== selection.has(id))
      .map((id) => [id, selection.has(id)])
  )
}

function unsavedChoices(current: ChoiceChanges = {}, saved: ChoiceChanges = {}) {
  return Object.fromEntries(Object.entries(current).filter(([id, selected]) => selected !== saved[id]))
}

function enabledSkillIds(settings: PaSettings) {
  return settings.skills.filter(({ isEnabled }) => isEnabled).map(({ id }) => id)
}

const permissionCards = getPermissionModeCards('pi-durable').filter(({ mode }) => mode !== 'plan')

export function SharedAssistantSettings({
  busy,
  run,
  portalContainer,
  agentId
}: {
  busy: boolean
  run: (action: () => Promise<void>) => Promise<void>
  portalContainer: HTMLElement | null
  agentId?: string
}) {
  const { t } = useTranslation()
  const [tab, setTab] = useState('mcp')
  const [draft, setDraft] = useState<Draft>({})
  const [saveFailed, setSaveFailed] = useState(false)
  const { data, error, isRefreshing, refetch, mutate } = useSharedAssistantSettings()
  const dataRef = useRef(data)
  dataRef.current = data
  useReconcileSkillsOnOpen(tab === 'skills')
  const { trigger } = useMutation('PATCH', '/pa/settings')

  if (error)
    return (
      <Alert
        type="error"
        message={t('personal_assistant.shared_settings.load_error')}
        action={
          <Button size="sm" variant="outline" onClick={() => void refetch()}>
            {t('common.retry')}
          </Button>
        }
      />
    )
  if (!data)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t('common.loading')}
      </p>
    )

  const mcps = applyChoices(data.mcps, draft.mcps)
  const disabledTools = applyChoices(data.disabledTools, draft.disabledTools)
  const baseSkills = enabledSkillIds(data)
  const skills = applyChoices(baseSkills, draft.skills)
  const permissionMode = draft.permissionMode ?? data.permissionMode
  const skillUpdates = Object.entries(choiceChanges(baseSkills, skills)).map(([skillId, isEnabled]) => ({
    skillId,
    isEnabled
  }))
  const patch: UpdatePaSettings = {
    ...(Object.keys(choiceChanges(data.mcps, mcps)).length > 0 && { mcps }),
    ...(Object.keys(choiceChanges(data.disabledTools, disabledTools)).length > 0 && { disabledTools }),
    ...(skillUpdates.length > 0 && { skillUpdates }),
    ...(permissionMode !== data.permissionMode && { permissionMode })
  }
  const updateSelection = (field: 'mcps' | 'disabledTools' | 'skills', ids: string[]) => {
    const latest = dataRef.current
    if (!latest) return
    setDraft((current) => ({
      ...current,
      [field]: choiceChanges(field === 'skills' ? enabledSkillIds(latest) : latest[field], ids)
    }))
  }
  const save = () => {
    if (busy || !Object.keys(patch).length) return
    const submitted = draft
    void run(async () => {
      setSaveFailed(false)
      try {
        const saved = await trigger({ body: patch })
        dataRef.current = saved
        await mutate(saved, { revalidate: false })
        // An installation can finish during the request. Keep edits made after Save was clicked.
        setDraft((current) => ({
          mcps: unsavedChoices(current.mcps, submitted.mcps),
          disabledTools: unsavedChoices(current.disabledTools, submitted.disabledTools),
          skills: unsavedChoices(current.skills, submitted.skills),
          permissionMode: current.permissionMode === submitted.permissionMode ? undefined : current.permissionMode
        }))
      } catch {
        setSaveFailed(true)
      }
    })
  }
  const permissionLabel = t('library.config.agent.field.permission_mode.label')

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <fieldset disabled={busy || isRefreshing} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="font-medium text-sm">{permissionLabel}</span>
          <PermissionModeSelect
            cards={permissionCards}
            value={permissionMode}
            onValueChange={(mode) => {
              if (mode !== 'plan') setDraft((current) => ({ ...current, permissionMode: mode }))
            }}
            portalContainer={portalContainer}
            ariaLabel={permissionLabel}
            scopeName={t('personal_assistant.shared_settings.title')}
            standalone
            compact
            triggerClassName="w-auto"
            t={t}
          />
        </div>
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList aria-label={t('personal_assistant.shared_settings.title')} className="flex-wrap">
            <TabsTrigger value="mcp">{t('library.config.dialogs.edit.page.mcp')}</TabsTrigger>
            <TabsTrigger value="skills">{t('library.config.agent.section.tools.tab.skills')}</TabsTrigger>
            <TabsTrigger value="tools">{t('library.config.agent.section.tools.tab.tools')}</TabsTrigger>
            {agentId ? (
              <TabsTrigger value="channels">{t('library.config.dialogs.edit.page.channels')}</TabsTrigger>
            ) : null}
          </TabsList>
          <TabsContent value="mcp" className="mt-3 min-w-0">
            <McpCapabilityList
              selectedIds={mcps}
              onSelectedIdsChange={(ids) => updateSelection('mcps', ids)}
              emptyLabel={t('library.config.agent.section.tools.no_mcp_bound')}
              portalContainer={portalContainer}
              disabled={busy || isRefreshing}
            />
          </TabsContent>
          <TabsContent value="skills" className="mt-3 min-w-0">
            <SkillCatalogPicker
              mode="edit"
              skills={data.skills}
              loading={false}
              selectedIds={skills}
              onSelectedIdsChange={(ids) => updateSelection('skills', ids)}
              emptyLabel={t('library.config.agent.section.tools.no_skills_enabled')}
              portalContainer={portalContainer}
              disabled={busy || isRefreshing}
            />
          </TabsContent>
          <TabsContent value="tools" className="mt-3 min-w-0">
            <BuiltinToolsField
              agentType="pi-durable"
              disabledTools={disabledTools}
              onDisabledToolsChange={(ids) => updateSelection('disabledTools', ids)}
              hasKnowledgeScope={false}
            />
          </TabsContent>
          {agentId ? (
            <TabsContent value="channels" className="mt-3 min-w-0">
              <AgentChannels
                agentId={agentId}
                agentType="pi-durable"
                permissionMode={permissionMode}
                portalContainer={portalContainer}
              />
            </TabsContent>
          ) : null}
        </Tabs>
      </fieldset>
      {saveFailed && <Alert type="error" message={t('personal_assistant.shared_settings.save_error')} />}
      <Button
        size="sm"
        className="self-end"
        disabled={busy || isRefreshing || !Object.keys(patch).length}
        onClick={save}>
        {t('common.save')}
      </Button>
    </div>
  )
}

export function AssistantSettingsDialog({
  open,
  onOpenChange,
  agentId
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentId?: string
}) {
  const { t } = useTranslation()
  const [dialogContent, setDialogContent] = useState<HTMLDivElement | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await action()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    if (busyRef.current) return
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        ref={setDialogContent}
        size="lg"
        className="flex max-h-[calc(100dvh-2rem)] flex-col"
        guardDismiss={busy}
        showCloseButton={!busy}
        closeLabel={t('common.close')}>
        <DialogHeader>
          <DialogTitle>{t('personal_assistant.shared_settings.title')}</DialogTitle>
          <DialogDescription>{t('personal_assistant.shared_settings.scope')}</DialogDescription>
        </DialogHeader>
        <ScrollArea
          className="-m-1 min-h-0"
          viewportProps={{ className: 'overscroll-contain' }}
          contentProps={{ className: 'flex flex-col gap-4 p-1' }}>
          <SharedAssistantSettings busy={busy} run={run} portalContainer={dialogContent} agentId={agentId} />
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
