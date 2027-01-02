import { CircleHelp, ArrowUpRight } from 'lucide-react'
import type React from 'react'
import type { FC } from 'react'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  ControlRow,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import CopyButton from '@renderer/components/CopyButton'
import { useAssistants } from '@renderer/hooks/useAssistant'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { cn } from '@renderer/utils/style'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { SELECTION_ACTION_RUNNER, type SelectionActionRunner } from '@shared/data/preference/preferenceTypes'
import type { CustomSelectionAction } from '@shared/types/selection'

import { SelectionAgentPicker, SelectionWorkspacePicker } from './selectionAgentPickers'

const SelectionActionIconPicker = lazy(() => import('./SelectionActionIconPicker'))

interface SelectionActionUserModalProps {
  isModalOpen: boolean
  editingAction: CustomSelectionAction | null
  onOk: (data: CustomSelectionAction) => void
  onCancel: () => void
}

const SelectionActionUserModal: FC<SelectionActionUserModalProps> = ({
  isModalOpen,
  editingAction,
  onOk,
  onCancel
}) => {
  const { t } = useTranslation()
  const { assistants: userPredefinedAssistants } = useAssistants()
  const { defaultModel } = useDefaultModel()
  const assistantOptions = userPredefinedAssistants
  const firstAssistantId = assistantOptions[0]?.id

  const [formData, setFormData] = useState<Partial<CustomSelectionAction>>({})
  const [errors, setErrors] = useState<Partial<Record<keyof CustomSelectionAction, string>>>({})
  const runner = formData.runner ?? SELECTION_ACTION_RUNNER.DEFAULT

  useEffect(() => {
    if (isModalOpen) {
      // 如果是编辑模式，使用现有数据；否则使用空数据
      setFormData(
        editingAction || {
          name: '',
          prompt: '',
          icon: '',
          assistantId: '',
          runner: SELECTION_ACTION_RUNNER.DEFAULT
        }
      )
      setErrors({})
    }
  }, [isModalOpen, editingAction])

  const validateForm = (): boolean => {
    const newErrors: Partial<Record<keyof CustomSelectionAction, string>> = {}

    if (!formData.name?.trim()) {
      newErrors.name = t('selection.settings.user_modal.name.hint')
    }

    if (runner === SELECTION_ACTION_RUNNER.AGENT && !formData.agentId) {
      newErrors.agentId = t('selection.settings.user_modal.agent.hint')
    }

    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }

  // A dice roll that is still loading must land before the form is saved. It is tracked only while
  // pending: once it resolves, its icon is already in the form and later choices win.
  // Confirm must build the action from the fields the user can still see: the roll can keep it waiting,
  // and the form may change under it while it waits.
  const formDataRef = useRef(formData)
  useLayoutEffect(() => {
    formDataRef.current = formData
  }, [formData])
  const pendingRollRef = useRef<Promise<string | null> | null>(null)
  const submitTokenRef = useRef(0)
  const submittingRef = useRef(false)

  // Each open editor is its own session: a roll or submit started in one never reaches the next.
  const [editorSession, setEditorSession] = useState(0)
  const invalidatePendingSubmit = () => {
    submitTokenRef.current += 1
    submittingRef.current = false
    pendingRollRef.current = null
  }

  useEffect(() => {
    invalidatePendingSubmit()
    if (isModalOpen) setEditorSession((session) => session + 1)
  }, [isModalOpen, editingAction])

  const handleCancel = () => {
    invalidatePendingSubmit()
    onCancel()
  }

  const handleOk = async () => {
    if (submittingRef.current || !validateForm()) {
      return
    }
    const pendingRoll = pendingRollRef.current
    let rolledIcon: string | null = null
    if (pendingRoll) {
      const token = submitTokenRef.current
      submittingRef.current = true
      rolledIcon = await pendingRoll.catch(() => null)
      if (token !== submitTokenRef.current) return
      submittingRef.current = false
    }
    // 构建完整的 ActionItem
    const latest = formDataRef.current
    const actionItem: CustomSelectionAction = {
      id: editingAction?.id || `user-${Date.now()}`,
      name: latest.name || 'USER',
      enabled: editingAction?.enabled || false,
      isBuiltIn: false,
      icon: rolledIcon ?? latest.icon,
      prompt: latest.prompt,
      runner,
      assistantId: latest.assistantId,
      agentId: latest.agentId,
      agentWorkspace: latest.agentWorkspace
    }

    onOk(actionItem)
  }

  const handleInputChange = (field: keyof CustomSelectionAction, value: string) => {
    setFormData((prev) => ({ ...prev, [field]: value }))
    // Clear error when user starts typing
    if (errors[field]) {
      setErrors((prev) => ({ ...prev, [field]: undefined }))
    }
  }

  return (
    <Dialog open={isModalOpen} onOpenChange={(next) => !next && handleCancel()}>
      <DialogContent
        aria-describedby={undefined}
        closeOnOverlayClick={false}
        className="max-h-[calc(100vh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-130">
        <DialogHeader>
          <DialogTitle>
            {editingAction
              ? t('selection.settings.user_modal.title.edit')
              : t('selection.settings.user_modal.title.add')}
          </DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 w-full min-w-0 flex-col gap-4 overflow-y-auto pr-1">
          <ModalSection>
            <div className="flex flex-row">
              <div className="w-[70%] flex-auto pr-4">
                <ModalSectionTitle>
                  <ModalSectionTitleLabel>{t('selection.settings.user_modal.name.label')}</ModalSectionTitleLabel>
                </ModalSectionTitle>
                <Input
                  autoFocus
                  placeholder={t('selection.settings.user_modal.name.hint')}
                  value={formData.name || ''}
                  onChange={(e) => handleInputChange('name', e.target.value)}
                  maxLength={16}
                  aria-invalid={!!errors.name}
                />
                {errors.name && <ErrorText>{errors.name}</ErrorText>}
              </div>
              <div>
                <ModalSectionTitle>
                  <ModalSectionTitleLabel>{t('selection.settings.user_modal.icon.label')}</ModalSectionTitleLabel>
                  <Tooltip content={t('selection.settings.user_modal.icon.tooltip')}>
                    <QuestionIcon size={14} />
                  </Tooltip>
                  <Spacer />
                  <a
                    href="https://lucide.dev/icons/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-link">
                    {t('selection.settings.user_modal.icon.view_all')}
                    <ArrowUpRight size={12} />
                  </a>
                </ModalSectionTitle>
                <Suspense fallback={<div aria-busy="true" className="h-9 w-full rounded-md border border-border" />}>
                  <SelectionActionIconPicker
                    key={editorSession}
                    value={formData.icon || ''}
                    onChange={(icon) => handleInputChange('icon', icon)}
                    onRoll={(roll) => {
                      pendingRollRef.current = roll
                      const clear = () => {
                        if (pendingRollRef.current === roll) pendingRollRef.current = null
                      }
                      roll.then(clear, clear)
                    }}
                  />
                </Suspense>
              </div>
            </div>
          </ModalSection>
          <ModalSection>
            <div className="flex">
              <div className="flex-auto pr-4">
                <ModalSectionTitle>
                  <ModalSectionTitleLabel>{t('selection.settings.user_modal.model.label')}</ModalSectionTitleLabel>
                  <Tooltip content={t('selection.settings.user_modal.model.tooltip')}>
                    <QuestionIcon size={14} />
                  </Tooltip>
                </ModalSectionTitle>
              </div>
              <RadioGroup
                value={runner}
                onValueChange={(value) => {
                  setFormData((prev) => ({ ...prev, runner: value as SelectionActionRunner }))
                  if (value === SELECTION_ACTION_RUNNER.ASSISTANT && !formData.assistantId) {
                    handleInputChange('assistantId', firstAssistantId ?? '')
                  }
                }}
                className="flex flex-row gap-4">
                <ControlRow control={<RadioGroupItem value={SELECTION_ACTION_RUNNER.DEFAULT} />}>
                  {t('selection.settings.user_modal.model.default')}
                </ControlRow>
                <ControlRow control={<RadioGroupItem value={SELECTION_ACTION_RUNNER.ASSISTANT} />}>
                  {t('selection.settings.user_modal.model.assistant')}
                </ControlRow>
                <ControlRow control={<RadioGroupItem value={SELECTION_ACTION_RUNNER.AGENT} />}>
                  {t('selection.settings.user_modal.model.agent')}
                </ControlRow>
              </RadioGroup>
            </div>
          </ModalSection>

          {runner === SELECTION_ACTION_RUNNER.ASSISTANT && (
            <ModalSection>
              <ModalSectionTitle>
                <ModalSectionTitleLabel>{t('selection.settings.user_modal.assistant.label')}</ModalSectionTitleLabel>
              </ModalSectionTitle>
              <Select value={formData.assistantId} onValueChange={(value) => handleInputChange('assistantId', value)}>
                <SelectTrigger
                  className={cn(
                    'w-full min-w-0 overflow-hidden',
                    '*:data-[slot=select-value]:min-w-0',
                    '*:data-[slot=select-value]:flex-1',
                    '*:data-[slot=select-value]:overflow-hidden'
                  )}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="w-(--radix-select-trigger-width) max-w-(--radix-select-trigger-width)">
                  {assistantOptions.map((a) => (
                    <SelectItem
                      key={a.id}
                      value={a.id}
                      className="overflow-hidden [&>span:last-child]:min-w-0 [&>span:last-child]:flex-1 [&>span:last-child]:overflow-hidden">
                      <AssistantItem>
                        <ModelAvatar model={defaultModel} size={18} className="shrink-0" />
                        <AssistantName title={a.name}>{a.name}</AssistantName>
                        {firstAssistantId === a.id && (
                          <CurrentTag isCurrent={true}>
                            {t('selection.settings.user_modal.assistant.default')}
                          </CurrentTag>
                        )}
                      </AssistantItem>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </ModalSection>
          )}
          {runner === SELECTION_ACTION_RUNNER.AGENT && (
            <>
              <ModalSection>
                <ModalSectionTitle>
                  <ModalSectionTitleLabel>{t('selection.settings.user_modal.agent.label')}</ModalSectionTitleLabel>
                </ModalSectionTitle>
                <SelectionAgentPicker
                  value={formData.agentId || null}
                  onChange={(agentId) => handleInputChange('agentId', agentId ?? '')}
                  invalid={!!errors.agentId}
                />
                {errors.agentId && <ErrorText>{errors.agentId}</ErrorText>}
              </ModalSection>
              <ModalSection>
                <ModalSectionTitle>
                  <ModalSectionTitleLabel>{t('selection.settings.user_modal.workspace.label')}</ModalSectionTitleLabel>
                </ModalSectionTitle>
                <SelectionWorkspacePicker
                  value={formData.agentWorkspace ?? { type: AGENT_WORKSPACE_TYPE.SYSTEM }}
                  onChange={(agentWorkspace) => setFormData((prev) => ({ ...prev, agentWorkspace }))}
                />
              </ModalSection>
              <ModalSection>
                <Alert type="info" message={t('selection.settings.user_modal.agent.notice')} />
              </ModalSection>
            </>
          )}
          <ModalSection>
            <ModalSectionTitle>
              <ModalSectionTitleLabel>{t('selection.settings.user_modal.prompt.label')}</ModalSectionTitleLabel>
              <Tooltip content={t('selection.settings.user_modal.prompt.tooltip')}>
                <QuestionIcon size={14} />
              </Tooltip>
              <Spacer />
              <div className="flex items-center gap-1 text-xs text-muted-foreground select-text">
                {t('selection.settings.user_modal.prompt.placeholder_text')} {'{{text}}'}
                <CopyButton
                  tooltip={t('selection.settings.user_modal.prompt.copy_placeholder')}
                  textToCopy="{{text}}"
                />
              </div>
            </ModalSectionTitle>
            <Textarea.Input
              placeholder={t('selection.settings.user_modal.prompt.placeholder')}
              value={formData.prompt || ''}
              onChange={(e) => handleInputChange('prompt', e.target.value)}
              rows={4}
              className="max-h-40 resize-none overflow-y-auto"
            />
          </ModalSection>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={handleCancel}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleOk}>{t('common.confirm')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const ModalSection = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('mt-4 flex flex-col', className)} {...props} />
)

const ModalSectionTitle = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('mb-2 flex items-center gap-1', className)} {...props} />
)

const ModalSectionTitleLabel = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('text-sm text-foreground', className)} {...props} />
)

const QuestionIcon = ({ className, ...props }: React.ComponentPropsWithoutRef<typeof CircleHelp>) => (
  <CircleHelp className={cn('cursor-pointer text-muted-foreground', className)} {...props} />
)

const ErrorText = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('text-xs text-destructive', className)} {...props} />
)

const Spacer = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex-1', className)} {...props} />
)

const AssistantItem = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div
    className={cn('flex h-7 w-full max-w-full min-w-0 flex-row items-center gap-2 overflow-hidden', className)}
    {...props}
  />
)

const AssistantName = ({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) => (
  <span className={cn('min-w-0 flex-1 truncate text-left', className)} {...props} />
)

const CurrentTag = ({
  isCurrent,
  className,
  ...props
}: React.ComponentPropsWithoutRef<'span'> & { isCurrent: boolean }) => (
  <span
    className={cn(
      'shrink-0 rounded px-1 py-0.5 text-xs',
      isCurrent ? 'text-primary' : 'text-foreground-tertiary',
      className
    )}
    {...props}
  />
)

export default SelectionActionUserModal
