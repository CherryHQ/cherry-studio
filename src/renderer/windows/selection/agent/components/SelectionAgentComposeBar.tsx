import { Bot, CircleSlash, TextQuote, X } from 'lucide-react'
import type { Dispatch, FC, ReactNode, SetStateAction } from 'react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import ComposerSurface, { type ComposerSurfaceActions } from '@renderer/components/composer/ComposerSurface'
import { ComposerToolRuntimeProvider } from '@renderer/components/composer/ComposerToolRuntime'
import {
  QUOTE_TOOLTIP_BODY_CLASS_NAME,
  QUOTE_TOOLTIP_CONTENT_CLASS_NAME
} from '@renderer/components/composer/quoteToken'
import type { ComposerDraftToken, ComposerSerializedDraft } from '@renderer/components/composer/tokens'
import { createQuoteToken } from '@renderer/components/composer/variants/shared/composerQuote'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useSelectionAgents } from '@renderer/hooks/useSelectionAgents'
import { ClaudeCodeDownloadStatus } from '@renderer/pages/agents/ClaudeCodeDownloadStatus'
import { useClaudeCodeBinary } from '@renderer/pages/agents/useClaudeCodeBinary'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { resolveSendShortcut } from '@renderer/utils/input'
import { isMac } from '@renderer/utils/platform'
import { getSelectionAgentIssue, SELECTION_AGENT_ISSUE_HINT_KEYS } from '@renderer/utils/selectionAction'
import { cn } from '@renderer/utils/style'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import type { SelectionAgentTarget } from '../selectionAgentSession'
import { SelectionAgentCloseButton } from './SelectionAgentHeader'

const UNMANAGED_TOKEN_KINDS = [] as const
// The bar mounts no composer tools, so nothing calls these.
const NO_TOOL_ACTIONS = { addNewTopic: () => undefined, onTextChange: () => undefined }
const SELECTION_SETTINGS_PATH = '/settings/selection-assistant'

/** Puts the quote ahead of the instruction, as if it were the first token in the editor. */
function prependQuoteToken(draft: ComposerSerializedDraft, quote: ComposerDraftToken): ComposerSerializedDraft {
  const prefix = `${quote.promptText ?? ''}\n`
  return {
    text: prefix + draft.text,
    tokens: [
      { ...quote, index: 0, textOffset: 0 },
      ...draft.tokens.map((token) => ({
        ...token,
        index: token.index + 1,
        textOffset: token.textOffset + prefix.length
      }))
    ]
  }
}

interface SelectionAgentComposeBarProps {
  selectedText: string
  programName?: string
  /** Where the instruction goes, as bound in the selection settings. */
  target: SelectionAgentTarget
  /** The instruction typed so far, owned by the window because it decides whether closing loses anything. */
  text: string
  onTextChange: Dispatch<SetStateAction<string>>
  sending: boolean
  /** A send failure shown under the input, e.g. a workspace that no longer exists. */
  error: string | null
  /** The send failed because no Cherry Assistant is active. */
  assistantMissing: boolean
  onSend: (draft: ComposerSerializedDraft, options: { addAssistant: boolean }) => void
}

/** The compose bar shown before the session exists: the quoted selection, an instruction, and where to run it. */
export const SelectionAgentComposeBar: FC<SelectionAgentComposeBarProps> = ({
  selectedText,
  programName,
  target,
  text,
  onTextChange,
  sending,
  error,
  assistantMissing,
  onSend
}) => {
  const { t } = useTranslation()
  const [fontSize] = usePreference('chat.message.font_size')
  const [renderInputMessageAsMarkdown] = usePreference('chat.message.render_as_markdown')
  const [enableSpellCheck] = usePreference('app.spell_check.enabled')
  const [storedSendShortcut] = usePreference('chat.input.send_message_shortcut')
  const [hasQuote, setHasQuote] = useState(Boolean(selectedText))
  const composerRef = useRef<ComposerSurfaceActions | null>(null)
  const addBackRef = useRef<HTMLButtonElement>(null)
  const handleActionsChange = useCallback((actions: ComposerSurfaceActions) => {
    const isFirst = !composerRef.current
    composerRef.current = actions
    if (isFirst) actions.focus('end')
  }, [])

  const agents = useSelectionAgents([target.agentId])
  const agent = target.agentId
    ? agents?.find((candidate) => candidate.id === target.agentId)
    : agents?.find((candidate) => candidate.configuration?.builtin_role === BUILTIN_AGENT_ROLE.ASSISTANT)
  // A missing Cherry Assistant can be added back from here, so only a bound agent can be unavailable.
  const needsAssistant = !target.agentId && (agents ? !agent : assistantMissing)
  const issue = !agents || needsAssistant ? null : getSelectionAgentIssue(agent)
  const binary = useClaudeCodeBinary(agent?.type === 'claude-code')
  const { data: workspaces, refetch: refetchWorkspaces } = useQuery('/agent-workspaces')
  useDataChange('/agent-workspaces', () => void refetchWorkspaces())
  const workspaceId = target.workspace.type === AGENT_WORKSPACE_TYPE.USER ? target.workspace.workspaceId : null
  const workspace = workspaceId ? workspaces?.find((candidate) => candidate.id === workspaceId) : undefined
  const workspaceUnavailable = Boolean(workspaceId && workspaces && !workspace)

  const withQuote = (draft: ComposerSerializedDraft) =>
    hasQuote ? prependQuoteToken(draft, createQuoteToken(selectedText, t('selection.action.builtin.quote'))) : draft
  const handleAddBackAndSend = () => {
    const draft = composerRef.current?.getDraft()
    if (draft) onSend(withQuote(draft), { addAssistant: true })
  }
  const handleSendDraft = (draft: ComposerSerializedDraft) => {
    if (!needsAssistant) return onSend(withQuote(draft), { addAssistant: false })
    // Enter alone is no consent to add the agent. The composer keeps focus until this event is over.
    setTimeout(() => addBackRef.current?.focus())
  }
  const selectionLines = selectedText.trim().split('\n').length
  const selectionSize =
    selectionLines > 1
      ? t('selection.agent.line_count', { lines: selectionLines })
      : t('selection.agent.char_count', { length: selectedText.length })

  const blockedReason = issue
    ? t(SELECTION_AGENT_ISSUE_HINT_KEYS[issue])
    : workspaceUnavailable
      ? t('selection.agent.workspace_unavailable_hint')
      : undefined
  const sendDisabled = sending || binary.blocked || Boolean(blockedReason)

  const controls = (
    <div className="flex min-w-0 items-center gap-1">
      <SelectionTargetLabel
        icon={
          agent ? (
            <span
              aria-hidden="true"
              className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-sm bg-muted text-[11px] leading-none">
              <AssistantAvatarImage
                src={agent.avatarSrc}
                alt=""
                size={18}
                className="rounded-sm object-cover"
                fallback={getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id)}
              />
            </span>
          ) : (
            <Bot className="size-3.5 text-muted-foreground" />
          )
        }
        label={
          needsAssistant ? t('agent.builtin.cherry_assistant.add_back.title') : (agent?.name ?? t('chat.default.name'))
        }
        muted={needsAssistant}
        unavailable={Boolean(issue)}
      />
      <SelectionTargetLabel
        icon={
          workspaceId === null ? (
            <CircleSlash className="size-3.5 text-muted-foreground" />
          ) : (
            <WorkspaceIcon icon={workspace?.icon} size={14} className="text-muted-foreground" />
          )
        }
        label={
          workspaceId === null
            ? t('agent.session.workspace_selector.no_project')
            : workspaceUnavailable
              ? t('selection.agent.workspace_unavailable')
              : (workspace?.name ?? '')
        }
        unavailable={workspaceUnavailable}
      />
    </div>
  )

  return (
    <ComposerToolRuntimeProvider actions={NO_TOOL_ACTIONS}>
      <div className="flex flex-col pb-1">
        <div
          className={cn(
            'flex h-11 items-center gap-2.5 pr-2 [-webkit-app-region:drag]',
            isMac ? 'pl-[78px]' : 'pl-3.5'
          )}>
          <div className="min-w-0 flex-1">
            {hasQuote && <SelectionQuote text={selectedText} onRemove={() => setHasQuote(false)} />}
          </div>
          {hasQuote && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {[programName, selectionSize].filter(Boolean).join(' · ')}
            </span>
          )}
          {!isMac && (
            <div className="[-webkit-app-region:no-drag]">
              <SelectionAgentCloseButton />
            </div>
          )}
        </div>
        {binary.blocked && (
          <ClaudeCodeDownloadStatus status={binary.status} onRetry={binary.retry} onCancel={binary.cancel} />
        )}
        <ComposerSurface
          markdownLivePreview={renderInputMessageAsMarkdown}
          text={text}
          onTextChange={onTextChange}
          tokens={[]}
          draftTokens={[]}
          managedTokenKinds={UNMANAGED_TOKEN_KINDS}
          onTokensChange={() => undefined}
          placeholder={t('selection.agent.compose_placeholder')}
          sendMessageShortcut={resolveSendShortcut(storedSendShortcut)}
          sendDisabled={sendDisabled}
          sendBlockedReason={blockedReason}
          isLoading={false}
          onSendDraft={handleSendDraft}
          onPause={() => undefined}
          supportedExts={[]}
          setFiles={() => undefined}
          filesCount={0}
          isExpanded={false}
          onExpandedChange={() => undefined}
          quickPanelEnabled={false}
          enableDragDrop={false}
          enableSpellCheck={enableSpellCheck}
          // The instruction is the bar's main content, so it reads a step above chat text.
          fontSize={fontSize + 4}
          narrowMode={false}
          embedded
          onActionsChange={handleActionsChange}
          renderLeftControls={() => controls}
          sendAccessory={
            !needsAssistant && <span className="text-xs text-muted-foreground">{t('selection.agent.saved_hint')}</span>
          }
          renderPrimaryAction={
            needsAssistant
              ? () => (
                  <Button
                    ref={addBackRef}
                    type="button"
                    variant="emphasis"
                    size="sm"
                    loading={sending}
                    disabled={sendDisabled}
                    // The Enter that moved focus here may still be held down.
                    onKeyDown={(event) => event.repeat && event.preventDefault()}
                    onClick={handleAddBackAndSend}>
                    {t('agent.builtin.cherry_assistant.add_back.send')}
                  </Button>
                )
              : undefined
          }
        />
        {error ? (
          <div className="px-4 pb-3 text-xs text-error">{error}</div>
        ) : (
          blockedReason && <div className="px-4 pb-3 text-xs text-warning">{blockedReason}</div>
        )}
      </div>
    </ComposerToolRuntimeProvider>
  )
}

interface SelectionTargetLabelProps {
  icon: ReactNode
  label: string
  muted?: boolean
  unavailable: boolean
}

/** Shows where the instruction goes; a click opens the selection settings, where it is changed. */
const SelectionTargetLabel: FC<SelectionTargetLabelProps> = ({ icon, label, muted, unavailable }) => {
  const { t } = useTranslation()
  return (
    <Tooltip content={t('selection.agent.change_in_settings')} delay={300} asChild>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={cn(
          'px-2 font-normal shadow-none',
          muted ? 'min-w-0 text-muted-foreground' : 'max-w-48',
          unavailable && 'text-warning hover:text-warning'
        )}
        onClick={() => openSettingsTab(SELECTION_SETTINGS_PATH)}>
        {icon}
        <span className="truncate">{label}</span>
      </Button>
    </Tooltip>
  )
}

interface SelectionQuoteProps {
  text: string
  onRemove: () => void
}

/** The selection on one line behind the composer's quote icon; hover shows it whole and reveals the remove button. */
const SelectionQuote: FC<SelectionQuoteProps> = ({ text, onRemove }) => {
  const { t } = useTranslation()
  return (
    // Fits its content so the rest of the title row stays a drag handle.
    <div className="group/quote flex w-fit max-w-full min-w-0 items-center gap-1 [-webkit-app-region:no-drag]">
      <NormalTooltip
        content={<div className={QUOTE_TOOLTIP_BODY_CLASS_NAME}>{text}</div>}
        side="bottom"
        sideOffset={6}
        delayDuration={300}
        showArrow={false}
        contentProps={{ className: QUOTE_TOOLTIP_CONTENT_CLASS_NAME }}
        triggerProps={{ tabIndex: 0, 'aria-label': t('selection.action.builtin.quote') }}>
        <div className="flex min-w-0 items-center gap-1.5 rounded-sm text-sm text-muted-foreground">
          <TextQuote className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{text.replace(/\s+/g, ' ').trim()}</span>
        </div>
      </NormalTooltip>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t('common.delete')}
        onClick={onRemove}
        className="size-5 shrink-0 rounded-full text-muted-foreground opacity-0 shadow-none group-hover/quote:opacity-100 focus-visible:opacity-100">
        <X className="size-3" />
      </Button>
    </div>
  )
}
