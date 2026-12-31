import { Bot, ChevronDown, CircleSlash } from 'lucide-react'
import { type ComponentType, type FC, type ReactNode, useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Combobox,
  ControlRow,
  DateTimePicker,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
  ItemDescription,
  RadioGroup,
  RadioGroupItem,
  RowFlex,
  ScrollArea,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea
} from '@cherrystudio/ui'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import PromptEditorField from '@renderer/components/PromptEditorField'
import { PromptPolishActions } from '@renderer/components/resourceCatalog/dialogs/components/PromptPolishActions'
import type { AgentSelectorSingleIdProps } from '@renderer/components/resourceCatalog/selectors'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { WorkspaceSelector } from '@renderer/components/resourceCatalog/WorkspaceSelector'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useChannels } from '@renderer/hooks/agent/useChannels'
import { cn } from '@renderer/utils/style'
import type { AgentChannelEntity } from '@shared/data/api/schemas/agentChannels'
import type { AgentType, TaskGuard } from '@shared/data/api/schemas/agents'
import { getSessionWorkingDirectory, type AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { ScheduledTaskEntity } from '@shared/data/types/agent'
import type { AgentTaskForm, AgentTaskPatch } from '@shared/ipc/schemas/ai'

import {
  DEFAULT_SCHEDULE,
  formatTimes,
  formStateToTrigger,
  getWeekdayLabel,
  parseScheduleDate,
  parseTimes,
  preserveCompatibleTriggerMetadata,
  scheduleForKind,
  scheduleInputsEqual,
  type ScheduleFormState,
  type ScheduleKind,
  stringArraysEqual,
  type TaskDraftSnapshot,
  taskToDraftSnapshot,
  triggersEqual
} from './scheduleForm'

const SCHEDULE_HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'))
const SCHEDULE_MINUTES = Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, '0'))

const TASK_PROMPT_GENERATION_SYSTEM_PROMPT = [
  'Write a concise execution prompt for a scheduled Agent task based on the supplied task name.',
  'Describe the concrete work the Agent should perform each time the schedule runs.',
  'Include the expected result or delivery outcome when it can be inferred.',
  'Do not create a persona, role profile, background, greeting, or initialization script.',
  'Keep the output in the same language as the task name.',
  'Return only the task prompt with no explanation, wrapper, or code fence.'
].join('\n')

const TASK_PROMPT_POLISH_SYSTEM_PROMPT = [
  'Improve the supplied scheduled task prompt without changing its intent.',
  'Make the recurring action, required inputs, constraints, and expected result concrete and concise.',
  'Do not turn the task into a persona, role profile, background, greeting, or initialization script.',
  'Keep the output in the same language as the input.',
  'Preserve Markdown, code, URLs, and every placeholder token verbatim, including tokens shaped like {{name}} and ${name}; keep duplicate occurrences.',
  'Return only the polished task prompt with no explanation, wrapper, or code fence.'
].join('\n')

/** `type` lets the form state the empty-context fallback of runtimes that cannot fork. */
export type AgentInfo = { id: string; name: string; type?: AgentType }
export type ChannelInfo = {
  id: string
  agentId?: string | null
  name: string
  isActive?: boolean
  hasActiveChatIds?: boolean
}

export function toChannelInfo(channel: AgentChannelEntity): ChannelInfo {
  // Config keys are snake_case in the channel config schemas; only some channel
  // types carry allowed_channel_ids, hence the narrow local view of the union.
  const config = channel.config as { allowed_chat_ids?: string[]; allowed_channel_ids?: string[] } | undefined
  return {
    id: channel.id,
    agentId: channel.agentId ?? null,
    name: channel.name || channel.type,
    isActive: channel.isActive,
    hasActiveChatIds:
      (config?.allowed_chat_ids?.length ?? 0) > 0 ||
      (config?.allowed_channel_ids?.length ?? 0) > 0 ||
      (channel.activeChatIds?.length ?? 0) > 0
  }
}

export const TaskTimeSelect: FC<{
  value: string
  disabled?: boolean
  onChange: (value: string) => void
}> = ({ value, disabled, onChange }) => {
  const { t } = useTranslation()
  // An empty preset means the user cleared every hour; render no selection so the
  // UI agrees with the empty form value (which blocks saving until repopulated).
  // A non-empty value that fails to parse is unexpected, so fall back to the
  // default selection rather than rendering a blank, uneditable control.
  const { hours, minute } =
    parseTimes(value) ?? (value === '' ? { hours: [], minute: '00' } : { hours: ['09'], minute: '00' })

  // The minute is encoded inside the comma-joined value, so clearing the last
  // hour would otherwise discard it (formatTimes([], '30') === ''). Track the
  // last committed minute in state so re-picking an hour after clearing every
  // selection keeps the minute the user did not edit (e.g. 18:30 -> clear 18 ->
  // pick 20 yields 20:30, not 20:00). While no hour is selected the minute
  // stays a local preview only: the form value remains '' and saving is blocked.
  // Seed the retained minute from the mounted value: lastValue starts equal to
  // value, so the update block below never runs on the first render and a
  // fresh/remounted selector loading a non-zero-minute schedule would otherwise
  // fall back to 00 once every hour is cleared.
  const [rememberedMinute, setRememberedMinute] = useState(() => {
    const parsed = parseTimes(value)
    return parsed && parsed.hours.length > 0 ? parsed.minute : '00'
  })
  const [lastValue, setLastValue] = useState(value)
  if (value !== lastValue) {
    setLastValue(value)
    const parsed = parseTimes(value)
    if (parsed && parsed.hours.length > 0) setRememberedMinute(parsed.minute)
  }
  const displayMinute = hours.length > 0 ? minute : rememberedMinute

  return (
    <RowFlex role="group" aria-label={t('agent.tasks.schedule.time')} className="items-center gap-2">
      <Combobox
        multiple
        searchable={false}
        width={160}
        aria-label={t('agent.tasks.schedule.hours')}
        placeholder={t('agent.tasks.schedule.hours')}
        disabled={disabled}
        options={SCHEDULE_HOURS.map((hour) => ({ value: hour, label: hour }))}
        value={hours}
        renderValue={(selectedHours) => {
          const values = Array.isArray(selectedHours) ? selectedHours : []
          return (
            <span className={cn('min-w-0 flex-1 truncate text-left', values.length === 0 && 'text-muted-foreground')}>
              {values.length > 0 ? values.join(', ') : t('agent.tasks.schedule.hours')}
            </span>
          )
        }}
        onChange={(next) => {
          if (Array.isArray(next)) onChange(formatTimes(next, displayMinute))
        }}
      />
      <InputGroupText aria-hidden="true">:</InputGroupText>
      <Select
        value={displayMinute}
        disabled={disabled}
        onValueChange={(nextMinute) => {
          if (hours.length === 0) {
            // No hour selected: the minute cannot live in the value string, so
            // keep it only as the preview for the next hour selection.
            setRememberedMinute(nextMinute)
            return
          }
          onChange(formatTimes(hours, nextMinute))
        }}>
        <SelectTrigger aria-label={t('agent.tasks.schedule.minute')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {SCHEDULE_MINUTES.map((option) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </RowFlex>
  )
}

function updatePositiveIntegerInput(value: string, onChange: (value: string) => void) {
  if (/^\d*$/.test(value)) onChange(value)
}

const TaskScheduleControls: FC<{
  value: ScheduleFormState
  disabled?: boolean
  invalid?: boolean
  onChange: (value: ScheduleFormState) => void
}> = ({ value, disabled, invalid, onChange }) => {
  const { t } = useTranslation()
  const id = useId()

  const updateKind = (kind: ScheduleKind) => {
    onChange(scheduleForKind(kind, value))
  }

  const updateValue = (nextValue: string) => onChange({ ...value, value: nextValue })

  const frequencyControl =
    value.kind === 'daily' || value.kind === 'weekdays' ? (
      <TaskTimeSelect value={value.value} disabled={disabled} onChange={updateValue} />
    ) : value.kind === 'weekly' ? (
      <>
        <Select
          value={value.weekday}
          disabled={disabled}
          onValueChange={(weekday) => {
            onChange({ ...value, weekday })
          }}>
          <SelectTrigger aria-label={t('agent.tasks.schedule.weekday')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {['1', '2', '3', '4', '5', '6', '0'].map((weekday) => (
                <SelectItem key={weekday} value={weekday}>
                  {getWeekdayLabel(weekday, t)}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <TaskTimeSelect value={value.value} disabled={disabled} onChange={updateValue} />
      </>
    ) : value.kind === 'interval' ? (
      <InputGroup className="w-40" data-disabled={disabled || undefined}>
        <InputGroupInput
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          value={value.value}
          placeholder={t('agent.tasks.intervalPlaceholder')}
          disabled={disabled}
          aria-label={t('agent.tasks.schedule.intervalMinutes')}
          aria-invalid={invalid || undefined}
          onChange={(event) => updateValue(event.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>{t('agent.tasks.intervalUnit')}</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
    ) : value.kind === 'once' ? (
      <DateTimePicker
        value={parseScheduleDate(value.value)}
        granularity="minute"
        format="yyyy-MM-dd HH:mm"
        placeholder={t('agent.tasks.oncePlaceholder')}
        disabled={disabled}
        labels={{
          hour: t('agent.tasks.schedule.hour'),
          minute: t('agent.tasks.schedule.minute')
        }}
        onChange={(date) => {
          if (date) updateValue(date.toISOString())
        }}
      />
    ) : value.kind === 'cron' ? (
      <Input
        className="w-72 max-w-full font-mono"
        value={value.value}
        placeholder={t('agent.tasks.schedule.cronPlaceholder')}
        disabled={disabled}
        aria-label={t('agent.tasks.schedule.cron')}
        aria-invalid={invalid || undefined}
        onChange={(event) => updateValue(event.target.value)}
      />
    ) : null

  return (
    <FieldGroup>
      <Field data-invalid={invalid || undefined}>
        <FieldLabel htmlFor={`${id}-kind`}>{t('agent.tasks.frequency.label')}</FieldLabel>
        <RowFlex className="flex-wrap items-center gap-3">
          <Select value={value.kind} disabled={disabled} onValueChange={(kind) => updateKind(kind as ScheduleKind)}>
            <SelectTrigger id={`${id}-kind`} aria-invalid={invalid || undefined}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="hourly">{t('agent.tasks.schedule.hourly')}</SelectItem>
                <SelectItem value="daily">{t('agent.tasks.schedule.daily')}</SelectItem>
                <SelectItem value="weekdays">{t('agent.tasks.schedule.weekdaysOnly')}</SelectItem>
                <SelectItem value="weekly">{t('agent.tasks.schedule.weekly')}</SelectItem>
                <SelectItem value="interval">{t('agent.tasks.schedule.interval')}</SelectItem>
                <SelectItem value="once">{t('agent.tasks.schedule.once')}</SelectItem>
                <SelectItem value="cron">{t('agent.tasks.schedule.cron')}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          {frequencyControl}
        </RowFlex>
        <FieldError>
          {invalid
            ? t(value.kind === 'cron' ? 'agent.tasks.schedule.invalidCron' : 'agent.tasks.schedule.invalid')
            : undefined}
        </FieldError>
      </Field>

      <Field>
        <FieldLabel htmlFor={`${id}-timeout`}>{t('agent.tasks.timeout.label')}</FieldLabel>
        <InputGroup data-disabled={disabled || undefined}>
          <InputGroupInput
            id={`${id}-timeout`}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            value={value.timeoutMinutes}
            placeholder={t('agent.tasks.timeout.placeholder')}
            disabled={disabled}
            onChange={(event) =>
              updatePositiveIntegerInput(event.target.value, (timeoutMinutes) => onChange({ ...value, timeoutMinutes }))
            }
          />
          <InputGroupAddon align="inline-end">
            <InputGroupText>{t('agent.tasks.intervalUnit')}</InputGroupText>
          </InputGroupAddon>
        </InputGroup>
      </Field>
    </FieldGroup>
  )
}

const TaskChannelSelector: FC<{
  channels: ChannelInfo[]
  channelIds: string[]
  onChange: (value: string[]) => void
  disabled?: boolean
}> = ({ channels, channelIds, onChange, disabled }) => {
  const { t } = useTranslation()

  if (channels.length === 0) return null

  const hasNoChatIds = channelIds.some((id) => !channels.find((channel) => channel.id === id)?.hasActiveChatIds)

  return (
    <Field>
      <FieldLabel>{t('agent.tasks.channels.label')}</FieldLabel>
      <Combobox
        multiple
        size="default"
        width="100%"
        value={channelIds}
        disabled={disabled}
        searchable={channels.length > 5}
        onChange={(nextValue) => {
          if (Array.isArray(nextValue)) onChange(nextValue)
        }}
        placeholder={t('agent.tasks.channels.placeholder')}
        searchPlaceholder={t('agent.tasks.channels.placeholder')}
        emptyText={t('common.no_results')}
        options={channels.map((channel) => ({
          value: channel.id,
          label: channel.name,
          isActive: channel.isActive
        }))}
        renderOption={(option) => (
          <span className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className={`inline-block h-1.5 w-1.5 rounded-full ${option.isActive ? 'bg-success' : 'bg-muted-foreground'}`}
            />
            <span className="truncate">{option.label}</span>
            <span className="sr-only">{t(option.isActive ? 'common.enabled' : 'common.disabled')}</span>
          </span>
        )}
      />
      {hasNoChatIds && <Alert type="warning" showIcon description={t('agent.tasks.channels.noActiveChatIds')} />}
    </Field>
  )
}

const NEW_CONVERSATION = '__new__'

/** The Agent's conversations a task can report to, including ones other tasks report to. */
const TaskConversationPicker: FC<{
  agentId: string | null
  value: string | null
  disabled?: boolean
  onChange: (session: AgentSessionEntity | null) => void
}> = ({ agentId, value, disabled, onChange }) => {
  const { t } = useTranslation()
  // Another Agent's conversations cannot be bound, so none show while the chosen Agent's load.
  const { data: sessions } = useQuery('/agent-sessions', {
    query: { agentId: agentId ?? '', limit: 200 },
    enabled: !!agentId,
    swrOptions: { keepPreviousData: false }
  })
  const items = sessions?.items ?? []
  const nameCounts = new Map<string, number>()
  for (const session of items) {
    const name = session.name || t('common.unnamed')
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }

  return (
    <Select
      value={value ?? NEW_CONVERSATION}
      disabled={disabled || !agentId}
      onValueChange={(next) =>
        onChange(next === NEW_CONVERSATION ? null : (items.find((session) => session.id === next) ?? null))
      }>
      <SelectTrigger className="w-full" aria-label={t('agent.tasks.runMode.conversation.label')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-h-[min(20rem,var(--radix-select-content-available-height))] w-(--radix-select-trigger-width) min-w-0">
        <SelectItem value={NEW_CONVERSATION}>{t('agent.tasks.runMode.conversation.new')}</SelectItem>
        {items.map((session) => (
          <SelectItem key={session.id} value={session.id} className="break-all whitespace-normal">
            {session.name || t('common.unnamed')}
            {(nameCounts.get(session.name || t('common.unnamed')) ?? 0) > 1 && getSessionWorkingDirectory(session) && (
              <span className="ml-2 text-muted-foreground">{getSessionWorkingDirectory(session)}</span>
            )}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

const TaskRunModeField: FC<{
  value: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
  /** The conversation picker shown while the existing session option is chosen. */
  conversationPicker: ReactNode
}> = ({ value, onChange, disabled, conversationPicker }) => {
  const { t } = useTranslation()
  const labelId = useId()
  const options = [
    {
      value: 'existing',
      label: t('agent.tasks.runMode.existing.label'),
      description: t('agent.tasks.runMode.existing.description')
    },
    { value: 'new', label: t('agent.tasks.runMode.new.label'), description: t('agent.tasks.runMode.new.description') }
  ] as const

  return (
    <Field>
      <FieldLabel id={labelId}>{t('agent.tasks.runMode.label')}</FieldLabel>
      <RadioGroup
        aria-labelledby={labelId}
        value={value ? 'existing' : 'new'}
        disabled={disabled}
        onValueChange={(next) => onChange(next === 'existing')}
        className="grid-cols-2 gap-2">
        {options.map((option) => (
          <ControlRow
            key={option.value}
            control={<RadioGroupItem value={option.value} size="sm" />}
            className={cn(
              'gap-2.5 rounded-lg border border-border px-3 py-2.5',
              'has-[[data-state=checked]]:border-foreground',
              disabled && 'opacity-60'
            )}>
            <span className="min-w-0">
              <span className="block font-medium">{option.label}</span>
              <span className="block text-xs text-muted-foreground">{option.description}</span>
            </span>
          </ControlRow>
        ))}
      </RadioGroup>
      {value && conversationPicker}
      <FieldDescription>{t('agent.tasks.runMode.hint')}</FieldDescription>
    </Field>
  )
}

const GUARD_TYPES: TaskGuard['type'][] = ['always', 'file_changed', 'command']

const guardToFormValue = (guard: TaskGuard) =>
  guard.type === 'file_changed' ? guard.path : guard.type === 'command' ? guard.command : ''

/**
 * A path or command typed for one guard type must never be reinterpreted as another type (a file path
 * becoming an auto-approved command). Switching type clears the value; returning to the saved
 * guard's own type restores that saved value.
 */
export const guardValueForTypeChange = (initialGuard: TaskGuard | undefined, nextType: TaskGuard['type']) =>
  initialGuard && initialGuard.type === nextType ? guardToFormValue(initialGuard) : ''

const formToGuard = (type: TaskGuard['type'], value: string): TaskGuard => {
  const trimmed = value.trim()
  if (type === 'file_changed') return { type, path: trimmed }
  if (type === 'command') return { type, command: trimmed }
  return { type: 'always' }
}

/**
 * The guard to send in an update, or `undefined` when the visible guard fields still match the opening
 * values. Compared by what the form shows (type and path/command), not the stored object: that carries
 * server-owned fields (a file guard's `workspaceRoot`) the form cannot rebuild, and a stale editor must
 * not send them back over a newer stored guard.
 */
export const guardUpdateFromForm = (
  initialGuard: TaskGuard | null,
  type: TaskGuard['type'],
  value: string
): TaskGuard | undefined => {
  const guard = formToGuard(type, value)
  // A task stored before guards existed has no record; the default ('always') is what it runs as.
  const openingGuard = initialGuard ?? ({ type: 'always' } as TaskGuard)
  const unchanged =
    guard.type === openingGuard.type && guardToFormValue(guard) === guardToFormValue(openingGuard).trim()
  return unchanged ? undefined : guard
}

const TaskGuardField: FC<{
  type: TaskGuard['type']
  value: string
  invalid?: boolean
  disabled?: boolean
  onTypeChange: (type: TaskGuard['type']) => void
  onValueChange: (value: string) => void
}> = ({ type, value, invalid, disabled, onTypeChange, onValueChange }) => {
  const { t } = useTranslation()

  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor="task-form-guard">{t('agent.tasks.guard.label')}</FieldLabel>
      <ItemDescription>{t('agent.tasks.guard.description')}</ItemDescription>
      <Select value={type} disabled={disabled} onValueChange={(next) => onTypeChange(next as TaskGuard['type'])}>
        <SelectTrigger id="task-form-guard">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {GUARD_TYPES.map((guardType) => (
              <SelectItem key={guardType} value={guardType}>
                {t(
                  {
                    always: 'agent.tasks.guard.type.always',
                    file_changed: 'agent.tasks.guard.type.file_changed',
                    command: 'agent.tasks.guard.type.command'
                  }[guardType]
                )}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {type === 'file_changed' && (
        <Input
          value={value}
          disabled={disabled}
          aria-label={t('agent.tasks.guard.label')}
          aria-invalid={invalid || undefined}
          placeholder={t('agent.tasks.guard.placeholder.file_changed')}
          onChange={(event) => onValueChange(event.target.value)}
        />
      )}
      {type === 'command' && (
        // Multiline: a single-line input strips CR/LF, which would join separate lines of an accepted command.
        <Textarea.Input
          className="min-h-16 resize-y font-mono text-sm"
          rows={3}
          value={value}
          disabled={disabled}
          aria-label={t('agent.tasks.guard.label')}
          // Textarea.Input derives aria-invalid from hasError and overrides a passed aria-invalid.
          hasError={invalid}
          placeholder={t('agent.tasks.guard.placeholder.command')}
          onValueChange={onValueChange}
        />
      )}
      <FieldError>{invalid ? t('agent.tasks.guard.validation') : undefined}</FieldError>
    </Field>
  )
}

export type TaskFormDialogProps = {
  agentNotice?: ReactNode
  agentSelector?: ComponentType<AgentSelectorSingleIdProps>
  open: boolean
  agents: AgentInfo[]
  onOpenChange: (open: boolean) => void
  /** Keeps the owning Agent fixed to `agents[0]`, e.g. when opened from that Agent's settings. */
  agentLocked?: boolean
  /** Extra content below the fields, such as run history. */
  children?: ReactNode
  /** Actions at the start of the footer, such as Delete and Run now. */
  footerStart?: ReactNode
} & (
  | {
      task: ScheduledTaskEntity
      onUpdate: (request: AgentTaskPatch) => Promise<boolean>
      onCreate?: never
    }
  | {
      task?: undefined
      onCreate: (agentId: string, request: AgentTaskForm) => Promise<boolean>
      onUpdate?: never
    }
)

export const TaskFormDialog: FC<TaskFormDialogProps> = (props) => {
  const { open, task, agents, onOpenChange, agentLocked = false, agentSelector: AgentSelector } = props
  const { t } = useTranslation()
  const { channels: rawChannels, error: channelsError, isLoading: channelsLoading } = useChannels()
  const channelsReady = !channelsLoading && !channelsError
  const isEditing = task !== undefined
  const [agentId, setAgentId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [schedule, setSchedule] = useState<ScheduleFormState>(DEFAULT_SCHEDULE)
  const [channelIds, setChannelIds] = useState<string[]>([])
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const [reuseSession, setReuseSession] = useState(false)
  const [guardType, setGuardType] = useState<TaskGuard['type']>('always')
  const [guardValue, setGuardValue] = useState('')
  const [reuseSessionId, setReuseSessionId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [promptPreviewKey, setPromptPreviewKey] = useState(0)
  const [polishing, setPolishing] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [initialAgentId, setInitialAgentId] = useState<string | null>(null)
  const [wasOpen, setWasOpen] = useState(false)
  const [initialDraft, setInitialDraft] = useState<TaskDraftSnapshot | null>(null)
  const { data: workspaces, refetch: refetchWorkspaces } = useQuery('/agent-workspaces')
  useDataChange('/agent-workspaces', () => void refetchWorkspaces())

  // Filled in while rendering, not in an effect: the prompt field picks preview or edit from its first value.
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      const draft = task ? taskToDraftSnapshot(task) : null
      setInitialDraft(draft)
      const defaultAgentId = task?.agentId ?? (agents.length === 1 ? agents[0].id : null)
      setInitialAgentId(defaultAgentId)
      setAgentId(defaultAgentId)
      setName(draft?.name ?? '')
      setPrompt(draft?.prompt ?? '')
      setSchedule(draft?.schedule ?? DEFAULT_SCHEDULE)
      setChannelIds(draft?.channelIds ?? [])
      setWorkspaceId(draft?.workspaceId ?? null)
      setReuseSession(draft?.reuseSession ?? false)
      const draftGuard = (draft?.guard ?? null) as TaskGuard | null
      setGuardType(draftGuard?.type ?? 'always')
      setGuardValue(draftGuard ? guardToFormValue(draftGuard) : '')
      setReuseSessionId(draft?.reuseSessionId ?? null)
      setSaving(false)
      setSubmitted(false)
      setConfirmDiscard(false)
      setPromptPreviewKey((key) => key + 1)
    }
  }

  const availableChannels = useMemo(
    () => (agentId ? rawChannels.map(toChannelInfo).filter((channel) => channel.agentId === agentId) : []),
    [agentId, rawChannels]
  )

  useEffect(() => {
    // Never prune against an unloaded channel list or before the owning Agent is set (the dialog can
    // mount open): every draft binding would be dropped and the next save would clear subscriptions.
    if (!channelsReady || !agentId) return
    setChannelIds((current) =>
      current.filter((channelId) => availableChannels.some((channel) => channel.id === channelId))
    )
  }, [agentId, availableChannels, channelsReady])

  const boundToConversation = reuseSession && reuseSessionId !== null
  const isSystemWorkspace = workspaceId === null
  const selectedAgent = agents.find((agent) => agent.id === agentId)
  const selectedWorkspace =
    !isSystemWorkspace && workspaceId ? workspaces?.find((workspace) => workspace.id === workspaceId) : undefined
  const workspaceLabel = isSystemWorkspace
    ? t('agent.session.workspace_selector.no_project')
    : (selectedWorkspace?.name ?? workspaceId)
  const trigger = useMemo(() => formStateToTrigger(schedule), [schedule])
  const unchangedExistingSchedule =
    props.task !== undefined &&
    scheduleInputsEqual(schedule, initialDraft?.schedule ?? taskToDraftSnapshot(props.task).schedule)
  const resolvedTrigger = trigger ?? (unchangedExistingSchedule ? props.task?.trigger : null)
  const hasDraft =
    agentId !== initialAgentId ||
    name !== (initialDraft?.name ?? '') ||
    prompt !== (initialDraft?.prompt ?? '') ||
    !scheduleInputsEqual(schedule, initialDraft?.schedule ?? DEFAULT_SCHEDULE) ||
    schedule.timeoutMinutes !== (initialDraft?.schedule ?? DEFAULT_SCHEDULE).timeoutMinutes ||
    !stringArraysEqual(channelIds, initialDraft?.channelIds ?? []) ||
    workspaceId !== (initialDraft?.workspaceId ?? null) ||
    reuseSession !== (initialDraft?.reuseSession ?? false) ||
    reuseSessionId !== (initialDraft?.reuseSessionId ?? null) ||
    polishing
  const requestClose = () => {
    if (saving) return
    if (hasDraft) setConfirmDiscard(true)
    else onOpenChange(false)
  }

  const guardInvalid = guardType !== 'always' && !guardValue.trim()

  const handleSave = useCallback(async () => {
    setSubmitted(true)
    if (!agentId || !name.trim() || !prompt.trim() || !resolvedTrigger || guardInvalid) return

    setSaving(true)
    try {
      const timeout = Number(schedule.timeoutMinutes)
      const workspace =
        workspaceId === null
          ? ({ type: AGENT_WORKSPACE_TYPE.SYSTEM } as const)
          : ({ type: AGENT_WORKSPACE_TYPE.USER, workspaceId } as const)
      const timeoutMinutes = Number.isInteger(timeout) && timeout > 0 ? timeout : null
      const guard = formToGuard(guardType, guardValue)

      let saved: boolean
      if (props.task) {
        const baseline = initialDraft ?? taskToDraftSnapshot(props.task)
        const updates: AgentTaskPatch = {}

        if (name !== baseline.name) updates.name = name.trim()
        if (prompt !== baseline.prompt) updates.prompt = prompt.trim()
        if (schedule.timeoutMinutes !== baseline.schedule.timeoutMinutes) {
          updates.timeoutMinutes = timeoutMinutes
        }
        if (workspaceId !== baseline.workspaceId) updates.workspace = workspace
        if (reuseSession !== baseline.reuseSession) updates.reuseSession = reuseSession
        if (reuseSession && reuseSessionId !== baseline.reuseSessionId) updates.reuseSessionId = reuseSessionId
        const guardUpdate = guardUpdateFromForm(baseline.guard ?? null, guardType, guardValue)
        if (guardUpdate) updates.guard = guardUpdate
        if (!stringArraysEqual(channelIds, baseline.channelIds)) updates.channelIds = channelIds
        if (!scheduleInputsEqual(schedule, baseline.schedule)) {
          const nextTrigger = preserveCompatibleTriggerMetadata(props.task.trigger, resolvedTrigger)
          if (!triggersEqual(nextTrigger, props.task.trigger)) updates.trigger = nextTrigger
        }

        saved = Object.keys(updates).length === 0 || (await props.onUpdate(updates))
      } else {
        saved = await props.onCreate(agentId, {
          name: name.trim(),
          prompt: prompt.trim(),
          trigger: resolvedTrigger,
          workspace,
          timeoutMinutes,
          reuseSession,
          guard,
          ...(reuseSession && reuseSessionId ? { reuseSessionId } : {}),
          channelIds: channelIds.length > 0 ? channelIds : undefined
        })
      }
      if (saved) onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }, [
    agentId,
    channelIds,
    guardInvalid,
    guardType,
    guardValue,
    name,
    onOpenChange,
    prompt,
    props,
    reuseSession,
    reuseSessionId,
    schedule,
    resolvedTrigger,
    workspaceId
  ])

  const agentTrigger = (
    <Button
      type="button"
      variant="outline"
      disabled={saving || isEditing || agentLocked || !AgentSelector}
      aria-label={t('agent.channels.bindAgent')}
      aria-invalid={(submitted && !agentId) || undefined}
      aria-busy={saving || undefined}>
      <Bot size={14} />
      <span>{selectedAgent?.name ?? t('agent.channels.selectAgent')}</span>
      <ChevronDown size={14} />
    </Button>
  )

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && requestClose()}>
      <DialogContent size="xl" guardDismiss={saving || hasDraft} className="flex max-h-[calc(100dvh-2rem)] flex-col">
        <DialogHeader>
          <DialogTitle>
            {t(isEditing ? 'settings.scheduledTasks.editTitle' : 'settings.scheduledTasks.createTitle')}
          </DialogTitle>
          <DialogDescription>
            {t(isEditing ? 'settings.scheduledTasks.editDescription' : 'settings.scheduledTasks.createDescription')}
          </DialogDescription>
        </DialogHeader>
        {props.agentNotice}
        <ScrollArea contentProps={{ className: 'p-1 pr-3' }} className="-m-1 max-h-[70dvh] min-h-0">
          <FieldGroup className="gap-4">
            <Field data-invalid={(submitted && !name.trim()) || undefined}>
              <FieldLabel required htmlFor="task-form-name">
                {t('agent.tasks.name.label')}
              </FieldLabel>
              <Input
                autoFocus
                id="task-form-name"
                value={name}
                disabled={saving}
                required
                placeholder={t('agent.tasks.name.placeholder')}
                aria-invalid={(submitted && !name.trim()) || undefined}
                onChange={(event) => setName(event.target.value)}
              />
              <FieldError>
                {submitted && !name.trim() ? t('settings.scheduledTasks.validation.name') : undefined}
              </FieldError>
            </Field>

            <FieldGroup data-task-input-context>
              <PromptEditorField
                label={<FieldLabel required>{t('agent.tasks.prompt.label')}</FieldLabel>}
                value={prompt}
                onChange={setPrompt}
                placeholder={t('agent.tasks.prompt.placeholder')}
                error={submitted && !prompt.trim() ? t('settings.scheduledTasks.validation.prompt') : undefined}
                resetPreviewKey={promptPreviewKey}
                minHeight="100px"
                disabled={polishing}
                actions={
                  <PromptPolishActions
                    value={prompt}
                    fallbackSource={name}
                    emptyValueSystemPrompt={TASK_PROMPT_GENERATION_SYSTEM_PROMPT}
                    existingValueSystemPrompt={TASK_PROMPT_POLISH_SYSTEM_PROMPT}
                    disabled={saving}
                    onChange={(value) => {
                      setPrompt(value)
                      setPromptPreviewKey((key) => key + 1)
                    }}
                    onRunningChange={setPolishing}
                  />
                }
              />
              <RowFlex className="flex-wrap items-center gap-2">
                {AgentSelector && !isEditing && !agentLocked ? (
                  <AgentSelector
                    value={agentId}
                    onChange={(nextAgentId) => {
                      setAgentId(nextAgentId)
                      setChannelIds([])
                      setReuseSessionId(null)
                    }}
                    align="start"
                    mountStrategy="lazy-keep"
                    trigger={agentTrigger}
                  />
                ) : (
                  agentTrigger
                )}
                <WorkspaceSelector
                  value={workspaceId}
                  onChange={(nextWorkspaceId) => {
                    setWorkspaceId(nextWorkspaceId)
                    // A chosen conversation works in its own workspace, so another workspace leaves it.
                    setReuseSessionId(null)
                  }}
                  disabled={saving || boundToConversation}
                  align="start"
                  trigger={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={saving || boundToConversation}
                      aria-label={t('agent.session.display.workdir')}>
                      {isSystemWorkspace ? (
                        <CircleSlash size={14} />
                      ) : (
                        <WorkspaceIcon icon={selectedWorkspace?.icon} size={14} />
                      )}
                      <span>{workspaceLabel}</span>
                      <ChevronDown size={14} />
                    </Button>
                  }
                />
              </RowFlex>
              <FieldError>
                {submitted && !agentId ? t('settings.scheduledTasks.validation.agent') : undefined}
              </FieldError>
            </FieldGroup>

            <TaskScheduleControls
              value={schedule}
              disabled={saving}
              invalid={submitted && !resolvedTrigger}
              onChange={setSchedule}
            />

            <TaskGuardField
              type={guardType}
              value={guardValue}
              invalid={submitted && guardInvalid}
              disabled={saving}
              onTypeChange={(nextType) => {
                // A path or command carried across a type change was never typed as that kind of
                // guard: drop it, and only restore the original value when returning to its own type.
                setGuardType(nextType)
                setGuardValue(guardValueForTypeChange(initialDraftRef.current?.guard, nextType))
              }}
              onValueChange={setGuardValue}
            />

            <TaskRunModeField
              value={reuseSession}
              disabled={saving}
              onChange={setReuseSession}
              conversationPicker={
                <TaskConversationPicker
                  agentId={agentId}
                  value={reuseSessionId}
                  disabled={saving}
                  onChange={(session) => {
                    setReuseSessionId(session?.id ?? null)
                    // The run works where the chosen conversation works.
                    if (session) {
                      setWorkspaceId(session.workspace.type === AGENT_WORKSPACE_TYPE.USER ? session.workspaceId : null)
                    }
                  }}
                />
              }
            />

            <TaskChannelSelector
              channels={availableChannels}
              channelIds={channelIds}
              disabled={saving}
              onChange={setChannelIds}
            />
            {props.children}
          </FieldGroup>
        </ScrollArea>
        <DialogFooter className="-mx-5 -mb-5 border-t border-border-subtle px-5 py-3.5">
          {props.footerStart}
          <Button type="button" variant="outline" disabled={saving} onClick={requestClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="emphasis"
            disabled={saving}
            loading={saving}
            aria-busy={saving}
            onClick={handleSave}>
            {t('agent.tasks.save')}
          </Button>
        </DialogFooter>
        {confirmDiscard && (
          <DiscardChangesDialog
            onCancel={() => setConfirmDiscard(false)}
            onDiscard={() => {
              setConfirmDiscard(false)
              onOpenChange(false)
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
