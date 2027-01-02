import { CirclePause } from 'lucide-react'
import {
  type ComponentType,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import type { QuickPanelInputAdapter } from '@renderer/components/QuickPanel'
import SendMessageButton from '@renderer/components/SendMessageButton'
import { useTabInputFocus } from '@renderer/hooks/tab'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { toast } from '@renderer/services/toast'
import { voiceTargetManager } from '@renderer/services/voice'
import {
  getComposerShortcutLabel,
  matchesComposerShortcut,
  resolveNewlineShortcut,
  resolveSendShortcut
} from '@renderer/utils/input'
import { cn } from '@renderer/utils/style'

import { useComposerLayerActive } from './ComposerContext'
import { ComposerFocusShortcut } from './ComposerFocusShortcut'
import { COMPOSER_INPUT_MAX_LENGTH } from './composerLimits'
import { ComposerPromptSuggestion } from './ComposerPromptSuggestion'
import { getComposerEditorMinHeight } from './composerSizing'
import { ComposerSurfaceFrame, ComposerTools, ComposerTextInput } from './ComposerSurfaceFrame'
import type { ComposerDeferredIntent, ComposerSurfaceActions, ComposerSurfaceProps } from './ComposerSurfaceRuntime'
import { matchesHistoryRecallShortcut, shouldHandleInputHistoryNavigation } from './inputHistoryNavigation'
import type { ComposerSerializedDraft, ComposerSerializedToken } from './tokens'

const COMPOSER_SIDE_PADDING_PX = 24

const logger = loggerService.withContext('ComposerSurface')

export type {
  ComposerDeferredIntent,
  ComposerSurfaceActions,
  ComposerSurfaceEditingState,
  ComposerSurfaceProps
} from './ComposerSurfaceRuntime'

let runtimePromise: Promise<ComponentType<ComposerSurfaceProps>> | undefined
let loadedRuntime: ComponentType<ComposerSurfaceProps> | undefined

function loadRuntime() {
  runtimePromise ??= import('./ComposerSurfaceRuntime')
    .then(({ default: Runtime }) => {
      loadedRuntime = Runtime
      return Runtime
    })
    .catch((error) => {
      // Drop the rejected promise so the next interaction retries instead of replaying the failure.
      runtimePromise = undefined
      logger.error('Failed to load composer runtime', error as Error)
      throw error
    })
  return runtimePromise
}

/** Clipboard/drag payloads are only readable during their own event, so keep an owned copy. */
function cloneTransfer(source: DataTransfer | null): DataTransfer | undefined {
  if (!source) return undefined
  const clone = new DataTransfer()
  for (const type of source.types) {
    if (type !== 'Files') clone.setData(type, source.getData(type))
  }
  for (const file of source.files) clone.items.add(file)
  return clone
}

function isSameDraft(a: ComposerSurfaceProps, b: ComposerSurfaceProps): boolean {
  const tokenIds = ({ draftTokens = [], tokens }: ComposerSurfaceProps) =>
    JSON.stringify([draftTokens, tokens].map((list) => list.map(({ id }) => id)))
  return a.text === b.text && tokenIds(a) === tokenIds(b)
}

function DeferredComposerSurface(props: ComposerSurfaceProps) {
  const { t } = useTranslation()
  const minimalHome = useIsMinimalHome()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const selectionRef = useRef({ start: props.text.length, end: props.text.length })
  const intentRef = useRef<ComposerDeferredIntent>({})
  const [preferredSendMessageShortcut] = usePreference('chat.input.send_message_shortcut')
  const sendMessageShortcut = props.sendMessageShortcut ?? resolveSendShortcut(preferredSendMessageShortcut)
  const [historyRecall] = usePreference('chat.input.history_recall')
  const [preferredNewlineShortcut] = usePreference('chat.input.newline_shortcut')
  const newlineShortcut = resolveNewlineShortcut(preferredNewlineShortcut, sendMessageShortcut)
  // Reopened tabs can use the loaded editor immediately; only cold mounts need the textarea.
  const [Runtime, setRuntime] = useState(() => loadedRuntime)
  const [isComposing, setIsComposing] = useState(false)
  const ActiveRuntime = !isComposing ? Runtime : undefined
  const layerActive = useComposerLayerActive()
  const [runtimeFocus, setRuntimeFocus] = useState<() => boolean>()
  const handleFocusTargetChange: NonNullable<ComposerSurfaceProps['onFocusTargetChange']> = useCallback(
    (focus) => setRuntimeFocus(() => focus),
    []
  )
  const sendBlockedReasonRef = useRef(props.sendBlockedReason)
  const editableRef = useRef(props.editable)
  editableRef.current = props.editable
  const textRef = useRef(props.text)
  const onTextChangeRef = useRef(props.onTextChange)
  textRef.current = props.text
  onTextChangeRef.current = props.onTextChange

  const fallbackVoiceAdapterRef = useRef<
    Pick<QuickPanelInputAdapter, 'captureReplaceRange' | 'replaceRange' | 'setDictationPreview' | 'submit'> | undefined
  >(undefined)
  const submitFallbackRef = useRef<() => void>(() => undefined)
  if (!fallbackVoiceAdapterRef.current) {
    fallbackVoiceAdapterRef.current = {
      captureReplaceRange: () => {
        const input = textareaRef.current
        return input
          ? { from: input.selectionStart, to: input.selectionEnd }
          : { from: selectionRef.current.start, to: selectionRef.current.end }
      },
      replaceRange: (range, insertedText) => {
        const current = textRef.current.replace(/\r\n?/g, '\n')
        if (
          !Number.isInteger(range.from) ||
          !Number.isInteger(range.to) ||
          range.from < 0 ||
          range.to < range.from ||
          range.to > current.length
        ) {
          return false
        }
        const normalizedText = insertedText.replace(/\r\n?/g, '\n')
        const nextText = `${current.slice(0, range.from)}${normalizedText}${current.slice(range.to)}`
        if (nextText.length > COMPOSER_INPUT_MAX_LENGTH) return false
        const nextPosition = range.from + normalizedText.length
        selectionRef.current = { start: nextPosition, end: nextPosition }
        intentRef.current.preservePlainText = true
        onTextChangeRef.current(nextText)
        return true
      },
      submit: () => submitFallbackRef.current()
    }
  }
  const voiceInputAdapterRef = useRef(fallbackVoiceAdapterRef.current)
  const handleInputAdapterChange = useCallback((adapter: QuickPanelInputAdapter | undefined) => {
    voiceInputAdapterRef.current = adapter ?? fallbackVoiceAdapterRef.current!
  }, [])
  const voiceTargetId = props.voiceTarget?.targetId
  const voiceSourceEntityId = props.voiceTarget?.sourceEntityId
  const autoSend = props.voiceTarget?.autoSend === true
  const composingRef = useRef(false)
  const draftRevisionRef = useRef(0)
  const onCompositionChange = props.onCompositionChange
  const handleCompositionChange = useCallback(
    (composing: boolean) => {
      composingRef.current = composing
      if (composing) draftRevisionRef.current += 1
      onCompositionChange?.(composing)
    },
    [onCompositionChange]
  )
  // A read can outlive a topic switch while the surface stays mounted.
  const pendingEditsRef = useRef(new Map<string | undefined, number>())
  const beginPendingEdit = useCallback(() => {
    const pendingEdits = pendingEditsRef.current
    draftRevisionRef.current += 1
    pendingEdits.set(voiceTargetId, (pendingEdits.get(voiceTargetId) ?? 0) + 1)
    return () => {
      const remaining = (pendingEdits.get(voiceTargetId) ?? 1) - 1
      if (remaining) pendingEdits.set(voiceTargetId, remaining)
      else pendingEdits.delete(voiceTargetId)
    }
  }, [voiceTargetId])
  const draftSourceRef = useRef(props)
  useLayoutEffect(() => {
    if (!isSameDraft(draftSourceRef.current, props)) draftRevisionRef.current += 1
    draftSourceRef.current = props
  }, [props])
  const captureDraft = useCallback(() => {
    const { editingFollowup, editingState, editable } = draftSourceRef.current
    if (composingRef.current || pendingEditsRef.current.has(voiceTargetId)) return null
    if (editable === false || editingState || editingFollowup) return null
    return String(draftRevisionRef.current)
  }, [voiceTargetId])
  const submitRequestedRef = useRef(false)
  const [submitRequest, setSubmitRequest] = useState(0)
  // Dictation inserts the text and asks to send at once; the composer must know the new text first.
  // Effects run again when a hidden tab comes back, so each request is used up.
  useEffect(() => {
    if (!submitRequestedRef.current) return
    submitRequestedRef.current = false
    voiceInputAdapterRef.current.submit?.()
  }, [submitRequest])
  const markVoiceTargetCurrent = useCallback(() => {
    if (voiceTargetId) voiceTargetManager.markCurrent(voiceTargetId)
  }, [voiceTargetId])

  useEffect(() => {
    if (!voiceTargetId || !voiceSourceEntityId) return
    const unbind = voiceTargetManager.bind({
      targetId: voiceTargetId,
      sourceEntityId: voiceSourceEntityId,
      owner: window,
      captureReplaceRange: () => voiceInputAdapterRef.current.captureReplaceRange?.() ?? null,
      replaceRange: (range, text) =>
        editableRef.current !== false && (voiceInputAdapterRef.current.replaceRange?.(range, text) ?? false),
      setPreview: (preview) =>
        // Empty text is a revoked transcript: like null, it only removes what is already shown.
        (!preview?.text || editableRef.current !== false) &&
        (voiceInputAdapterRef.current.setDictationPreview?.(preview) ?? false),
      ...(autoSend && {
        submission: {
          captureDraft,
          submit: () => {
            submitRequestedRef.current = true
            setSubmitRequest((request) => request + 1)
          }
        }
      })
    })
    return () => {
      // The request was for the draft of this target, not for the one shown next.
      submitRequestedRef.current = false
      unbind()
    }
  }, [autoSend, captureDraft, voiceSourceEntityId, voiceTargetId])

  useEffect(() => {
    sendBlockedReasonRef.current = props.sendBlockedReason
  }, [props.sendBlockedReason])

  const showBlockedSendReason = useCallback(() => {
    if (sendBlockedReasonRef.current) {
      toast.error(sendBlockedReasonRef.current)
    }
  }, [])

  const requestRuntime = useCallback(() => {
    void loadRuntime()
      .then((runtime) => setRuntime(() => runtime))
      .catch(() => {
        // Already logged; the fallback stays usable and a later interaction retries.
      })
  }, [])

  const getFallbackDraft = useCallback(
    (): ComposerSerializedDraft => ({
      text: props.text,
      tokens: props.draftTokens?.length
        ? [...props.draftTokens]
        : props.tokens.map((token, index) => ({ ...token, index, textOffset: props.text.length }))
    }),
    [props.draftTokens, props.text, props.tokens]
  )

  const { onSendDraft, sendDisabled } = props
  useLayoutEffect(() => {
    submitFallbackRef.current = () => {
      if (sendDisabled) showBlockedSendReason()
      else void onSendDraft(getFallbackDraft())
    }
  }, [getFallbackDraft, onSendDraft, sendDisabled, showBlockedSendReason])

  // The fallback cannot rebase token offsets, render the editing header, grow beyond its fixed
  // two-line box, or represent structural variants, so hand those states to the runtime instead.
  const needsRuntime =
    Boolean(props.editingState) ||
    Boolean(props.draftTokens?.length) ||
    props.tokens.length > 0 ||
    props.text.trim().length > 0 ||
    Boolean(props.compactWhenSingleLine) ||
    props.isExpanded
  useEffect(() => {
    if (needsRuntime && !Runtime) requestRuntime()
  }, [needsRuntime, requestRuntime, Runtime])

  // Swap while the app is idle rather than under the user's first keystroke: a swap that lands
  // between a keydown and its character insertion drops that character, and no hand-off inside
  // the runtime can recover it. Idle work stays off the first-paint path this fallback protects.
  useEffect(() => {
    if (Runtime || !window.requestIdleCallback) return
    const idleId = window.requestIdleCallback(() => requestRuntime())
    return () => window.cancelIdleCallback(idleId)
  }, [Runtime, requestRuntime])

  const focusTextarea = useCallback((position?: Parameters<ComposerSurfaceActions['focus']>[0]) => {
    const input = textareaRef.current
    if (!input) return false
    input.focus()
    const nextPosition =
      typeof position === 'number'
        ? position
        : position === 'start'
          ? 0
          : position === 'all'
            ? undefined
            : input.value.length
    input.setSelectionRange(nextPosition ?? 0, nextPosition ?? input.value.length)
    return document.activeElement === input
  }, [])

  const focusTarget = props.editable === false ? undefined : ActiveRuntime ? runtimeFocus : focusTextarea
  const onFocusTargetChange = props.onFocusTargetChange
  useTabInputFocus(focusTarget, props.focusOnTabActivation === true && layerActive)

  useEffect(() => {
    if (!onFocusTargetChange) return
    onFocusTargetChange(focusTarget)
    return () => onFocusTargetChange(undefined)
  }, [focusTarget, onFocusTargetChange])

  useEffect(() => {
    if (Runtime || !props.onActionsChange) return

    const updateText = (updater: string | ((previous: string) => string)) => {
      props.onTextChange(typeof updater === 'function' ? updater(props.text) : updater)
    }
    const updateTokens = (tokens: readonly ComposerSerializedToken[]) => props.onTokensChange(tokens)

    const actions: ComposerSurfaceActions = {
      focus: focusTextarea,
      onTextChange: updateText,
      appendText: () => false,
      replaceDraft: (draft, options) => {
        selectionRef.current = { start: draft.text.length, end: draft.text.length }
        // Match rich-editor projections for document subscribers, including before Tiptap loads.
        if (props.onDraftChange) {
          if (options?.emitUpdate) props.onDraftChange(draft)
        } else if (options?.emitUpdate !== false) {
          props.onTextChange(draft.text)
          updateTokens(draft.tokens)
        }
        return true
      },
      toggleExpanded: (expanded) => props.onExpandedChange(expanded ?? !props.isExpanded),
      removeToken: (tokenId) => updateTokens((props.draftTokens ?? []).filter((token) => token.id !== tokenId)),
      // A token needs its prompt text woven into the document at the caret, which only the rich
      // editor can do; the whole range travels along so the runtime still replaces a selection.
      insertToken: (token, updateOnly) => {
        const input = textareaRef.current
        intentRef.current.insertToken = {
          token,
          updateOnly,
          selection: {
            start: input?.selectionStart ?? props.text.length,
            end: input?.selectionEnd ?? props.text.length
          }
        }
        requestRuntime()
      },
      getDraft: getFallbackDraft,
      beginPendingEdit
    }

    props.onActionsChange(actions)
  }, [Runtime, beginPendingEdit, focusTextarea, getFallbackDraft, props, requestRuntime])

  if (ActiveRuntime) {
    return (
      // Tiptap fixes extensions when the editor is created, so a preview toggle needs a new editor.
      <ActiveRuntime
        key={props.markdownLivePreview ? 'markdown' : 'plain'}
        {...props}
        initialTextSelection={selectionRef.current}
        deferredIntent={intentRef.current}
        onInputAdapterChange={handleInputAdapterChange}
        onCompositionChange={handleCompositionChange}
        beginPendingEdit={beginPendingEdit}
        onFocusTargetChange={props.focusOnTabActivation || onFocusTargetChange ? handleFocusTargetChange : undefined}
        onVoiceTargetInteraction={markVoiceTargetCurrent}
      />
    )
  }

  const updateSelection = () => {
    const input = textareaRef.current
    if (input) selectionRef.current = { start: input.selectionStart, end: input.selectionEnd }
  }

  const insertFallbackNewline = (input: HTMLTextAreaElement) => {
    input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end')
    selectionRef.current = { start: input.selectionStart, end: input.selectionEnd }
    props.onTextChange(input.value)
  }

  const captureTransfer = (kind: 'paste' | 'drop', data: DataTransfer | null) => {
    if (props.editable === false) return
    const transfer = cloneTransfer(data)
    if (transfer) intentRef.current.transfer = { kind, data: transfer }
    requestRuntime()
  }

  const navigateInputHistory = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!props.onInputHistoryNavigate) return false
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false
    const isHistoryShortcut = historyRecall !== 'off' && matchesHistoryRecallShortcut(event, historyRecall)
    if (!isHistoryShortcut) return false

    const input = event.currentTarget
    const isAllSelected =
      input.value.length > 0 && input.selectionStart === 0 && input.selectionEnd === input.value.length
    const isAtBoundary =
      event.key === 'ArrowUp' ? input.selectionStart === input.value.length : input.selectionEnd === input.value.length
    if (
      !shouldHandleInputHistoryNavigation({
        isHistoryShortcut,
        isAllSelected,
        isCursorAtHistoryBoundary: isAtBoundary,
        isComposing: event.nativeEvent.isComposing,
        isQuickPanelVisible: false,
        key: event.key,
        text: props.text
      })
    )
      return false

    return props.onInputHistoryNavigate(event.key === 'ArrowUp' ? 'up' : 'down')
  }

  // Keeps panel-backed toolbar controls (Skills, the "+" menu) rendered and remembers the panel the
  // user asked for; the runtime opens it as soon as it mounts.
  const pendingPanelControl = {
    available: props.quickPanelEnabled,
    open: (options?: { launcherId?: string; searchText?: string }) => {
      intentRef.current.openPanel = options ?? {}
      requestRuntime()
    }
  }
  const leftControls = props.renderLeftControls?.(undefined, pendingPanelControl)
  const aboveControls = props.renderAboveControls?.(undefined, pendingPanelControl)
  const belowControls = props.renderBelowControls?.(undefined, pendingPanelControl)
  const sendAccessoryElement = typeof props.sendAccessory === 'function' ? props.sendAccessory() : props.sendAccessory
  const editorMinHeight = getComposerEditorMinHeight(props.fontSize)
  const sendAction =
    props.isLoading && props.sendDisabled ? (
      <button
        data-ui="chat.composer.action.pause"
        type="button"
        className="flex size-7.5 shrink-0 items-center justify-center rounded-full text-error hover:bg-accent"
        aria-label={t('chat.input.pause')}
        onClick={() => void props.onPause()}>
        <CirclePause size={20} />
      </button>
    ) : (
      <SendMessageButton
        disabled={props.sendDisabled}
        sendMessage={() => void props.onSendDraft(getFallbackDraft())}
        onDisabledClick={showBlockedSendReason}
        shortcutLabel={getComposerShortcutLabel(sendMessageShortcut)}
      />
    )
  const primaryAction = props.renderPrimaryAction ? props.renderPrimaryAction(sendAction) : sendAction
  const inputbarElement = (
    <ComposerSurfaceFrame
      embedded={props.embedded}
      data-voice-target-id={voiceTargetId}
      data-composer-presentation="regular"
      onPointerDownCapture={markVoiceTargetCurrent}
      onFocusCapture={markVoiceTargetCurrent}
      className={cn(
        !props.embedded && ['pt-2', belowControls ? 'mb-0.5' : 'mb-3'],
        !props.embedded && minimalHome && 'focus-within:border-border-strong'
      )}>
      {props.topContent}
      <div className="relative flex min-w-0 flex-1">
        <ScrollArea
          type="auto"
          className="min-w-0 flex-1 [-webkit-app-region:no-drag]"
          style={{ height: editorMinHeight }}>
          <ComposerTextInput
            fontSize={props.fontSize}
            className={cn('overflow-hidden', minimalHome && 'placeholder:text-muted-foreground')}
            ref={textareaRef}
            data-voice-target-id={voiceTargetId}
            aria-label={props.placeholder}
            value={props.text}
            placeholder={props.promptSuggestion && !isComposing ? '' : props.placeholder}
            readOnly={props.editable === false}
            spellCheck={props.enableSpellCheck}
            onChange={(event) => {
              updateSelection()
              props.onTextChange(event.currentTarget.value)
              requestRuntime()
            }}
            onFocus={() => {
              intentRef.current.hadFocus = true
              markVoiceTargetCurrent()
              props.onFocus?.()
              // Start the rich runtime on focus, not on the first key: with a warm chunk the swap
              // would otherwise commit before the keystroke's input event, dropping the character.
              requestRuntime()
            }}
            onSelect={updateSelection}
            onPaste={(event) => {
              // Native insertion would keep only the plain text and drop files, HTML and token
              // fragments, so hand the whole payload to the runtime instead.
              event.preventDefault()
              captureTransfer('paste', event.clipboardData)
            }}
            onCompositionStart={() => {
              handleCompositionChange(true)
              setIsComposing(true)
            }}
            onCompositionEnd={(event) => {
              // Some IMEs only write the committed characters on compositionend, and the textarea is
              // about to unmount, so read the final value here rather than waiting for `change`.
              const input = event.currentTarget
              selectionRef.current = { start: input.selectionStart, end: input.selectionEnd }
              if (props.editable !== false && input.value !== props.text) props.onTextChange(input.value)
              handleCompositionChange(false)
              setIsComposing(false)
            }}
            onKeyDown={(event) => {
              if (props.editable === false) return
              requestRuntime()
              if (props.promptSuggestion && !props.text && !event.nativeEvent.isComposing && !isComposing) {
                if (event.key === 'Escape') {
                  props.onDismissPromptSuggestion?.()
                  event.preventDefault()
                  event.stopPropagation()
                  return
                }
                if (
                  (event.key === 'Tab' ||
                    event.key ===
                      (getComputedStyle(event.currentTarget).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight')) &&
                  !event.shiftKey &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !event.altKey
                ) {
                  event.preventDefault()
                  event.stopPropagation()
                  if (!event.repeat) props.onTextChange(props.promptSuggestion)
                  return
                }
              }
              if (navigateInputHistory(event)) {
                event.preventDefault()
                return
              }
              if (
                event.key === 'Tab' &&
                event.shiftKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.altKey &&
                !event.nativeEvent.isComposing &&
                props.onShiftTab
              ) {
                if (!event.repeat) props.onShiftTab()
                event.preventDefault()
                event.stopPropagation()
                return
              }
              // Same priority order as the runtime surface, so the two never drift: steer wins over
              // send, and every other Enter combination is swallowed rather than inserting a break.
              const isEnterPressed =
                (event.key === 'Enter' || event.key === 'NumpadEnter') && !event.nativeEvent.isComposing
              if (!isEnterPressed) return

              event.preventDefault()

              const isSteerPressed = !!props.steerShortcut && matchesComposerShortcut(event, props.steerShortcut)
              if (isSteerPressed || matchesComposerShortcut(event, sendMessageShortcut)) {
                // Holding the key must not send twice; holding the newline key still repeats.
                if (event.repeat) return
                if (props.sendDisabled) {
                  showBlockedSendReason()
                } else if (isSteerPressed) {
                  void props.onSendDraft(getFallbackDraft(), { steer: true })
                } else {
                  void props.onSendDraft(getFallbackDraft())
                }
                return
              }

              if (matchesComposerShortcut(event, newlineShortcut)) insertFallbackNewline(event.currentTarget)
            }}
          />
        </ScrollArea>
        {props.promptSuggestion && !props.text && !isComposing && props.editable !== false && (
          <ComposerPromptSuggestion
            text={props.promptSuggestion}
            fontSize={props.fontSize}
            onAccept={() => {
              if (!props.promptSuggestion) return
              props.onTextChange(props.promptSuggestion)
              textareaRef.current?.focus()
            }}
          />
        )}
        {props.editorOverlay}
        <ComposerFocusShortcut
          focus={() => textareaRef.current?.focus()}
          editable={props.editable}
          inputRef={textareaRef}
          draft={props}
        />
      </div>

      <div
        data-ui="part:composer-actions"
        data-composer-actions=""
        data-composer-toolbar=""
        className="relative z-2 flex h-10 shrink-0 flex-row justify-between gap-4 px-2 py-1.25">
        <ComposerTools left={leftControls} accessory={sendAccessoryElement}>
          <div data-composer-fit-group="" className="-m-[3px] flex min-w-0 flex-1 items-center overflow-hidden p-[3px]">
            {leftControls}
          </div>
          <div className="flex min-w-0 shrink flex-row items-center gap-0.5">
            <div
              data-composer-fit-group=""
              className="-m-[3px] flex min-w-0 shrink items-center overflow-hidden p-[3px]">
              {sendAccessoryElement}
            </div>
            <div className="flex shrink-0 items-center">{primaryAction}</div>
          </div>
        </ComposerTools>
      </div>
    </ComposerSurfaceFrame>
  )

  const handleDragOver = props.enableDragDrop
    ? (event: ReactDragEvent<HTMLDivElement>) => {
        event.preventDefault()
        requestRuntime()
      }
    : undefined
  const handleDrop = props.enableDragDrop
    ? (event: ReactDragEvent<HTMLDivElement>) => {
        event.preventDefault()
        captureTransfer('drop', event.dataTransfer)
      }
    : undefined

  return (
    <NarrowLayout
      narrowMode={props.narrowMode}
      withSidePadding={!props.embedded}
      className="pointer-events-none"
      style={{
        width: '100%',
        ...(props.railGutterPx != null
          ? {
              paddingLeft: (props.sidePaddingPx ?? COMPOSER_SIDE_PADDING_PX) + props.railGutterPx,
              paddingRight: (props.sidePaddingPx ?? COMPOSER_SIDE_PADDING_PX) + props.railGutterPx
            }
          : {})
      }}>
      <div className="pointer-events-auto w-full">
        <div className="inputbar relative z-2 flex flex-col pt-0" onDragOver={handleDragOver} onDrop={handleDrop}>
          {/* The tray tucks under the input bar, so notices go above it rather than between. */}
          {aboveControls ? props.queueContent : null}
          {aboveControls ? (
            <div
              className={cn(
                'relative z-0 min-w-0 bg-muted/65 px-2.5 pt-1 dark:bg-muted/35',
                minimalHome ? '-mb-5 rounded-t-[20px] pb-6' : '-mb-4 rounded-t-2xl pb-5'
              )}>
              {aboveControls}
            </div>
          ) : null}
          {belowControls ? (
            <div className="mb-6 rounded-[20px] bg-muted/45 pb-1.5 dark:bg-muted/25">
              {aboveControls ? null : props.queueContent}
              <div className="relative z-1">{inputbarElement}</div>
              <div className="min-w-0 px-2 pt-0.5">{belowControls}</div>
            </div>
          ) : (
            <>
              {aboveControls ? null : props.queueContent}
              <div className="relative z-1">{inputbarElement}</div>
            </>
          )}
        </div>
      </div>
    </NarrowLayout>
  )
}

export default DeferredComposerSurface
