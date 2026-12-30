import { CircleAlert, LoaderCircle, RefreshCw } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { trimComposerDraftBoundaryBlankLines } from '@renderer/components/composer/composerDraft'
import type { ComposerSerializedDraft } from '@renderer/components/composer/tokens'
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useWindowInitData } from '@renderer/hooks/useWindowInitData'
import { ipcApi } from '@renderer/ipc'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { formatErrorMessage } from '@renderer/utils/error'
import { expandSelectionPrompt, parseSelectionActions } from '@renderer/utils/selectionAction'
import { cn } from '@renderer/utils/style'
import { isAgentAssistantMissingError } from '@shared/ipc/errors/ai'
import { type AgentSelectionAction, isAgentSelectionAction, type SelectionActionSession } from '@shared/types/selection'

import { SelectionAgentComposeBar } from './components/SelectionAgentComposeBar'
import { SelectionAgentConversation } from './components/SelectionAgentConversation'
import { SelectionAgentHeader } from './components/SelectionAgentHeader'
import {
  createSelectionAgentSession,
  getSelectionAgentTarget,
  isSelectionWorkspaceUnavailableError,
  type SelectionAgentTarget
} from './selectionAgentSession'
import { useSelectionAgentSummary } from './useSelectionAgentSummary'
import { useSelectionAgentWindowRules } from './useSelectionAgentWindowRules'

const logger = loggerService.withContext('SelectionAgentWindow')

/** The shell's 2px margin on each side, which the reported compose height must include. */
const SHELL_MARGIN = 4

interface StartFailure {
  /** Null when Cherry Assistant is simply missing, which is a choice to offer rather than an error. */
  message: string | null
  /** Adding Cherry Assistant back lets the same start succeed. */
  assistantMissing: boolean
}

type Stage =
  | { kind: 'compose'; sending: boolean; failure: StartFailure | null }
  | { kind: 'starting' }
  | { kind: 'failed'; failure: StartFailure }
  | { kind: 'conversation'; sessionId: string; firstMessage: ComposerSerializedDraft }

/** Pulls each open's payload; a fresh `sessionId` remounts the content so no state leaks between opens. */
const SelectionAgentWindow: FC = () => {
  const action = useWindowInitData<SelectionActionSession>()
  if (!action || !isAgentSelectionAction(action)) return null
  // Composer surfaces need a quick panel context, which ConversationShell provides in other windows.
  return (
    <QuickPanelProvider key={action.sessionId}>
      <SelectionAgentContent action={action} />
    </QuickPanelProvider>
  )
}

const SelectionAgentContent: FC<{ action: AgentSelectionAction }> = ({ action }) => {
  const { t } = useTranslation()
  const [isAutoPin] = usePreference('feature.selection.auto_pin')
  const [initialOpacity] = usePreference('feature.selection.action_window_opacity')
  const [actionItems] = usePreference('feature.selection.action_items')
  const [isPinned, setIsPinned] = useState(isAutoPin)
  const [opacity, setOpacity] = useState(initialOpacity)
  const [stage, setStage] = useState<Stage>(() =>
    action.isBuiltIn ? { kind: 'compose', sending: false, failure: null } : { kind: 'starting' }
  )
  const [composeText, setComposeText] = useState('')
  const shellRef = useRef<HTMLDivElement>(null)
  const selectedText = action.selectedText ?? ''
  const actionName = action.isBuiltIn ? t(action.name) : action.name
  // The binding is changed in the selection settings while this window stays open, so follow it there.
  const target = useMemo(() => {
    const current = parseSelectionActions(actionItems ?? []).find((item) => item.id === action.id)
    return getSelectionAgentTarget(current && isAgentSelectionAction(current) ? current : action)
  }, [action, actionItems])
  const { agent: boundAgent } = useAgent(action.isBuiltIn ? null : target.agentId)
  const agentName = boundAgent?.name ?? actionName

  useEffect(() => {
    void ipcApi.request('selection.pin_action_window', isAutoPin)
    // Pinning follows the preference once per open; the header toggle owns it afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    document.title = `${actionName} - ${t('selection.name')}`
  }, [actionName, t])

  /** Resolves to a user-facing failure when the session could not be created. */
  const start = useCallback(
    async (
      target: SelectionAgentTarget,
      firstMessage: ComposerSerializedDraft,
      { addAssistant }: { addAssistant: boolean }
    ): Promise<StartFailure | null> => {
      let assistantMissing = addAssistant
      try {
        if (addAssistant) await ipcApi.request('ai.agent.assistant.add_back', { createSession: false })
        assistantMissing = false
        const sessionId = await createSelectionAgentSession(target)
        setStage({ kind: 'conversation', sessionId, firstMessage })
        return null
      } catch (error) {
        if (isAgentAssistantMissingError(error)) {
          return { message: null, assistantMissing: true }
        }
        logger.error('Failed to create the selection agent session', error as Error)
        const message = isSelectionWorkspaceUnavailableError(error)
          ? t('selection.agent.workspace_unavailable_hint')
          : formatErrorMessage(error)
        return { message, assistantMissing }
      }
    },
    [t]
  )

  // An agent-bound custom action has no compose bar: it sends its expanded prompt right away.
  const startCustomAction = ({ addAssistant }: { addAssistant: boolean }) => {
    if (action.isBuiltIn) return
    setStage({ kind: 'starting' })
    const text = expandSelectionPrompt(action.prompt, selectedText)
    void start(target, { text, tokens: [] }, { addAssistant }).then(
      (failure) => failure && setStage({ kind: 'failed', failure })
    )
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => startCustomAction({ addAssistant: false }), [])

  const handleComposeSend = useCallback(
    async (draft: ComposerSerializedDraft, { addAssistant }: { addAssistant: boolean }) => {
      const normalized = trimComposerDraftBoundaryBlankLines(draft)
      if (!normalized.text.trim()) return
      setStage({ kind: 'compose', sending: true, failure: null })
      const failure = await start(target, normalized, { addAssistant })
      if (failure) setStage({ kind: 'compose', sending: false, failure })
    },
    [start, target]
  )

  const lastFailure = stage.kind === 'compose' || stage.kind === 'failed' ? stage.failure : null
  // The settings can bind another agent while the offer is shown, and that agent does not need Cherry Assistant.
  const failure = lastFailure?.assistantMissing && target.agentId ? null : lastFailure
  const assistantMissing = failure?.assistantMissing ?? false

  // The conversation applies its own rules, since only it knows the turn and the composer draft.
  useSelectionAgentWindowRules(
    stage.kind === 'conversation'
      ? null
      : {
          idle: stage.kind === 'failed' || (stage.kind === 'compose' && !stage.sending && !composeText.trim()),
          collapsible: stage.kind === 'starting',
          pinned: isPinned
        }
  )
  useSelectionAgentSummary(
    stage.kind === 'starting' || stage.kind === 'failed'
      ? {
          agentName,
          agentAvatar: getAgentAvatarFromConfiguration(boundAgent?.configuration, undefined, boundAgent?.id),
          status: stage.kind,
          steps: 0
        }
      : null
  )

  const isCompose = stage.kind === 'compose'
  useLayoutEffect(() => {
    const shell = shellRef.current
    if (!isCompose || !shell) return
    // The window fits the compose bar; observing reports the current size too, which fits the first frame.
    const observer = new ResizeObserver(() => {
      void ipcApi.request('selection.resize_agent_window', {
        mode: 'compose',
        height: shell.offsetHeight + SHELL_MARGIN
      })
    })
    observer.observe(shell)
    return () => observer.disconnect()
  }, [isCompose])

  // Driven by the rendered stage, so a session that resolves after a pooled window moved on to the next open
  // never resizes that open's window.
  const isConversation = stage.kind === 'conversation'
  useLayoutEffect(() => {
    if (isConversation) void ipcApi.request('selection.resize_agent_window', { mode: 'conversation' })
  }, [isConversation])

  const retryButton = (
    <Button
      type="button"
      variant={assistantMissing ? 'emphasis' : 'outline'}
      size="sm"
      className="shrink-0"
      onClick={() => startCustomAction({ addAssistant: assistantMissing })}>
      {!assistantMissing && <RefreshCw className="size-3.5" />}
      {assistantMissing ? t('agent.builtin.cherry_assistant.add_back.send') : t('common.retry')}
    </Button>
  )

  const togglePin = () => {
    setIsPinned(!isPinned)
    void ipcApi.request('selection.pin_action_window', !isPinned)
  }

  return (
    <div
      ref={shellRef}
      data-ui="selection.agent"
      className={cn(
        'm-0.5 flex w-[calc(100%-4px)] flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-[0_0_2px_var(--border)]',
        // #root is a stretching flex row; the compose shell must keep its content height so main can fit the window to it.
        isCompose ? 'self-start' : 'h-[calc(100%-4px)]'
      )}
      style={{ opacity: opacity / 100 }}>
      {stage.kind === 'compose' && (
        <SelectionAgentComposeBar
          selectedText={selectedText}
          programName={action.programName}
          target={target}
          text={composeText}
          onTextChange={setComposeText}
          sending={stage.sending}
          error={failure?.message ?? null}
          assistantMissing={assistantMissing}
          onSend={(draft, options) => void handleComposeSend(draft, options)}
        />
      )}
      {stage.kind === 'conversation' && (
        <SelectionAgentConversation
          sessionId={stage.sessionId}
          firstMessage={stage.firstMessage}
          isPinned={isPinned}
          onTogglePin={togglePin}
          opacity={opacity}
          onOpacityChange={setOpacity}
        />
      )}
      {(stage.kind === 'starting' || stage.kind === 'failed') && (
        <div className="flex h-full flex-col">
          <SelectionAgentHeader
            avatar={
              boundAgent ? (
                <AssistantAvatarImage
                  src={boundAgent.avatarSrc}
                  alt=""
                  size={22}
                  className="rounded-sm object-cover"
                  fallback={getAgentAvatarFromConfiguration(boundAgent.configuration, undefined, boundAgent.id)}
                />
              ) : undefined
            }
            title={boundAgent?.name ?? actionName}
            subtitle={boundAgent ? actionName : undefined}
            isPinned={isPinned}
            onTogglePin={togglePin}
            opacity={opacity}
            onOpacityChange={setOpacity}
          />
          <div className="px-4 pt-1 pb-3 text-sm">
            {stage.kind === 'starting' ? (
              <div role="status" className="flex items-center gap-2 text-muted-foreground">
                <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" />
                {t('selection.agent.starting', { name: agentName })}
              </div>
            ) : stage.failure.message === null ? (
              <div role="status" className="flex items-center gap-3 text-muted-foreground">
                <span className="min-w-0 flex-1">
                  {assistantMissing && t('agent.builtin.cherry_assistant.add_back.title')}
                </span>
                {retryButton}
              </div>
            ) : (
              <div
                role="alert"
                className="flex flex-col gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2.5 text-error-subtle-foreground">
                <div className="flex items-center gap-1.5 font-medium">
                  <CircleAlert className="size-3.5 shrink-0" />
                  {t('selection.agent.start_failed', { name: agentName })}
                </div>
                {failure && <div>{failure.message}</div>}
                <div>{retryButton}</div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export default SelectionAgentWindow
