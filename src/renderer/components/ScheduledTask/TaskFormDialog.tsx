import dayjs from 'dayjs'
import { Bot, ChevronDown, CircleSlash, Plus, X } from 'lucide-react'
import {
  type ComponentType,
  type FC,
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState
} from 'react'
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
  RadioGroup,
  RadioGroupItem,
  RowFlex,
  ScrollArea,
  SegmentedControl,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem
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
import { getLocaleFirstDayOfWeek } from '@renderer/utils/time'
import type { AgentChannelEntity } from '@shared/data/api/schemas/agentChannels'
import type { AgentType } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { type TimeTrigger, triggersEqual } from '@shared/data/api/schemas/jobs'
import type { ScheduledTaskEntity } from '@shared/data/types/agent'
import type { AgentTaskForm, AgentTaskPatch } from '@shared/ipc/schemas/ai'

import {
  DEFAULT_SCHEDULE,
  formStateToTrigger,
  getDayPreset,
  getScheduleErrors,
  getUpcomingRuns,
  getWeekdayLabel,
  isScheduleRuleValid,
  newRuleId,
  nextTimeRule,
  parseScheduleDate,
  preserveCompatibleTriggerMetadata,
  scheduleInputsEqual,
  type ScheduleFormState,
  type ScheduleMode,
  type ScheduleRule,
  stringArraysEqual,
  type TaskDraftSnapshot,
  taskToDraftSnapshot,
  WEEKDAY_VALUES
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

function updatePositiveIntegerInput(value: string, onChange: (value: string) => void) {
  if (/^\d*$/.test(value)) onChange(value)
}

const SCHEDULE_ERROR_KEYS = {
  invalid: 'agent.tasks.schedule.invalid',
  invalidCron: 'agent.tasks.schedule.invalidCron',
  noDays: 'agent.tasks.schedule.noDays'
} as const

const DAY_PRESET_KEYS = {
  none: 'agent.tasks.schedule.noDaysSelected',
  daily: 'agent.tasks.schedule.daily',
  weekdays: 'agent.tasks.schedule.weekdaysOnly',
  weekend: 'agent.tasks.schedule.weekend'
} as const

const TaskScheduleRules: FC<{
  rules: ScheduleRule[]
  disabled?: boolean
  invalid?: boolean
  onChange: (rules: ScheduleRule[]) => void
}> = ({ rules, disabled, invalid, onChange }) => {
  const { t, i18n } = useTranslation()
  const firstDay = getLocaleFirstDayOfWeek(i18n.language)
  const dayOrder = WEEKDAY_VALUES.map((_, index) => String((firstDay + index) % 7))
  const update = (next: ScheduleRule) => onChange(rules.map((rule) => (rule.id === next.id ? next : rule)))
  const dayPreset = (days: string[]) => {
    const preset = getDayPreset(days)
    return preset ? t(DAY_PRESET_KEYS[preset]) : null
  }

  return (
    <>
      <div className="grid grid-cols-[auto_auto_minmax(4rem,auto)_auto] items-center justify-start gap-x-3 gap-y-2">
        {rules.map((rule) => (
          <Fragment key={rule.id}>
            {rule.type === 'time' ? (
              <>
                <RowFlex role="group" aria-label={t('agent.tasks.schedule.time')} className="items-center gap-1">
                  <Select value={rule.hour} disabled={disabled} onValueChange={(hour) => update({ ...rule, hour })}>
                    <SelectTrigger aria-label={t('agent.tasks.schedule.hour')} className="w-18">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {SCHEDULE_HOURS.map((hour) => (
                          <SelectItem key={hour} value={hour}>
                            {hour}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  <span aria-hidden="true" className="text-muted-foreground">
                    :
                  </span>
                  <Select
                    value={rule.minute}
                    disabled={disabled}
                    onValueChange={(minute) => update({ ...rule, minute })}>
                    <SelectTrigger aria-label={t('agent.tasks.schedule.minute')} className="w-18">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {SCHEDULE_MINUTES.map((minute) => (
                          <SelectItem key={minute} value={minute}>
                            {minute}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </RowFlex>
                <ToggleGroup
                  type="multiple"
                  variant="pills"
                  size="sm"
                  value={rule.days}
                  disabled={disabled}
                  aria-label={t('agent.tasks.schedule.weekday')}
                  onValueChange={(days) =>
                    update({ ...rule, days: WEEKDAY_VALUES.filter((day) => days.includes(day)) })
                  }>
                  {dayOrder.map((day) => (
                    <ToggleGroupItem key={day} value={day} aria-label={getWeekdayLabel(day, t)} className="w-8 px-0">
                      {dayjs().day(Number(day)).format('dd')}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <span className={cn('text-xs', rule.days.length === 0 ? 'text-destructive' : 'text-muted-foreground')}>
                  {/* Presets only: for any other set the pills already show the chosen days. */}
                  {dayPreset(rule.days)}
                </span>
              </>
            ) : (
              <>
                <Input
                  className="col-span-2 w-full font-mono"
                  value={rule.expr}
                  placeholder={t('agent.tasks.schedule.cronPlaceholder')}
                  disabled={disabled}
                  aria-label={t('agent.tasks.schedule.cron')}
                  aria-invalid={(invalid && !isScheduleRuleValid(rule)) || undefined}
                  onChange={(event) => update({ ...rule, expr: event.target.value })}
                />
                <span className="text-muted-foreground text-xs">{t('agent.tasks.schedule.cronLabel')}</span>
              </>
            )}
            {rules.length > 1 ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={t('agent.tasks.schedule.removeRule')}
                onClick={() => onChange(rules.filter((item) => item.id !== rule.id))}>
                <X size={14} />
              </Button>
            ) : (
              <span />
            )}
          </Fragment>
        ))}
      </div>
      <RowFlex className="flex-wrap items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={disabled}
          onClick={() => onChange([...rules, nextTimeRule(rules)])}>
          <Plus size={14} />
          {t('agent.tasks.schedule.addTime')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={disabled}
          onClick={() => onChange([...rules, { id: newRuleId(), type: 'cron', expr: '' }])}>
          <Plus size={14} />
          {t('agent.tasks.schedule.cron')}
        </Button>
      </RowFlex>
    </>
  )
}

const TaskScheduleControls: FC<{
  value: ScheduleFormState
  /** The edited task's trigger, whose timezone and limit saving keeps. */
  savedTrigger?: TimeTrigger
  disabled?: boolean
  invalid?: boolean
  onChange: (value: ScheduleFormState) => void
}> = ({ value, savedTrigger, disabled, invalid, onChange }) => {
  const { t, i18n } = useTranslation()
  const id = useId()
  const errors = invalid ? getScheduleErrors(value) : []
  const upcomingRuns = useMemo(() => {
    if (value.mode !== 'times') return []
    const trigger = formStateToTrigger({ ...value, rules: value.rules.filter(isScheduleRuleValid) })
    return getUpcomingRuns(
      trigger && savedTrigger ? preserveCompatibleTriggerMetadata(savedTrigger, trigger) : trigger,
      3
    )
  }, [value, savedTrigger])
  const formatRun = (date: Date) =>
    date.toLocaleString(i18n.language, {
      month: 'short',
      day: 'numeric',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    })

  return (
    <FieldGroup>
      <Field data-invalid={invalid || undefined}>
        <RowFlex className="flex-wrap items-center gap-3">
          <FieldLabel id={`${id}-mode`}>{t('agent.tasks.frequency.label')}</FieldLabel>
          <SegmentedControl<ScheduleMode>
            size="sm"
            aria-labelledby={`${id}-mode`}
            value={value.mode}
            disabled={disabled}
            onValueChange={(mode) => onChange({ ...value, mode })}
            options={[
              { value: 'times', label: t('agent.tasks.schedule.times') },
              { value: 'hourly', label: t('agent.tasks.schedule.hourly') },
              { value: 'interval', label: t('agent.tasks.schedule.interval') },
              { value: 'once', label: t('agent.tasks.schedule.once') }
            ]}
          />
        </RowFlex>
        {value.mode === 'times' && (
          <>
            <TaskScheduleRules
              rules={value.rules}
              disabled={disabled}
              invalid={invalid}
              onChange={(rules) => onChange({ ...value, rules })}
            />
            {upcomingRuns.length > 0 && (
              <p className="text-muted-foreground text-xs">
                {t('agent.tasks.schedule.upcoming', { runs: upcomingRuns.map(formatRun).join(' · ') })}
              </p>
            )}
          </>
        )}
        {value.mode === 'hourly' && (
          <p className="text-muted-foreground text-xs">{t('agent.tasks.schedule.summary.hourly')}</p>
        )}
        {(value.mode === 'interval' || value.mode === 'once') && (
          <RowFlex className="items-center">
            {value.mode === 'interval' ? (
              <InputGroup className="w-40" data-disabled={disabled || undefined}>
                <InputGroupInput
                  type="number"
                  inputMode="numeric"
                  min={1}
                  step={1}
                  value={value.intervalMinutes}
                  placeholder={t('agent.tasks.intervalPlaceholder')}
                  disabled={disabled}
                  aria-label={t('agent.tasks.schedule.intervalMinutes')}
                  aria-invalid={invalid || undefined}
                  onChange={(event) => onChange({ ...value, intervalMinutes: event.target.value })}
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupText>{t('agent.tasks.intervalUnit')}</InputGroupText>
                </InputGroupAddon>
              </InputGroup>
            ) : (
              <DateTimePicker
                value={parseScheduleDate(value.onceAt)}
                granularity="minute"
                format="yyyy-MM-dd HH:mm"
                placeholder={t('agent.tasks.oncePlaceholder')}
                disabled={disabled}
                labels={{
                  hour: t('agent.tasks.schedule.hour'),
                  minute: t('agent.tasks.schedule.minute')
                }}
                onChange={(date) => {
                  if (date) onChange({ ...value, onceAt: date.toISOString() })
                }}
              />
            )}
          </RowFlex>
        )}
        <FieldError errors={errors.map((error) => ({ message: t(SCHEDULE_ERROR_KEYS[error]) }))} />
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
      <SelectContent className="max-h-[min(20rem,var(--radix-select-content-available-height))]">
        <SelectItem value={NEW_CONVERSATION}>{t('agent.tasks.runMode.conversation.new')}</SelectItem>
        {items.map((session) => (
          <SelectItem key={session.id} value={session.id}>
            {session.name || t('common.unnamed')}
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
              <span className="block text-muted-foreground text-xs">{option.description}</span>
            </span>
          </ControlRow>
        ))}
      </RadioGroup>
      {value && conversationPicker}
      <FieldDescription>{t('agent.tasks.runMode.hint')}</FieldDescription>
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
  const [reuseSessionId, setReuseSessionId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [promptPreviewKey, setPromptPreviewKey] = useState(0)
  const [polishing, setPolishing] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [initialAgentId, setInitialAgentId] = useState<string | null>(null)
  const wasOpenRef = useRef(false)
  const initialDraftRef = useRef<TaskDraftSnapshot | null>(null)
  const { data: workspaces, refetch: refetchWorkspaces } = useQuery('/agent-workspaces')
  useDataChange('/agent-workspaces', () => void refetchWorkspaces())

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const draft = task ? taskToDraftSnapshot(task) : null
      initialDraftRef.current = draft
      const defaultAgentId = task?.agentId ?? (agents.length === 1 ? agents[0].id : null)
      setInitialAgentId(defaultAgentId)
      setAgentId(defaultAgentId)
      setName(draft?.name ?? '')
      setPrompt(draft?.prompt ?? '')
      setSchedule(draft?.schedule ?? DEFAULT_SCHEDULE)
      setChannelIds(draft?.channelIds ?? [])
      setWorkspaceId(draft?.workspaceId ?? null)
      setReuseSession(draft?.reuseSession ?? false)
      setReuseSessionId(draft?.reuseSessionId ?? null)
      setSaving(false)
      setSubmitted(false)
      setConfirmDiscard(false)
      setPromptPreviewKey((key) => key + 1)
    }
    wasOpenRef.current = open
  }, [agents, open, task])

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
    scheduleInputsEqual(schedule, initialDraftRef.current?.schedule ?? taskToDraftSnapshot(props.task).schedule)
  const resolvedTrigger = trigger ?? (unchangedExistingSchedule ? props.task?.trigger : null)
  const initialDraft = initialDraftRef.current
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

  const handleSave = useCallback(async () => {
    setSubmitted(true)
    if (!agentId || !name.trim() || !prompt.trim() || !resolvedTrigger) return

    setSaving(true)
    try {
      const timeout = Number(schedule.timeoutMinutes)
      const workspace =
        workspaceId === null
          ? ({ type: AGENT_WORKSPACE_TYPE.SYSTEM } as const)
          : ({ type: AGENT_WORKSPACE_TYPE.USER, workspaceId } as const)
      const timeoutMinutes = Number.isInteger(timeout) && timeout > 0 ? timeout : null

      let saved: boolean
      if (props.task) {
        const initialDraft = initialDraftRef.current ?? taskToDraftSnapshot(props.task)
        const updates: AgentTaskPatch = {}

        if (name !== initialDraft.name) updates.name = name.trim()
        if (prompt !== initialDraft.prompt) updates.prompt = prompt.trim()
        if (schedule.timeoutMinutes !== initialDraft.schedule.timeoutMinutes) {
          updates.timeoutMinutes = timeoutMinutes
        }
        if (workspaceId !== initialDraft.workspaceId) updates.workspace = workspace
        if (reuseSession !== initialDraft.reuseSession) updates.reuseSession = reuseSession
        if (reuseSession && reuseSessionId !== initialDraft.reuseSessionId) updates.reuseSessionId = reuseSessionId
        if (!stringArraysEqual(channelIds, initialDraft.channelIds)) updates.channelIds = channelIds
        if (!scheduleInputsEqual(schedule, initialDraft.schedule)) {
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
        <ScrollArea contentProps={{ className: 'p-1 pr-3' }} className="-m-1 min-h-0 max-h-[70dvh]">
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
              savedTrigger={props.task?.trigger}
              disabled={saving}
              invalid={submitted && !resolvedTrigger}
              onChange={setSchedule}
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
