import type { JSONContent, TiptapEditorHTMLElement } from '@tiptap/core'
import { redoDepth, undoDepth } from '@tiptap/pm/history'
import { EditorState } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { Editor } from '@tiptap/react'
import { EditorContent, type NodeViewProps, useEditorState } from '@tiptap/react'
import type { TFunction } from 'i18next'
import {
  Check,
  ChevronRight,
  CirclePause,
  Command,
  LocateFixed,
  Maximize2,
  Minimize2,
  Pencil,
  ToolCase,
  X
} from 'lucide-react'
import React, {
  startTransition,
  use,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import type {
  QuickPanelContextType,
  QuickPanelInputAdapter,
  QuickPanelInputEvent,
  QuickPanelListItem,
  QuickPanelOpenOptions,
  QuickPanelTriggerInfo
} from '@renderer/components/QuickPanel'
import { QuickPanelView, useQuickPanel, useQuickPanelSession } from '@renderer/components/QuickPanel'
import { useRichTextEditorKernel } from '@renderer/components/RichEditor/useRichTextEditorKernel'
import SendMessageButton from '@renderer/components/SendMessageButton'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { CodeStyleContext } from '@renderer/hooks/useCodeStyle'
import { useLatest } from '@renderer/hooks/useLatest'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { useTimer } from '@renderer/hooks/useTimer'
import { toast } from '@renderer/services/toast'
import { isPastedTextFileMetadata } from '@renderer/types/file'
import type { FileLocation } from '@renderer/types/fileLocation'
import { isComposerInputTokenKind, isComposerSkillCommandToken } from '@renderer/utils/composerTokenPolicy'
import { readTextFile } from '@renderer/utils/file'
import {
  getComposerShortcutLabel,
  matchesComposerShortcut,
  resolveNewlineShortcut,
  resolveSendShortcut
} from '@renderer/utils/input'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import {
  createComposerRichClipboardContentFromDraft,
  readComposerClipboardFragmentFromDataTransfer,
  readComposerClipboardFragmentFromSessionCache,
  writeComposerClipboardData
} from '@renderer/utils/message/composerClipboard'
import { type AgentSessionSlashCommand, findAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { SlashCommand } from '@shared/ai/slashCommands'
import type { ComposerShortcut } from '@shared/data/preference/preferenceTypes'

import { useComposerLayerActive } from './ComposerContext'
import { createComposerDraftContent, resolveComposerRestoreTokens, serializeComposerDocument } from './composerDraft'
import { ComposerFocusShortcut } from './ComposerFocusShortcut'
import {
  appendComposerText,
  buildInsertedInlineContent,
  createComposerInputAdapter,
  insertKnowledgeBaseTokenAtStart,
  insertComposerTokenAtCursor,
  refreshComposerTokenLabel,
  updateComposerToken
} from './composerInputAdapter'
import {
  getComposerClipboardPasteOverride,
  getComposerPlainTextPasteOverride,
  PASTED_TEXT_FILE_EXTENSION
} from './composerPaste'
import { createComposerEditorPreset } from './composerPreset'
import { ComposerPromptSuggestion } from './ComposerPromptSuggestion'
import { ComposerSurfaceFrame, ComposerTools } from './ComposerSurfaceFrame'
import { createComposerTokenContent } from './composerTokenMarkers'
import {
  COMPOSER_TOKEN_NODE_NAME,
  type ComposerTokenRenderer,
  resolveComposerTokenDeletionEnd
} from './ComposerTokenNode'
import {
  ComposerToolFooterActionsSync,
  ComposerToolMenu,
  useComposerPinnedTools,
  useComposerToolDispatch
} from './ComposerToolRuntime'
import type { ComposerInputFilePreviewAction } from './filePreview'
import { createComposerFolderToken } from './folderToken'
import {
  type InputHistoryDirection,
  matchesHistoryRecallShortcut,
  shouldHandleInputHistoryNavigation
} from './inputHistoryNavigation'
import { handleMarkdownCodeKey } from './markdownLivePreview/codeBlockKeys'
import { hasMarkdownLivePreview, isMarkdownFencedCodePosition } from './markdownLivePreview/livePreviewPlugin'
import { handleMarkdownFormatKey } from './markdownLivePreview/selectionFormatKeys'
import pasteHandling, { shouldHandleClipboardFiles } from './paste/pasteHandling'
import { useFileDragDrop } from './paste/useFileDragDrop'
import { usePasteHandler } from './paste/usePasteHandler'
import {
  createPromptVariableContent,
  getNextPromptVariableIndex,
  getSelectedPromptVariableToken,
  selectPromptVariableToken,
  tokenizePromptVariablesInEditor,
  updateSelectedPromptVariableToken
} from './promptVariables'
import {
  COMPOSER_SUPPRESS_SUGGESTION_META,
  ComposerPanelSymbol,
  type ComposerSuggestionSource,
  type ComposerUnifiedPanelControl,
  type ComposerUnifiedPanelSelectHandler,
  createComposerSuggestionQuickPanelItem,
  createUnifiedPanelSubmenuItems,
  createUnifiedQuickPanelOpenOptions,
  getComposerInputText,
  getComposerPositionAtTextOffset,
  getComposerSuggestionTriggerContext,
  hasComposerQuickPanelTriggerBoundary,
  hasUnifiedQuickPanelRootContent,
  ROOT_QUICK_PANEL_ALLOWED_PREFIXES
} from './quickPanel'
import {
  type ComposerDraftToken,
  type ComposerSerializedDraft,
  type ComposerSerializedToken,
  createComposerSkillCommandToken
} from './tokens'
import { FileComposerToken, ReferenceComposerToken } from './tokenView'
import type { ComposerToolLauncher } from './toolLauncher'
import { useCompactComposerPresentation } from './useCompactComposerPresentation'
import { useComposerEditorFrameSizing } from './useComposerEditorFrameSizing'

/** Matches NarrowLayout's `px-6` (and the message column's base) — the inline
 * override is invisible until the rail gutter adds onto it; only applied when
 * the caller wires `railGutterPx`, and replaced by the caller's `sidePaddingPx`. */
const COMPOSER_SIDE_PADDING_PX = 24
const ROOT_QUICK_PANEL_TRIGGER_SOURCES = [
  { char: ComposerPanelSymbol.Root, pluginKey: 'composer-root-suggestion' },
  { char: '、', pluginKey: 'composer-root-ideographic-comma-suggestion' }
] as const
const EMPTY_SUGGESTION_SOURCES: readonly ComposerSuggestionSource[] = []
const COMMAND_COMPLETION_PANEL = 'agent-command-completion'
const SLASH_SUBCOMMAND_DESCRIPTION_KEYS: Record<string, string> = {
  '/goal budget': 'chat.input.slash_commands.subcommands.goal_budget',
  '/goal clear': 'chat.input.slash_commands.subcommands.goal_clear',
  '/goal edit': 'chat.input.slash_commands.subcommands.goal_edit',
  '/goal pause': 'chat.input.slash_commands.subcommands.goal_pause',
  '/goal resume': 'chat.input.slash_commands.subcommands.goal_resume',
  '/goal rounds': 'chat.input.slash_commands.subcommands.goal_rounds',
  '/plan off': 'chat.input.slash_commands.subcommands.plan_off'
}
type SlashCompletionCommand = SlashCommand & Pick<AgentSessionSlashCommand, 'aliases' | 'builtin'>
type SlashCompletion = {
  offset: number
  items: (Pick<SlashCommand, 'description' | 'skill'> & { value: string })[]
}

function isExactCommandCompletionPanel(
  qp: Pick<QuickPanelContextType, 'isVisible' | 'symbol' | 'list' | 'triggerInfo'>,
  commands: readonly SlashCompletionCommand[] = []
) {
  const command = qp.triggerInfo?.originalText
  return (
    !!command &&
    qp.isVisible &&
    qp.symbol === COMMAND_COMPLETION_PANEL &&
    qp.list?.length === 1 &&
    qp.list[0]?.id === command &&
    !findAgentSlashCommand(commands, command.slice(1), ({ command }) => command.slice(1))?.skill
  )
}

function shouldDispatchToExactCommandPanel(event: KeyboardEvent) {
  return (
    event.key === 'Escape' ||
    (event.key === 'Tab' && !event.isComposing && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey)
  )
}

function getSlashCompletion(
  commands: readonly SlashCompletionCommand[],
  query: string,
  t: TFunction
): SlashCompletion | undefined {
  const [name, partial] = query.split(/\s+/, 2)
  const commandName = `/${name}`
  const exact = findAgentSlashCommand(commands, name, ({ command }) => command.slice(1))

  if (partial !== undefined) {
    const argument = /^\S+\s+(\S*)$/.exec(query)
    const subcommands = argument && exact?.subcommands
    return {
      offset: query.length + 1 - partial.length,
      items:
        exact && subcommands && !subcommands.includes(partial)
          ? subcommands
              .filter((value) => value.startsWith(partial))
              .map((label) => {
                const key = exact.builtin === true && SLASH_SUBCOMMAND_DESCRIPTION_KEYS[`${exact.command} ${label}`]
                return { value: label, description: key ? t(key) : undefined }
              })
          : []
    }
  }

  if (exact && !exact.skill && exact.command !== commandName) return { offset: 0, items: [] }
  const candidates = exact
    ? [exact]
    : commands.filter(
        ({ command, aliases }) => command.startsWith(commandName) || aliases?.some((alias) => alias.startsWith(name))
      )
  const items = candidates.map(({ command: value, description, skill }) => ({ value, description, skill }))
  return items.length ? { offset: 0, items } : undefined
}

interface ComposerClipboardCopyView {
  state: {
    selection: {
      empty: boolean
      content: () => {
        content: {
          toJSON: () => unknown
        }
      }
    }
  }
}

interface ComposerFocusRestoreSnapshot {
  activeElement: Element | null
  pointerDownVersion: number
}

export interface ComposerSurfaceActions {
  focus: (position?: 'start' | 'end' | 'all' | number | boolean | null) => void
  onTextChange: (updater: string | ((prev: string) => string)) => void
  replaceDraft: (draft: ComposerSerializedDraft, options?: { emitUpdate?: boolean; resetHistory?: boolean }) => boolean
  appendText: (text: string) => boolean
  toggleExpanded: (nextState?: boolean) => void
  removeToken: (tokenId: string) => void
  insertToken: (token: ComposerDraftToken, updateOnly?: boolean) => void
  getDraft: () => ComposerSerializedDraft
}

export interface ComposerSurfaceEditingReasoning {
  value: string
  /** Visible section label, e.g. "Thinking". */
  label: string
  /** Tooltip label for the toggle, e.g. "Edit thinking". */
  actionLabel: string
  title: string
  placeholder: string
  hint: string
  onChange: (value: string) => void
  /** Mirrors the composer's save lock so typing cannot be lost mid-save. */
  disabled?: boolean
}

export interface ComposerSurfaceEditingState {
  description?: string
  sendLabel?: string
  cancelDisabled?: boolean
  saveDisabled?: boolean
  messageId: string
  highlightKey?: number
  onCancel: () => void
  onLocate?: () => void
  /** Save the edit in place, without resending. Omitted when the send button already saves. */
  onSave?: (draft: ComposerSerializedDraft) => void | Promise<void>
  /** Editable reasoning above the main text, when the edited message has unsigned reasoning. */
  reasoning?: ComposerSurfaceEditingReasoning
}

// Tab follows the visible panel immediately, before deferred tool data is ready.
function EditorPromptSuggestion(props: React.ComponentProps<typeof ComposerPromptSuggestion>) {
  const { isVisible } = useQuickPanel()
  return isVisible ? null : <ComposerPromptSuggestion {...props} />
}

function EditingReasoningSection({ reasoning }: { reasoning: ComposerSurfaceEditingReasoning }) {
  const [expanded, setExpanded] = useState(false)
  const contentId = useId()

  return (
    <div data-composer-editing-reasoning="" className="border-b border-border-subtle px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          title={reasoning.actionLabel}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 items-center gap-1.5 rounded-md text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:bg-accent/50">
          <ChevronRight
            aria-hidden="true"
            className={cn('size-3.5 shrink-0 transition-transform', expanded && 'rotate-90')}
          />
          <span className="font-medium">{reasoning.label}</span>
        </button>
        <span className="truncate text-[11px] text-muted-foreground">{reasoning.title}</span>
      </div>
      {expanded ? (
        <div id={contentId} className="mt-2">
          <textarea
            value={reasoning.value}
            onChange={(event) => reasoning.onChange(event.target.value)}
            onDragEnter={(event) => event.stopPropagation()}
            onDragOver={(event) => event.stopPropagation()}
            onDrop={(event) => event.stopPropagation()}
            placeholder={reasoning.placeholder}
            aria-label={reasoning.label}
            disabled={reasoning.disabled}
            rows={6}
            className="w-full resize-y rounded-lg border border-border bg-background p-2 text-xs leading-5 font-[var(--font-family)] text-foreground placeholder:text-muted-foreground focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-60"
          />
          <p className="mt-1 text-[11px] leading-4 text-muted-foreground">{reasoning.hint}</p>
        </div>
      ) : null}
    </div>
  )
}

type ComposerSurfaceSendAccessoryRenderer = (
  inputAdapter?: QuickPanelInputAdapter,
  unifiedPanelControl?: ComposerUnifiedPanelControl
) => React.ReactNode

export interface ComposerSurfaceProps {
  text: string
  onTextChange: (text: string) => void
  onDraftChange?: (draft: ComposerSerializedDraft) => void
  onCompositionChange?: (composing: boolean) => void
  tokens: readonly ComposerDraftToken[]
  draftTokens?: readonly ComposerSerializedToken[]
  managedTokenKinds: readonly ComposerDraftToken['kind'][]
  onTokensChange: (tokens: readonly ComposerSerializedToken[]) => void
  placeholder: string
  promptSuggestion?: string
  onDismissPromptSuggestion?: () => void
  sendMessageShortcut?: ComposerShortcut
  /** Only set by the agent composer while streaming: sends the draft into the running turn. */
  steerShortcut?: ComposerShortcut
  sendDisabled: boolean
  sendBlockedReason?: string
  isLoading: boolean
  onSendDraft: (draft: ComposerSerializedDraft, options?: { steer?: boolean }) => void | Promise<void>
  onPause: () => void | Promise<void>
  onShiftTab?: () => void
  supportedExts: string[]
  setFiles: React.Dispatch<React.SetStateAction<ComposerAttachment[]>>
  previewInputFile?: ComposerInputFilePreviewAction
  onLocateFileRange?: (path: string, location: FileLocation) => void
  filesCount: number
  isExpanded: boolean
  onExpandedChange: (expanded: boolean) => void
  quickPanelEnabled: boolean
  enableDragDrop: boolean
  enableSpellCheck: boolean
  editable?: boolean
  focusOnTabActivation?: boolean
  fontSize: number
  narrowMode: boolean
  /** Extra padding on both sides matching the message column's anchor-rail gutter,
   * keeping the composer centred and its margins symmetric while the rail shows. */
  railGutterPx?: number
  /** The message column's side padding before the gutter, when the caller narrows it. */
  sidePaddingPx?: number
  onFocus?: () => void
  voiceTarget?: { targetId: string; sourceEntityId: string }
  /** @internal Keeps the outer deferred surface's voice binding stable while the editor swaps. */
  onInputAdapterChange?: (inputAdapter: QuickPanelInputAdapter | undefined) => void
  /** Reports the mounted, editable input's focus action, or undefined while unavailable. */
  onFocusTargetChange?: (focus: (() => boolean) | undefined) => void
  /** @internal Marks the outer deferred surface's voice target from rich-editor interactions. */
  onVoiceTargetInteraction?: () => void
  onActionsChange?: (actions: ComposerSurfaceActions) => void
  isInputHistoryActive?: boolean
  onInputHistoryNavigate?: (direction: InputHistoryDirection) => boolean
  editingState?: ComposerSurfaceEditingState
  editingFollowup?: boolean
  getToolLaunchers?: () => ComposerToolLauncher[]
  toolLaunchersVersion?: number
  resolveSkillMarker?: (marker: string) => ComposerDraftToken | null | undefined
  resolveKnowledgeBaseMarker?: (marker: string) => ComposerDraftToken | null | undefined
  suggestionSources?: readonly ComposerSuggestionSource[]
  agentSlashCommands?: readonly SlashCompletionCommand[]
  queueContent?: React.ReactNode
  rootPanelLeadingItems?: readonly QuickPanelListItem[]
  rootPanelAdditionalItems?: readonly QuickPanelListItem[]
  onRootPanelOpen?: () => void
  onToolLauncherSelect?: ComposerUnifiedPanelSelectHandler
  renderLeftControls?: (
    inputAdapter?: QuickPanelInputAdapter,
    unifiedPanelControl?: ComposerUnifiedPanelControl
  ) => React.ReactNode
  renderAboveControls?: (
    inputAdapter?: QuickPanelInputAdapter,
    unifiedPanelControl?: ComposerUnifiedPanelControl
  ) => React.ReactNode
  renderBelowControls?: (
    inputAdapter?: QuickPanelInputAdapter,
    unifiedPanelControl?: ComposerUnifiedPanelControl
  ) => React.ReactNode
  /** Custom content pinned above the editor, inside the input frame (e.g. a reference-image strip). */
  topContent?: React.ReactNode
  /** Drops the card frame, side gutters, and height controls, for a host whose own surface is the composer. */
  embedded?: boolean
  compactWhenSingleLine?: boolean
  /** Renders Markdown in place while keeping the source text byte-identical. */
  markdownLivePreview?: boolean
  renderCompactControls?: (
    inputAdapter?: QuickPanelInputAdapter,
    unifiedPanelControl?: ComposerUnifiedPanelControl
  ) => React.ReactNode
  sendAccessory?: React.ReactNode | ComposerSurfaceSendAccessoryRenderer
  renderPrimaryAction?: (defaultAction: React.ReactNode, inputAdapter?: QuickPanelInputAdapter) => React.ReactNode
  deferQuickPanel?: boolean
  initialTextSelection?: { start: number; end: number }
  deferredIntent?: ComposerDeferredIntent
}

/** One-shot interactions the deferred fallback captured before this runtime existed. */
export interface ComposerDeferredIntent {
  /** A fallback literal insertion must survive initial document creation without tokenization. */
  preservePlainText?: boolean
  transfer?: { kind: 'paste' | 'drop'; data: DataTransfer }
  openPanel?: { launcherId?: string; searchText?: string }
  insertToken?: { token: ComposerDraftToken; updateOnly?: boolean; selection: { start: number; end: number } }
  /** The fallback textarea was focused — an eagerly mounted runtime must not steal focus otherwise. */
  hadFocus?: boolean
}

function getQuickPanelItemText(value: React.ReactNode | string | undefined) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

function getQuickPanelItemsSignature(items?: readonly QuickPanelListItem[]) {
  return (items ?? [])
    .map((item, index) =>
      [
        item.id ?? index,
        getQuickPanelItemText(item.label),
        getQuickPanelItemText(item.description),
        item.filterText ?? '',
        item.disabled ? '1' : '0',
        item.hidden ? '1' : '0',
        item.isSelected ? '1' : '0',
        item.isMenu ? '1' : '0',
        item.alwaysVisible ? '1' : '0'
      ].join('\u001f')
    )
    .join('\u001e')
}

function removeComposerTokens(editor: Editor, shouldRemove: (token: ComposerSerializedToken) => boolean) {
  const ranges: Array<{ from: number; to: number }> = []

  editor.state.doc.descendants((node, position) => {
    if (node.type.name !== COMPOSER_TOKEN_NODE_NAME) return
    const draft = serializeComposerDocument({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: COMPOSER_TOKEN_NODE_NAME, attrs: node.attrs }] }]
    })
    const token = draft.tokens[0]
    if (token && shouldRemove(token)) {
      ranges.push({
        from: position,
        to: position + node.nodeSize
      })
    }
  })

  if (!ranges.length) return

  const transaction = editor.state.tr
  for (const range of ranges.reverse()) {
    transaction.delete(range.from, resolveComposerTokenDeletionEnd(transaction.doc, range.from, range.to))
  }
  editor.view.dispatch(transaction)
}

function addMissingToken(
  editor: Editor,
  token: ComposerDraftToken,
  existingTokens: readonly ComposerSerializedToken[]
): boolean {
  const existing = existingTokens.find((existingToken) => existingToken.id === token.id)
  if (existing) {
    // A restored draft can carry an older serialized label for the same token: refresh the display
    // label in place so the chip picks up wording changes, preserving its stored prompt and position.
    if (existing.label !== token.label) refreshComposerTokenLabel(editor, token)
    return true
  }
  if (token.kind === 'knowledge') {
    return insertKnowledgeBaseTokenAtStart(editor, token)
  }
  insertComposerTokenAtCursor(editor, token)
  return true
}

/** Keeps the cached draft current even when replacing content without an update event. */
function setComposerEditorContent(
  editor: Editor,
  lastSerializedDraftRef: { current: ComposerSerializedDraft | null },
  content: JSONContent,
  emitUpdate = false
) {
  lastSerializedDraftRef.current = serializeComposerDocument(content)
  editor.commands.setContent(content, { emitUpdate })
}

function hasComposerTokenBeforeSelection(editor: Editor) {
  const selection = editor.state.selection
  const selectedNode = (selection as { node?: { type?: { name?: string } } }).node
  if (selectedNode?.type?.name === COMPOSER_TOKEN_NODE_NAME) return true
  if (!selection.empty) return false

  return selection.$from.nodeBefore?.type.name === COMPOSER_TOKEN_NODE_NAME
}

const getTokenIds = (tokens: readonly ComposerDraftToken[]) => new Set(tokens.map((token) => token.id))
const getTrackedTokenSignature = (tokens: readonly ComposerSerializedToken[]) =>
  tokens
    .filter((token) => isComposerInputTokenKind(token.kind))
    .map((token) =>
      JSON.stringify([
        token.kind,
        token.id,
        token.label,
        token.icon,
        token.description,
        token.index,
        token.textOffset,
        token.promptText,
        token.payload
      ])
    )
    .join('\n')

function shouldDelegateLongTextPasteToFileHandler(
  text: string,
  supportedExts: readonly string[],
  pasteLongTextAsFile: boolean,
  pasteLongTextThreshold: number
) {
  return Boolean(
    pasteLongTextAsFile &&
    text &&
    text.length > pasteLongTextThreshold &&
    supportedExts.includes(PASTED_TEXT_FILE_EXTENSION)
  )
}

function insertComposerPastedContent(editor: Editor, content: JSONContent[]) {
  editor.chain().focus().setMeta(COMPOSER_SUPPRESS_SUGGESTION_META, true).insertComposerLines(content).run()
}

function readComposerPayloadObject(payload: unknown): Record<string, unknown> | null {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null
}

function readComposerPayloadPath(payload: unknown): string | undefined {
  const payloadObject = readComposerPayloadObject(payload)
  const path = payloadObject?.path
  return typeof path === 'string' ? path : undefined
}

function mergeLiveFileTokenPayload(
  token: ComposerSerializedToken,
  liveTokenById: ReadonlyMap<string, ComposerDraftToken>
): ComposerSerializedToken {
  if (token.kind !== 'file' || readComposerPayloadPath(token.payload)) return token

  const liveToken = liveTokenById.get(token.id)
  if (liveToken?.kind !== 'file') return token

  const livePath = readComposerPayloadPath(liveToken.payload)
  if (!livePath) return token

  return {
    ...token,
    payload: {
      ...readComposerPayloadObject(liveToken.payload),
      ...readComposerPayloadObject(token.payload),
      path: livePath
    }
  }
}

function createComposerDraftFromSelectedContent(view: ComposerClipboardCopyView): ComposerSerializedDraft | null {
  const { selection } = view.state
  if (selection.empty) return null

  const content = selection.content().content.toJSON()
  if (!Array.isArray(content) || content.length === 0) return null

  return serializeComposerDocument({ type: 'doc', content: content as JSONContent[] })
}

function handleComposerCopy(
  view: ComposerClipboardCopyView,
  event: ClipboardEvent,
  liveTokenById: ReadonlyMap<string, ComposerDraftToken>
) {
  if (!event.clipboardData) return false

  const draft = createComposerDraftFromSelectedContent(view)
  const richContent = draft
    ? createComposerRichClipboardContentFromDraft({
        ...draft,
        tokens: draft.tokens.map((token) => mergeLiveFileTokenPayload(token, liveTokenById))
      })
    : null
  if (!richContent) return false

  event.preventDefault()
  event.clipboardData.clearData()
  writeComposerClipboardData(event.clipboardData, richContent)
  return true
}

function mergeComposerClipboardFiles(prev: ComposerAttachment[], files: readonly ComposerAttachment[]) {
  if (!files.length) return prev

  const existing = new Set(prev.map((file) => `${file.fileTokenSourceId}:${file.path}`))
  const next = [...prev]
  let changed = false

  for (const file of files) {
    const key = `${file.fileTokenSourceId}:${file.path}`
    if (existing.has(key)) continue
    existing.add(key)
    next.push(file)
    changed = true
  }

  return changed ? next : prev
}

function getComposerSelectionState(view: EditorView, key: 'ArrowUp' | 'ArrowDown', isInputHistoryActive: boolean) {
  const { doc, selection } = view.state
  // ProseMirror positions are token-based: `doc.content.size` is one past the
  // trailing block-close token, so the caret at end-of-text sits at
  // `content.size - 1` for non-empty text. Empty text only has a single
  // selectable position (`1`), which is what `Math.max(1, ...)` normalizes.
  const lastSelectablePosition = Math.max(1, doc.content.size - 1)
  const isCursorAtEnd = selection.empty && selection.from === lastSelectablePosition
  let isCursorAtHistoryBoundary = false

  if (isCursorAtEnd) {
    if (key === 'ArrowUp' && isInputHistoryActive) {
      // Replacing the draft with a history item leaves the caret at the document end.
      // Continue browsing from that unchanged position even when the item wraps visually.
      isCursorAtHistoryBoundary = true
    } else {
      const topLevelBlockIndex = selection.$head.index(0)
      const isAtDocumentEdgeBlock =
        key === 'ArrowUp' ? topLevelBlockIndex === 0 : topLevelBlockIndex === doc.childCount - 1
      const direction = key === 'ArrowUp' ? 'up' : 'down'
      isCursorAtHistoryBoundary = isAtDocumentEdgeBlock && view.endOfTextblock(direction)
    }
  }

  return {
    isAllSelected: !selection.empty && selection.from <= 1 && selection.to >= lastSelectablePosition,
    isCursorAtHistoryBoundary
  }
}

// Outlast ProseMirror's 20ms composition-end flush; keep this above its upstream delay.
const COMPOSITION_END_SETTLE_MS = 40
const COMPOSITION_END_NOTIFY_TIMER_KEY = 'composerCompositionEndNotify'

const COMPOSER_EDITING_BORDER_HIGHLIGHT_MS = 900
const COMPOSER_EDITING_BORDER_HIGHLIGHT_TIMER_KEY = 'composerEditingBorderHighlight'

interface ComposerSurfaceRootSuggestionState {
  agentSlashCommands?: readonly SlashCompletionCommand[]
  getToolLaunchers?: () => ComposerToolLauncher[]
  onRootPanelOpen?: () => void
  onToolLauncherSelect?: ComposerUnifiedPanelSelectHandler
  rootPanelLeadingItems?: readonly QuickPanelListItem[]
  rootPanelAdditionalItems?: readonly QuickPanelListItem[]
  pinnedLauncherIdSet: ReadonlySet<string>
}

interface ComposerSurfaceActionsDeps {
  compositionChangeRef: React.RefObject<((composing: boolean) => void) | undefined>
  draftResetRef: React.RefObject<boolean>
  editingSaveDisabled?: boolean
  editorRef: React.RefObject<Editor | null>
  fitContentHeight?: () => void
  frameRef?: React.RefObject<HTMLDivElement | null>
  getFooterActions: ReturnType<typeof useComposerToolDispatch>['triggers']['getFooterActions']
  getQuickPanel: ReturnType<typeof useQuickPanelSession>['getSnapshot']
  handlePaste?: (event: ClipboardEvent) => unknown
  hasCustomHeight: boolean
  inputListenersRef: React.RefObject<Set<(event?: QuickPanelInputEvent) => void>>
  isSyncingTokensRef: React.RefObject<boolean>
  lastSerializedDraftRef: React.RefObject<ComposerSerializedDraft | null>
  markdownLivePreview: boolean
  onDraftChange?: (draft: ComposerSerializedDraft) => void
  onLocateFileRange?: (path: string, location: FileLocation) => void
  onSaveEditing?: (draft: ComposerSerializedDraft) => void | Promise<void>
  onSendDraft: (draft: ComposerSerializedDraft, options?: { steer?: boolean }) => void | Promise<void>
  onTextChange: (text: string) => void
  pasteLongTextAsFile: boolean
  pasteLongTextThreshold: number
  pendingLocalTextEchoRef: React.RefObject<string | null>
  pointerDownVersionRef: React.RefObject<number>
  previewInputFile?: ComposerInputFilePreviewAction
  promptVariableEditRef: React.RefObject<{ tokenId: string; started: boolean } | null>
  resetManualHeight?: () => void
  resolveKnowledgeBaseMarker?: (marker: string) => ComposerDraftToken | null | undefined
  resolveSkillMarker?: (marker: string) => ComposerDraftToken | null | undefined
  restoreDefaultHeight?: () => void
  rootSuggestionStateRef: React.RefObject<ComposerSurfaceRootSuggestionState>
  sendBlockedReason?: string
  sendDisabled: boolean
  setFiles: React.Dispatch<React.SetStateAction<ComposerAttachment[]>>
  setTimeoutTimer: ReturnType<typeof useTimer>['setTimeoutTimer']
  supportedExts: string[]
  t: TFunction
  textRef: React.RefObject<string>
  toggleEditorExpanded?: (nextState?: boolean) => void
  trackedTokenSignatureRef: React.RefObject<string>
}

function createComposerSurfaceActions(depsRef: { current: ComposerSurfaceActionsDeps }) {
  const showBlockedSendReason = () => {
    const { sendBlockedReason } = depsRef.current
    if (sendBlockedReason) {
      toast.error(sendBlockedReason)
    }
  }

  const applyComposerText = (nextText: string) => {
    const { editorRef, lastSerializedDraftRef, onDraftChange, onTextChange, pendingLocalTextEchoRef, textRef } =
      depsRef.current
    const editor = editorRef.current
    const currentText = editor && !editor.isDestroyed ? serializeComposerDocument(editor).text : textRef.current
    // Rebuilding from plain text re-tokenizes only prompt variables, so a same-text update must
    // skip the rebuild or quote/file/knowledge tokens degrade to their serialized text.
    if (nextText === currentText) return
    textRef.current = nextText
    pendingLocalTextEchoRef.current = nextText
    const nextContent = createPromptVariableContent(nextText)
    const draft = serializeComposerDocument(nextContent)
    lastSerializedDraftRef.current = draft
    if (onDraftChange) onDraftChange(draft)
    else onTextChange(nextText)
    editor?.commands.setContent(nextContent, { emitUpdate: false })
  }

  const insertFolderToken = (path: string) => {
    const editor = depsRef.current.editorRef.current
    if (!editor || editor.isDestroyed) return
    insertComposerTokenAtCursor(editor, createComposerFolderToken(path))
  }

  const focusEditor = (position?: 'start' | 'end' | 'all' | number | boolean | null) => {
    depsRef.current.editorRef.current?.commands.focus(position)
  }

  const isEditorComposing = () => depsRef.current.editorRef.current?.view.composing ?? false

  const createEditorFocusRestoreSnapshot = (): ComposerFocusRestoreSnapshot => ({
    activeElement: document.activeElement,
    pointerDownVersion: depsRef.current.pointerDownVersionRef.current
  })

  const shouldRestoreEditorFocus = (snapshot: ComposerFocusRestoreSnapshot) => {
    const { frameRef, pointerDownVersionRef } = depsRef.current
    if (pointerDownVersionRef.current !== snapshot.pointerDownVersion || !document.hasFocus()) return false

    const activeElement = document.activeElement
    return (
      activeElement === snapshot.activeElement ||
      activeElement === document.body ||
      (!!activeElement && !!frameRef?.current?.contains(activeElement))
    )
  }

  const submitDraft = (steer: boolean) => {
    const { editorRef, onSendDraft, sendDisabled } = depsRef.current
    if (sendDisabled || !editorRef.current) {
      showBlockedSendReason()
      return
    }

    const draft = serializeComposerDocument(editorRef.current)
    const focusRestoreSnapshot = createEditorFocusRestoreSnapshot()
    const sent = steer ? onSendDraft(draft, { steer: true }) : onSendDraft(draft)
    void Promise.resolve(sent).finally(() => {
      if (shouldRestoreEditorFocus(focusRestoreSnapshot)) focusEditor()
    })
  }

  const handleTextChangeFromTool = (updater: string | ((prev: string) => string)) => {
    const { editorRef, textRef } = depsRef.current
    const currentText = editorRef.current ? serializeComposerDocument(editorRef.current).text : textRef.current
    const nextText = typeof updater === 'function' ? updater(currentText) : updater
    applyComposerText(nextText)
  }

  const removeToken = (tokenId: string) => {
    const editor = depsRef.current.editorRef.current
    if (!editor || editor.isDestroyed) return
    removeComposerTokens(editor, (token) => token.id === tokenId)
    editor.commands.focus()
  }

  const handleShowPastedTextFileInInput = async (token: ComposerDraftToken, nodeViewProps: NodeViewProps) => {
    const { editorRef, setFiles, t } = depsRef.current
    const file = isPastedTextFileMetadata(token.payload) ? token.payload : undefined
    const editor = editorRef.current
    if (!file || !editor || editor.isDestroyed) return

    try {
      const fileText = await readTextFile(file.path, { detectEncoding: true })
      const position = typeof nodeViewProps.getPos === 'function' ? nodeViewProps.getPos() : undefined
      const content = fileText ? buildInsertedInlineContent(editor, fileText) : []

      if (typeof position === 'number') {
        const chain = editor
          .chain()
          .focus()
          .deleteRange({ from: position, to: position + nodeViewProps.node.nodeSize })
        if (content.length > 0) {
          chain.insertComposerLines(content)
        }
        chain.run()
      } else {
        removeComposerTokens(editor, (candidate) => candidate.id === token.id)
        if (content.length > 0) {
          editor.chain().focus().insertComposerLines(content).run()
        } else {
          editor.commands.focus()
        }
      }

      setFiles((prev) =>
        prev.filter(
          (candidate) => candidate.fileTokenSourceId !== file.fileTokenSourceId || candidate.path !== file.path
        )
      )
    } catch {
      toast.error(t('chat.input.file_error'))
    }
  }

  const insertToken = (token: ComposerDraftToken, updateOnly = false) => {
    const editor = depsRef.current.editorRef.current
    if (!editor || editor.isDestroyed) return

    if (updateOnly) updateComposerToken(editor, token)
    else insertComposerTokenAtCursor(editor, token)
  }

  const getDraft = (): ComposerSerializedDraft => {
    const { editorRef, lastSerializedDraftRef, textRef } = depsRef.current
    const editor = editorRef.current
    if (!editor || editor.isDestroyed) {
      // Callers persist the returned pair verbatim; a fabricated { text, tokens: [] } would strand
      // managed chips' prompt sentences as visible prose on the next restore.
      return lastSerializedDraftRef.current ?? { text: textRef.current, tokens: [] }
    }

    return serializeComposerDocument(editor)
  }

  const appendText = (text: string) => {
    const editor = depsRef.current.editorRef.current
    return Boolean(editor && appendComposerText(editor, text))
  }

  const replaceDraft = (draft: ComposerSerializedDraft, options?: { emitUpdate?: boolean; resetHistory?: boolean }) => {
    const {
      draftResetRef,
      editorRef,
      getQuickPanel,
      lastSerializedDraftRef,
      markdownLivePreview,
      pendingLocalTextEchoRef,
      resetManualHeight,
      textRef,
      trackedTokenSignatureRef
    } = depsRef.current
    const editor = editorRef.current
    if (!editor || editor.isDestroyed) return false

    textRef.current = draft.text
    pendingLocalTextEchoRef.current = null

    if (options?.resetHistory) {
      draftResetRef.current = true
      resetManualHeight?.()
      const panel = getQuickPanel()
      if (panel.isVisible) panel.close('external')
      const currentDraft = serializeComposerDocument(editor)
      const bothEmpty =
        currentDraft.text === '' && currentDraft.tokens.length === 0 && draft.text === '' && draft.tokens.length === 0
      if (!bothEmpty) {
        setComposerEditorContent(
          editor,
          lastSerializedDraftRef,
          createComposerDraftContent(draft, { literalFencedCode: markdownLivePreview }),
          options?.emitUpdate
        )
      }
      if (!bothEmpty || undoDepth(editor.state) > 0 || redoDepth(editor.state) > 0) {
        editor.view.updateState(
          EditorState.create({
            doc: editor.state.doc,
            plugins: editor.state.plugins,
            selection: editor.state.selection
          })
        )
        lastSerializedDraftRef.current = serializeComposerDocument(editor)
      }
    } else {
      setComposerEditorContent(
        editor,
        lastSerializedDraftRef,
        createComposerDraftContent(draft, { literalFencedCode: markdownLivePreview }),
        options?.emitUpdate
      )
    }

    trackedTokenSignatureRef.current = getTrackedTokenSignature(draft.tokens)
    return true
  }

  const createUnifiedPanelOptions = ({
    initialSearchText,
    inputAdapter,
    queryAnchor,
    triggerInfo,
    includePinnedLaunchers = false
  }: {
    initialSearchText?: string
    inputAdapter?: QuickPanelInputAdapter
    queryAnchor?: number
    triggerInfo?: QuickPanelTriggerInfo
    includePinnedLaunchers?: boolean
  }): QuickPanelOpenOptions => {
    const { getQuickPanel, rootSuggestionStateRef, t } = depsRef.current
    const {
      getToolLaunchers,
      onToolLauncherSelect,
      pinnedLauncherIdSet,
      rootPanelAdditionalItems,
      rootPanelLeadingItems
    } = rootSuggestionStateRef.current
    const launchers = getToolLaunchers?.() ?? []
    const isButtonRoot = (triggerInfo?.type ?? 'button') === 'button'

    return createUnifiedQuickPanelOpenOptions(launchers, {
      onToolLauncherSelect,
      inputAdapter,
      quickPanel: getQuickPanel(),
      title: t('settings.quickPanel.title'),
      leadingItems: rootPanelLeadingItems,
      additionalItems: rootPanelAdditionalItems,
      queryAnchor,
      triggerInfo,
      initialSearchText,
      excludedLauncherIds: isButtonRoot && !includePinnedLaunchers ? pinnedLauncherIdSet : undefined
    })
  }

  const openUnifiedComposerPanel = ({
    initialSearchText,
    inputAdapter,
    queryAnchor,
    onClose,
    triggerInfo
  }: {
    initialSearchText?: string
    inputAdapter?: QuickPanelInputAdapter
    queryAnchor?: number
    onClose?: QuickPanelOpenOptions['onClose']
    triggerInfo: QuickPanelTriggerInfo
  }) => {
    const { getFooterActions, getQuickPanel, rootSuggestionStateRef } = depsRef.current
    const { onRootPanelOpen } = rootSuggestionStateRef.current
    if (triggerInfo.type === 'button' && onRootPanelOpen) startTransition(onRootPanelOpen)
    const options = createUnifiedPanelOptions({
      initialSearchText,
      inputAdapter,
      queryAnchor,
      triggerInfo
    })
    getQuickPanel().open({ ...options, onClose, footerActions: getFooterActions(options.symbol) })
  }

  const openUnifiedComposerLauncherSubmenu = ({
    inputAdapter,
    launcherId,
    queryAnchor,
    searchText,
    triggerInfo
  }: {
    inputAdapter?: QuickPanelInputAdapter
    launcherId: string
    queryAnchor?: number
    searchText?: string
    triggerInfo?: QuickPanelTriggerInfo
  }) => {
    const quickPanel = depsRef.current.getQuickPanel()
    // Opening a specific launcher is an explicit request, so it should not be filtered out by
    // the pinned-launcher dedup that applies to the browsable root panel.
    const rootPanelOptions = createUnifiedPanelOptions({
      initialSearchText: searchText,
      inputAdapter,
      queryAnchor,
      triggerInfo,
      includePinnedLaunchers: true
    })
    const launcherItem = rootPanelOptions.list.find((item) => item.id === launcherId)
    if (!launcherItem?.isMenu || launcherItem.disabled) return false

    launcherItem.action?.({
      action: 'click',
      context: { ...quickPanel, triggerInfo: rootPanelOptions.triggerInfo },
      item: launcherItem,
      parentPanel: rootPanelOptions,
      queryAnchor,
      searchText,
      inputAdapter
    })
    return true
  }

  const activateFilePreview: ComposerInputFilePreviewAction = (input) => {
    return depsRef.current.previewInputFile?.(input)
  }

  const locateFileRange = (path: string, location: FileLocation) => {
    depsRef.current.onLocateFileRange?.(path, location)
  }

  // ProseMirror may finish composition without another document update, leaving the quick panel
  // unaware that it can read the committed query.
  const scheduleCompositionEndInputNotify = () => {
    const { compositionChangeRef, editorRef, inputListenersRef, isSyncingTokensRef, setTimeoutTimer } = depsRef.current
    setTimeoutTimer(
      COMPOSITION_END_NOTIFY_TIMER_KEY,
      () => {
        const editor = editorRef.current
        if (!editor || editor.isDestroyed) {
          compositionChangeRef.current?.(false)
          return
        }
        // Typing fast enough starts the next composition before this fires; announcing "not composing"
        // then would run the close checks against a half-typed pinyin.
        if (editor.view.composing) return
        compositionChangeRef.current?.(false)
        inputListenersRef.current.forEach((listener) =>
          listener({ isComposing: false, cause: isSyncingTokensRef.current ? 'state-sync' : 'user-input' })
        )
      },
      COMPOSITION_END_SETTLE_MS
    )
  }

  const handleEditorPaste = (view: EditorView, event: ClipboardEvent) => {
    const {
      fitContentHeight,
      handlePaste,
      pasteLongTextAsFile,
      pasteLongTextThreshold,
      promptVariableEditRef,
      resolveKnowledgeBaseMarker,
      resolveSkillMarker,
      setFiles,
      supportedExts
    } = depsRef.current
    const pastedText = event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || ''
    const pastedHtml = event.clipboardData?.getData('text/html') || ''
    fitContentHeight?.()
    const editor = (view.dom as TiptapEditorHTMLElement).editor
    const shouldDelegateToFileHandler = shouldHandleClipboardFiles(event.clipboardData, supportedExts)
    const selectedPromptVariable = editor ? getSelectedPromptVariableToken(editor) : null
    if (editor && selectedPromptVariable && pastedText && !shouldDelegateToFileHandler) {
      event.preventDefault()
      updateSelectedPromptVariableToken(editor, pastedText)
      promptVariableEditRef.current = { tokenId: selectedPromptVariable.token.id, started: true }
      return true
    }

    const shouldDelegateLongTextPaste = shouldDelegateLongTextPasteToFileHandler(
      pastedText,
      supportedExts,
      pasteLongTextAsFile,
      pasteLongTextThreshold
    )

    const pasteOptions = {
      inlineLongText: !shouldDelegateLongTextPaste,
      longTextThreshold: pasteLongTextThreshold,
      literalFencedCode: editor ? hasMarkdownLivePreview(editor.state) : false,
      insertionState: editor?.state,
      promptVariableStartIndex: editor ? getNextPromptVariableIndex(editor) : 0,
      resolveSkillMarker,
      resolveKnowledgeBaseMarker
    }

    if (
      editor &&
      !shouldDelegateToFileHandler &&
      (!pastedText || !isMarkdownFencedCodePosition(editor.state, editor.state.selection.from))
    ) {
      const clipboardPasteOverride =
        getComposerClipboardPasteOverride(
          readComposerClipboardFragmentFromDataTransfer(event.clipboardData),
          pasteOptions
        ) ?? getComposerClipboardPasteOverride(readComposerClipboardFragmentFromSessionCache(pastedText), pasteOptions)

      // Flattening a rich draft to a text file would discard the restored tokens and attachments.
      if (
        clipboardPasteOverride &&
        (!shouldDelegateLongTextPaste ||
          clipboardPasteOverride.content.some((node) => node.type === COMPOSER_TOKEN_NODE_NAME))
      ) {
        event.preventDefault()
        insertComposerPastedContent(editor, clipboardPasteOverride.content)
        if (clipboardPasteOverride.files.length > 0) {
          setFiles((prev) => mergeComposerClipboardFiles(prev, clipboardPasteOverride.files))
        }
        return true
      }
    }

    if (shouldDelegateToFileHandler || shouldDelegateLongTextPaste) {
      event.preventDefault()
      void handlePaste?.(event)
      return true
    }

    const plainTextOverride = getComposerPlainTextPasteOverride(pastedText, pasteOptions)

    if (plainTextOverride !== null && editor) {
      event.preventDefault()
      insertComposerPastedContent(editor, plainTextOverride)
      return true
    }

    if (!pastedText && pastedHtml.includes('data-composer-token')) {
      event.preventDefault()
      return true
    }

    if (!pastedText && hasClipboardFiles(event.clipboardData)) {
      event.preventDefault()
      void handlePaste?.(event)
      return true
    }

    void handlePaste?.(event)
    return false
  }

  const sendDraft = () => {
    const { editorRef, onSendDraft, sendDisabled } = depsRef.current
    const editor = editorRef.current
    if (!editor) return
    if (sendDisabled) {
      showBlockedSendReason()
      return
    }
    const draft = serializeComposerDocument(editor)
    const focusRestoreSnapshot = createEditorFocusRestoreSnapshot()
    void Promise.resolve(onSendDraft(draft)).finally(() => {
      if (shouldRestoreEditorFocus(focusRestoreSnapshot)) focusEditor()
    })
  }

  const saveEditingDraft = () => {
    const { editingSaveDisabled, editorRef, onSaveEditing, sendDisabled } = depsRef.current
    const editor = editorRef.current
    if (!editor || !onSaveEditing) return
    if (editingSaveDisabled ?? sendDisabled) {
      showBlockedSendReason()
      return
    }
    void onSaveEditing(serializeComposerDocument(editor))
  }

  const handleExpandControlClick = () => {
    const { hasCustomHeight, restoreDefaultHeight, toggleEditorExpanded } = depsRef.current
    if (hasCustomHeight) {
      restoreDefaultHeight?.()
      return
    }

    toggleEditorExpanded?.()
  }

  return {
    showBlockedSendReason,
    insertFolderToken,
    focusEditor,
    isEditorComposing,
    submitDraft,
    handleTextChangeFromTool,
    removeToken,
    handleShowPastedTextFileInInput,
    insertToken,
    getDraft,
    appendText,
    replaceDraft,
    createUnifiedPanelOptions,
    openUnifiedComposerPanel,
    openUnifiedComposerLauncherSubmenu,
    activateFilePreview,
    locateFileRange,
    scheduleCompositionEndInputNotify,
    handleEditorPaste,
    sendDraft,
    saveEditingDraft,
    handleExpandControlClick
  }
}

export default function ComposerSurfaceRuntime({
  text,
  onTextChange,
  onDraftChange,
  onCompositionChange,
  tokens,
  draftTokens,
  managedTokenKinds,
  onTokensChange,
  placeholder,
  promptSuggestion,
  onDismissPromptSuggestion,
  sendMessageShortcut: _sendMessageShortcut,
  steerShortcut,
  sendDisabled,
  sendBlockedReason,
  isLoading,
  onSendDraft,
  onPause,
  onShiftTab,
  supportedExts,
  setFiles,
  previewInputFile,
  onLocateFileRange,
  filesCount,
  isExpanded,
  onExpandedChange,
  quickPanelEnabled: enableQuickPanel,
  enableDragDrop,
  enableSpellCheck,
  editable = true,
  fontSize,
  narrowMode,
  railGutterPx,
  sidePaddingPx = COMPOSER_SIDE_PADDING_PX,
  onFocus,
  onInputAdapterChange,
  onFocusTargetChange,
  onVoiceTargetInteraction,
  voiceTarget,
  onActionsChange,
  isInputHistoryActive = false,
  onInputHistoryNavigate,
  editingState,
  editingFollowup,
  getToolLaunchers,
  toolLaunchersVersion,
  resolveSkillMarker,
  resolveKnowledgeBaseMarker,
  suggestionSources = EMPTY_SUGGESTION_SOURCES,
  agentSlashCommands,
  queueContent,
  rootPanelLeadingItems,
  rootPanelAdditionalItems,
  onRootPanelOpen,
  onToolLauncherSelect,
  renderLeftControls,
  renderAboveControls,
  renderBelowControls,
  topContent,
  embedded = false,
  compactWhenSingleLine = false,
  markdownLivePreview = false,
  renderCompactControls,
  sendAccessory,
  renderPrimaryAction,
  deferQuickPanel = false,
  initialTextSelection,
  deferredIntent
}: ComposerSurfaceProps) {
  const minimalHome = useIsMinimalHome()
  const [editorReady, setEditorReady] = useState(!deferQuickPanel)
  const quickPanelReady = !deferQuickPanel || editorReady
  const [preferredSendMessageShortcut] = usePreference('chat.input.send_message_shortcut')
  const sendMessageShortcut = _sendMessageShortcut ?? resolveSendShortcut(preferredSendMessageShortcut)
  const [historyRecall] = usePreference('chat.input.history_recall')
  const [preferredNewlineShortcut] = usePreference('chat.input.newline_shortcut')
  const newlineShortcut = resolveNewlineShortcut(preferredNewlineShortcut, sendMessageShortcut)
  const [pasteLongTextAsFile] = usePreference('chat.input.paste_long_text_as_file')
  const [pasteLongTextThreshold] = usePreference('chat.input.paste_long_text_threshold')
  const { t } = useTranslation()
  const quickPanel = useQuickPanelSession()
  const { getSnapshot: getQuickPanel } = quickPanel
  const layerActive = useComposerLayerActive()
  const quickPanelEnabled = enableQuickPanel && layerActive
  const suggestionPanelActiveRef = useRef(quickPanelEnabled)
  const previousLayerActiveRef = useRef(layerActive)
  const {
    triggers: { getFooterActions }
  } = useComposerToolDispatch()
  const pinnedLauncherIds = useComposerPinnedTools()
  const pinnedLauncherIdSet = useMemo(() => new Set(pinnedLauncherIds), [pinnedLauncherIds])
  const [composing, setComposing] = useState(false)
  const compositionChangeRef = useLatest(onCompositionChange)
  const promptSuggestionRef = useRef({ text: promptSuggestion, dismiss: onDismissPromptSuggestion })
  const { setTimeoutTimer, clearTimeoutTimer } = useTimer()
  const [isEditingBorderHighlighted, setEditingBorderHighlighted] = useState(false)
  const editorRef = useRef<Editor | null>(null)
  const textRef = useRef(text)
  const pendingLocalTextEchoRef = useRef<string | null>(null)
  const draftResetRef = useRef(false)
  // The most recent full document serialization; served by getDraft() once the editor is gone.
  const lastSerializedDraftRef = useRef<ComposerSerializedDraft | null>(null)
  const inputListenersRef = useRef(new Set<(event?: QuickPanelInputEvent) => void>())
  const isSyncingTokensRef = useRef(false)
  const trackedTokenSignatureRef = useRef('')
  const tokenByIdRef = useRef(new Map<string, ComposerDraftToken>())
  const sendDisabledRef = useRef(sendDisabled)
  const sendBlockedReasonRef = useRef(sendBlockedReason)
  const sendMessageShortcutRef = useRef(sendMessageShortcut)
  const historyRecallRef = useRef(historyRecall)
  const newlineShortcutRef = useRef(newlineShortcut)
  const steerShortcutRef = useRef(steerShortcut)
  const markdownLivePreviewRef = useRef(markdownLivePreview)
  // A surface can render outside CodeStyleProvider and then keeps the default code colors.
  const codeBlockStyle = use(CodeStyleContext)?.codeBlockStyle
  const setFilesRef = useRef(setFiles)
  const onSendDraftRef = useRef(onSendDraft)
  const onShiftTabRef = useRef(onShiftTab)
  const isInputHistoryActiveRef = useRef(isInputHistoryActive)
  const onInputHistoryNavigateRef = useRef(onInputHistoryNavigate)
  const promptVariableEditRef = useRef<{ tokenId: string; started: boolean } | null>(null)
  const promptVariableCompositionRef = useRef<{ tokenId: string; text: string } | null>(null)
  const promptVariableSkipTextInputRef = useRef<{ tokenId: string; text: string } | null>(null)
  const isExpandedRef = useRef(isExpanded)
  const pointerDownVersionRef = useRef(0)
  const filesCountRef = useRef(filesCount)
  const managedTokenKindSet = useMemo(() => new Set(managedTokenKinds), [managedTokenKinds])
  const rootPanelOpenRefreshRequestedRef = useRef(false)
  const unifiedPanelListRefreshKeyRef = useRef<
    | {
        signature: string
        leadingItems?: readonly QuickPanelListItem[]
        additionalItems?: readonly QuickPanelListItem[]
      }
    | undefined
  >(undefined)
  // Per-pluginKey record of the last generation the source itself was active at.
  // Read by onExit so a stale exit cannot borrow another source's active generation
  // (e.g. when two root sources' onActiveChange/onExit interleave across microtasks).
  const lastActiveRootSuggestionSessionGenByPluginKeyRef = useRef<Record<string, number>>({})
  const activeRootSuggestionSessionRef = useRef<{ pluginKey: string; generation: number; exit: () => void } | null>(
    null
  )
  const pendingRootSuggestionExitRef = useRef<{ pluginKey: string; generation: number } | null>(null)
  const refreshSlashCompletionRef = useRef<(() => void) | undefined>(undefined)
  const hasAgentSlashCompletion = agentSlashCommands !== undefined
  const rootSuggestionStateRef = useLatest<ComposerSurfaceRootSuggestionState>({
    agentSlashCommands,
    getToolLaunchers,
    onRootPanelOpen,
    onToolLauncherSelect,
    rootPanelLeadingItems,
    rootPanelAdditionalItems,
    pinnedLauncherIdSet
  })

  const editingHighlightKey = editingState?.highlightKey
  const onSaveEditing = editingState?.onSave

  const [surfaceDepsRef] = useState<{ current: ComposerSurfaceActionsDeps }>(() => ({
    current: {
      compositionChangeRef,
      draftResetRef,
      editingSaveDisabled: editingState?.saveDisabled,
      editorRef,
      getFooterActions,
      getQuickPanel,
      hasCustomHeight: false,
      inputListenersRef,
      isSyncingTokensRef,
      lastSerializedDraftRef,
      markdownLivePreview,
      onDraftChange,
      onLocateFileRange,
      onSaveEditing,
      onSendDraft,
      onTextChange,
      pasteLongTextAsFile,
      pasteLongTextThreshold,
      pendingLocalTextEchoRef,
      pointerDownVersionRef,
      previewInputFile,
      promptVariableEditRef,
      resolveKnowledgeBaseMarker,
      resolveSkillMarker,
      rootSuggestionStateRef,
      sendBlockedReason,
      sendDisabled,
      setFiles,
      setTimeoutTimer,
      supportedExts,
      t,
      textRef,
      trackedTokenSignatureRef
    }
  }))
  const [surfaceActions] = useState(() => createComposerSurfaceActions(surfaceDepsRef))

  useLayoutEffect(() => {
    promptSuggestionRef.current = { text: promptSuggestion, dismiss: onDismissPromptSuggestion }
    isExpandedRef.current = isExpanded
    filesCountRef.current = filesCount
    sendDisabledRef.current = sendDisabled
    sendBlockedReasonRef.current = sendBlockedReason
    sendMessageShortcutRef.current = sendMessageShortcut
    historyRecallRef.current = historyRecall
    newlineShortcutRef.current = newlineShortcut
    steerShortcutRef.current = steerShortcut
    markdownLivePreviewRef.current = markdownLivePreview
    setFilesRef.current = setFiles
    onSendDraftRef.current = onSendDraft
    onShiftTabRef.current = onShiftTab
    isInputHistoryActiveRef.current = isInputHistoryActive
    onInputHistoryNavigateRef.current = onInputHistoryNavigate
  }, [
    historyRecall,
    filesCount,
    steerShortcut,
    markdownLivePreview,
    isExpanded,
    isInputHistoryActive,
    newlineShortcut,
    onDismissPromptSuggestion,
    onInputHistoryNavigate,
    onSendDraft,
    onShiftTab,
    promptSuggestion,
    sendBlockedReason,
    sendDisabled,
    sendMessageShortcut,
    setFiles
  ])

  useLayoutEffect(() => {
    suggestionPanelActiveRef.current = quickPanelEnabled
    return () => {
      suggestionPanelActiveRef.current = false
    }
  }, [quickPanelEnabled])

  useLayoutEffect(() => {
    if (previousLayerActiveRef.current === layerActive) return
    previousLayerActiveRef.current = layerActive
    const panel = getQuickPanel()
    if (panel.isVisible) panel.close('composer_override')
  }, [getQuickPanel, layerActive])

  // A parent can replace the draft in its layout effect. Ignore that commit's stale text and tokens.
  useLayoutEffect(() => {
    draftResetRef.current = false
  })

  useEffect(() => {
    if (!draftResetRef.current) textRef.current = text
  }, [text])

  useEffect(() => {
    tokenByIdRef.current = new Map(tokens.map((token) => [token.id, token]))
  }, [tokens])

  useEffect(() => {
    const handlePointerDown = () => {
      pointerDownVersionRef.current += 1
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [])

  useEffect(() => {
    if (editingHighlightKey === undefined) {
      setEditingBorderHighlighted(false)
      return
    }

    setEditingBorderHighlighted(true)

    return setTimeoutTimer(
      COMPOSER_EDITING_BORDER_HIGHLIGHT_TIMER_KEY,
      () => setEditingBorderHighlighted(false),
      COMPOSER_EDITING_BORDER_HIGHLIGHT_MS
    )
  }, [editingHighlightKey, setTimeoutTimer])

  const pasteHandlerOptions = useMemo(
    () => ({
      supportedExts,
      setFiles,
      onResize: undefined,
      onFolderPathPasted: surfaceActions.insertFolderToken,
      pasteLongTextAsFile,
      pasteLongTextThreshold,
      t
    }),
    [supportedExts, setFiles, surfaceActions, pasteLongTextAsFile, pasteLongTextThreshold, t]
  )

  const { handlePaste } = usePasteHandler(pasteHandlerOptions)

  const { handleDragEnter, handleDragLeave, handleDragOver, handleDrop, isDragging } = useFileDragDrop({
    supportedExts,
    setFiles,
    onFolderPathDropped: surfaceActions.insertFolderToken,
    onTextDropped: (droppedText) => {
      const editor = editorRef.current
      if (!editor) return
      editor.chain().focus().insertComposerLines(buildInsertedInlineContent(editor, droppedText)).run()
    },
    enabled: enableDragDrop,
    t
  })

  const {
    compactEditorContentStyle,
    compactFrameStyle,
    fitContentHeight,
    editorContentStyle,
    frameRef,
    frameStyle,
    handleResizeKeyDown,
    handleTransitionEnd,
    hasCustomHeight,
    isResizing: isEditorResizing,
    maxHeight: editorMaxHeight,
    minHeight: editorMinHeight,
    resizeHandleValue,
    resetManualHeight,
    restoreDefaultHeight,
    startResize: startEditorResize,
    toggleExpanded: toggleEditorExpanded
  } = useComposerEditorFrameSizing({
    fontSize,
    isExpanded,
    onExpandedChange,
    focusEditor: surfaceActions.focusEditor,
    setTimeoutTimer
  })
  const { isCompact, requestMeasurement: requestCompactMeasurement } = useCompactComposerPresentation({
    enabled: compactWhenSingleLine && !hasCustomHeight,
    frameRef,
    isComposing: surfaceActions.isEditorComposing
  })

  useLayoutEffect(() => {
    surfaceDepsRef.current = {
      compositionChangeRef,
      draftResetRef,
      editingSaveDisabled: editingState?.saveDisabled,
      editorRef,
      fitContentHeight,
      frameRef,
      getFooterActions,
      getQuickPanel,
      handlePaste,
      hasCustomHeight,
      inputListenersRef,
      isSyncingTokensRef,
      lastSerializedDraftRef,
      markdownLivePreview,
      onDraftChange,
      onLocateFileRange,
      onSaveEditing,
      onSendDraft,
      onTextChange,
      pasteLongTextAsFile,
      pasteLongTextThreshold,
      pendingLocalTextEchoRef,
      pointerDownVersionRef,
      previewInputFile,
      promptVariableEditRef,
      resetManualHeight,
      resolveKnowledgeBaseMarker,
      resolveSkillMarker,
      restoreDefaultHeight,
      rootSuggestionStateRef,
      sendBlockedReason,
      sendDisabled,
      setFiles,
      setTimeoutTimer,
      supportedExts,
      t,
      textRef,
      toggleEditorExpanded,
      trackedTokenSignatureRef
    }
  }, [
    compositionChangeRef,
    editingState?.saveDisabled,
    fitContentHeight,
    frameRef,
    getFooterActions,
    getQuickPanel,
    handlePaste,
    hasCustomHeight,
    markdownLivePreview,
    onDraftChange,
    onLocateFileRange,
    onSaveEditing,
    onSendDraft,
    onTextChange,
    pasteLongTextAsFile,
    pasteLongTextThreshold,
    previewInputFile,
    resetManualHeight,
    resolveKnowledgeBaseMarker,
    resolveSkillMarker,
    restoreDefaultHeight,
    rootSuggestionStateRef,
    sendBlockedReason,
    sendDisabled,
    setFiles,
    setTimeoutTimer,
    supportedExts,
    surfaceDepsRef,
    t,
    toggleEditorExpanded
  ])

  const compactMeasurementInputsRef = useRef({
    draftTokens,
    fontSize,
    text,
    tokens
  })

  useEffect(() => {
    const previousInputs = compactMeasurementInputsRef.current
    const inputsChanged =
      previousInputs.draftTokens !== draftTokens ||
      previousInputs.fontSize !== fontSize ||
      previousInputs.text !== text ||
      previousInputs.tokens !== tokens

    compactMeasurementInputsRef.current = {
      draftTokens,
      fontSize,
      text,
      tokens
    }
    if (inputsChanged) requestCompactMeasurement()
  }, [draftTokens, fontSize, requestCompactMeasurement, text, tokens])
  const toggleEditorExpandedRef = useRef(toggleEditorExpanded)

  useLayoutEffect(() => {
    toggleEditorExpandedRef.current = toggleEditorExpanded
  }, [toggleEditorExpanded])

  useLayoutEffect(() => {
    refreshSlashCompletionRef.current?.()
  }, [agentSlashCommands, toolLaunchersVersion])

  const rootSuggestionSources = useMemo<ComposerSuggestionSource[]>(
    () =>
      ROOT_QUICK_PANEL_TRIGGER_SOURCES.map(({ char, pluginKey }) => ({
        pluginKey,
        char,
        title: t('settings.quickPanel.title'),
        renderMode: 'headless',
        allowedPrefixes: ROOT_QUICK_PANEL_ALLOWED_PREFIXES,
        allowSpaces: hasAgentSlashCompletion && char === ComposerPanelSymbol.Root,
        items: () => [],
        onActiveChange: function updateSuggestion({ editor, query, range, text, exit }) {
          if (!suggestionPanelActiveRef.current) return
          refreshSlashCompletionRef.current = undefined
          const { agentSlashCommands, getToolLaunchers, onRootPanelOpen } = rootSuggestionStateRef.current
          const quickPanel = getQuickPanel()
          const { cursorOffset, queryAnchor, textBeforeTrigger, triggerText } = getComposerSuggestionTriggerContext(
            editor,
            {
              range,
              query,
              text,
              triggerChar: char
            }
          )

          if (
            !hasComposerQuickPanelTriggerBoundary(textBeforeTrigger) ||
            cursorOffset !== queryAnchor + triggerText.length
          ) {
            const activeRootSuggestionSession = activeRootSuggestionSessionRef.current
            const canCloseRootPanel =
              !activeRootSuggestionSession || activeRootSuggestionSession.pluginKey === pluginKey

            if (canCloseRootPanel) {
              activeRootSuggestionSessionRef.current = null
              pendingRootSuggestionExitRef.current = null
              rootPanelOpenRefreshRequestedRef.current = false

              if (
                quickPanel.isVisible &&
                (quickPanel.symbol === ComposerPanelSymbol.Root || quickPanel.symbol === COMMAND_COMPLETION_PANEL)
              ) {
                quickPanel.close('input_prefix_invalid')
              }
            }
            return
          }

          const lastActiveGenForThisPluginKey =
            (lastActiveRootSuggestionSessionGenByPluginKeyRef.current[pluginKey] ?? 0) + 1
          const pendingRootSuggestionExit = pendingRootSuggestionExitRef.current
          // "Restart" means: I exited (pending records that) and no one — including
          // myself — has activated me since. So pending.generation must equal the
          // last active gen I observed before this onActiveChange increments it.
          const isRestartingExitedRootSource =
            pendingRootSuggestionExit != null &&
            pendingRootSuggestionExit.pluginKey === pluginKey &&
            pendingRootSuggestionExit.generation === lastActiveGenForThisPluginKey - 1
          if (isRestartingExitedRootSource) {
            pendingRootSuggestionExitRef.current = null
          }

          lastActiveRootSuggestionSessionGenByPluginKeyRef.current[pluginKey] = lastActiveGenForThisPluginKey
          activeRootSuggestionSessionRef.current = {
            pluginKey,
            generation: lastActiveGenForThisPluginKey,
            exit
          }

          const triggerInfo = {
            type: 'input',
            position: queryAnchor,
            originalText: triggerText
          } as const

          if (!rootPanelOpenRefreshRequestedRef.current || isRestartingExitedRootSource) {
            rootPanelOpenRefreshRequestedRef.current = true
            if (onRootPanelOpen) startTransition(onRootPanelOpen)
          }

          const isCommandQuery = agentSlashCommands && char === ComposerPanelSymbol.Root && !textBeforeTrigger.trim()
          if (isCommandQuery) {
            refreshSlashCompletionRef.current = () => {
              if (!query) return
              const panel = getQuickPanel()
              if (
                editor.isDestroyed ||
                editor.state.selection.from !== range.to ||
                editor.state.doc.textBetween(range.from, range.to) !== triggerText ||
                (panel.isVisible &&
                  (panel.triggerInfo?.type !== 'input' ||
                    (panel.symbol !== ComposerPanelSymbol.Root && panel.symbol !== COMMAND_COMPLETION_PANEL)))
              ) {
                return
              }
              updateSuggestion({ editor, query, range, text, items: [], exit })
            }
          }
          // A catalog refresh must not reactivate a slash query the user dismissed.
          const onClose: QuickPanelOpenOptions['onClose'] = ({ action }) => {
            if (action === 'esc' || action === 'outsideclick' || action === 'screenshot') exit()
          }
          const completion = isCommandQuery && query ? getSlashCompletion(agentSlashCommands, query, t) : undefined
          // QuickPanel rejects root queries inside a word. Close any stale completion without reopening the root.
          const invalidRootQuery =
            isCommandQuery && !completion && /\S/.test(getComposerInputText(editor).charAt(cursorOffset))
          if (completion || /\s/.test(query) || query.includes(char) || invalidRootQuery) {
            if (!completion?.items.length) {
              if (
                quickPanel.isVisible &&
                quickPanel.triggerInfo?.type === 'input' &&
                (quickPanel.symbol === ComposerPanelSymbol.Root || quickPanel.symbol === COMMAND_COMPLETION_PANEL)
              ) {
                quickPanel.close('input_prefix_invalid')
              }
              return
            }

            const nextNode = editor.state.doc.resolve(range.to).nodeAfter
            const nextText = nextNode?.isText ? (nextNode.text ?? '') : ''
            const suffix = nextText.match(/^\S+/)?.[0] ?? ''
            const isExactCommand = completion.items.length === 1 && completion.items[0].value === triggerText
            const appendSpace = isExactCommand && !/^\s/.test(nextText.slice(suffix.length))
            const launchers = getToolLaunchers?.()
            quickPanel.open({
              title: t('chat.input.slash_commands.title'),
              list: completion.items.map(({ value, description, skill }) => {
                const launcher = launchers?.find(({ id }) => id === `slash-command:${value}`)
                const token = skill ? createComposerSkillCommandToken(value, description) : undefined
                return {
                  id: value,
                  label: token?.label ?? launcher?.label ?? value.replace(/^\//, ''),
                  description: launcher?.description ?? description,
                  icon: token ? <ToolCase size={16} /> : (launcher?.icon ?? <Command size={16} />),
                  action: () => {
                    if (!editor.state.selection.empty || editor.state.selection.from !== range.to) return
                    const separator = token && nextText[suffix.length] === ' ' ? 1 : 0
                    editor
                      .chain()
                      .focus()
                      .setMeta(COMPOSER_SUPPRESS_SUGGESTION_META, true)
                      .insertContentAt(
                        { from: range.from + completion.offset, to: range.to + suffix.length + separator },
                        token
                          ? [createComposerTokenContent(token), { type: 'text', text: ' ' }]
                          : [{ type: 'text', text: appendSpace ? `${value} ` : value }]
                      )
                      .run()
                  }
                }
              }),
              symbol: COMMAND_COMPLETION_PANEL,
              triggerInfo,
              manageListExternally: true,
              onClose
            })
            return
          }

          // The open root already refreshes its list in place. Reopening the same query resets keyboard selection.
          if (
            quickPanel.isVisible &&
            quickPanel.symbol === ComposerPanelSymbol.Root &&
            quickPanel.triggerInfo?.type === 'input' &&
            quickPanel.triggerInfo.position === queryAnchor &&
            quickPanel.triggerInfo.originalText === triggerText
          )
            return

          surfaceActions.openUnifiedComposerPanel({
            inputAdapter: createComposerInputAdapter(editor),
            queryAnchor,
            onClose: isCommandQuery ? onClose : undefined,
            triggerInfo
          })
        },
        onKeyDown: ({ event }) => {
          if (!suggestionPanelActiveRef.current) return false
          const { agentSlashCommands } = rootSuggestionStateRef.current
          const quickPanel = getQuickPanel()
          if (
            isExactCommandCompletionPanel(quickPanel, agentSlashCommands) &&
            !shouldDispatchToExactCommandPanel(event)
          )
            return false
          return quickPanel.dispatchKeyDown(event) ?? false
        },
        onExit: () => {
          if (char === ComposerPanelSymbol.Root) refreshSlashCompletionRef.current = undefined
          const panelGeneration = getQuickPanel().getPanelGeneration()
          // Read this pluginKey's own last-active generation. @tiptap/suggestion
          // only fires onExit when prev.active was true, so this should be at
          // least 1; ?? 0 is a defensive fallback for the type system, not a
          // reachable state.
          const lastActiveGenForThisPluginKey = lastActiveRootSuggestionSessionGenByPluginKeyRef.current[pluginKey] ?? 0
          const exitingRootSuggestionSession = { pluginKey, generation: lastActiveGenForThisPluginKey }
          pendingRootSuggestionExitRef.current = exitingRootSuggestionSession

          window.setTimeout(() => {
            const activeRootSuggestionSession = activeRootSuggestionSessionRef.current
            const isExitingSessionStillActive =
              !activeRootSuggestionSession ||
              (activeRootSuggestionSession.pluginKey === exitingRootSuggestionSession.pluginKey &&
                activeRootSuggestionSession.generation === exitingRootSuggestionSession.generation)

            if (!isExitingSessionStillActive) {
              if (
                pendingRootSuggestionExitRef.current?.pluginKey === exitingRootSuggestionSession.pluginKey &&
                pendingRootSuggestionExitRef.current.generation === exitingRootSuggestionSession.generation
              ) {
                pendingRootSuggestionExitRef.current = null
              }
              return
            }

            activeRootSuggestionSessionRef.current = null
            rootPanelOpenRefreshRequestedRef.current = false
            if (
              pendingRootSuggestionExitRef.current?.pluginKey === exitingRootSuggestionSession.pluginKey &&
              pendingRootSuggestionExitRef.current.generation === exitingRootSuggestionSession.generation
            ) {
              pendingRootSuggestionExitRef.current = null
            }

            const quickPanel = getQuickPanel()
            if (
              suggestionPanelActiveRef.current &&
              quickPanel.getPanelGeneration() === panelGeneration &&
              quickPanel.isVisible &&
              (quickPanel.symbol === ComposerPanelSymbol.Root || quickPanel.symbol === COMMAND_COMPLETION_PANEL)
            ) {
              quickPanel.close()
            }
          }, 0)
        }
      })),
    [getQuickPanel, hasAgentSlashCompletion, rootSuggestionStateRef, surfaceActions, t]
  )

  const quickPanelSuggestionSources = useMemo<ComposerSuggestionSource[]>(
    () =>
      suggestionSources.map((source) => ({
        ...source,
        renderMode: 'headless',
        onActiveChange: (options) => {
          if (!suggestionPanelActiveRef.current) return
          source.onActiveChange?.(options)

          const quickPanel = getQuickPanel()
          const { cursorOffset, queryAnchor, textBeforeTrigger, triggerText } = getComposerSuggestionTriggerContext(
            options.editor,
            {
              range: options.range,
              query: options.query,
              text: options.text,
              triggerChar: source.char
            }
          )

          if (
            !hasComposerQuickPanelTriggerBoundary(textBeforeTrigger) ||
            cursorOffset !== queryAnchor + triggerText.length
          ) {
            if (quickPanel.isVisible && quickPanel.symbol === source.char) {
              quickPanel.close('input_prefix_invalid')
            }
            return
          }

          quickPanel.open({
            title: typeof source.title === 'string' ? source.title : undefined,
            list: options.items.map((item) =>
              createComposerSuggestionQuickPanelItem(item, {
                editor: options.editor,
                query: options.query,
                range: options.range
              })
            ),
            symbol: source.char,
            pageSize: source.pageSize,
            multiple: source.multiple,
            queryAnchor,
            triggerInfo: {
              type: 'input',
              position: queryAnchor,
              originalText: triggerText
            },
            trackInputQuery: true,
            manageListExternally: true,
            // Panel dismissal does not move the editor selection out of the suggestion.
            onClose: () => options.exit()
          })
        },
        onKeyDown: (props) => {
          if (!suggestionPanelActiveRef.current) return false
          const handledByQuickPanel = getQuickPanel().dispatchKeyDown(props.event)
          if (handledByQuickPanel) return true
          return source.onKeyDown?.(props) ?? false
        },
        onExit: (options) => {
          source.onExit?.(options)
          const panelGeneration = getQuickPanel().getPanelGeneration()

          window.setTimeout(() => {
            const quickPanel = getQuickPanel()
            if (
              suggestionPanelActiveRef.current &&
              quickPanel.getPanelGeneration() === panelGeneration &&
              quickPanel.isVisible &&
              quickPanel.symbol === source.char
            ) {
              quickPanel.close()
            }
          }, 0)
        }
      })),
    [getQuickPanel, suggestionSources]
  )

  const activeSuggestionSources = useMemo(
    // Tiptap installs plugins at editor creation, including when the composer starts hidden.
    () => (enableQuickPanel ? [...rootSuggestionSources, ...quickPanelSuggestionSources] : []),
    [enableQuickPanel, rootSuggestionSources, quickPanelSuggestionSources]
  )

  const renderComposerToken = useCallback<ComposerTokenRenderer>(
    (token, { selected, nodeViewProps }) => {
      const currentToken = tokenByIdRef.current.get(token.id) ?? token
      if (currentToken.kind === 'reference' && surfaceDepsRef.current.onLocateFileRange) {
        const referenceToken = currentToken as ComposerDraftToken & { kind: 'reference' }
        return (
          <ReferenceComposerToken
            token={referenceToken}
            selected={selected}
            onLocateFileRange={surfaceActions.locateFileRange}
            onRemove={() => surfaceActions.removeToken(referenceToken.id)}
            removeLabel={t('common.delete')}
          />
        )
      }
      if (currentToken.kind !== 'file') return undefined

      const fileToken = currentToken as ComposerDraftToken & { kind: 'file' }
      const pastedTextToken = isPastedTextFileMetadata(fileToken.payload) ? fileToken : undefined
      return (
        <FileComposerToken
          token={fileToken}
          selected={selected}
          onFilePreviewActivate={previewInputFile ? surfaceActions.activateFilePreview : undefined}
          onRemove={() => surfaceActions.removeToken(fileToken.id)}
          removeLabel={t('common.delete')}
          tooltipActions={
            pastedTextToken ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto min-h-0 w-fit justify-start gap-0 border-0 p-0 text-left text-xs leading-4 font-medium text-link shadow-none hover:text-link focus-visible:border-0 focus-visible:text-link focus-visible:underline focus-visible:ring-0 focus-visible:ring-offset-0"
                onMouseDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                }}
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  void surfaceActions.handleShowPastedTextFileInInput(pastedTextToken, nodeViewProps)
                }}>
                {t('chat.input.paste_text_file')}
              </Button>
            ) : undefined
          }
        />
      )
    },
    [previewInputFile, surfaceActions, surfaceDepsRef, t]
  )

  const editorExtensions = useMemo(
    () =>
      createComposerEditorPreset({
        markdownLivePreview,
        placeholder: promptSuggestion ? '' : placeholder,
        renderToken: renderComposerToken,
        suggestionSources: activeSuggestionSources
      }),
    [activeSuggestionSources, markdownLivePreview, placeholder, promptSuggestion, renderComposerToken]
  )

  // Release any active composition lock if the runtime remounts mid-composition (e.g. preview toggle).
  useEffect(() => () => compositionChangeRef.current?.(false), [compositionChangeRef])

  const memoizedEditorProps = useMemo(
    () => ({
      attributes: {
        dir: 'auto',
        // Keep the input focusable while a send temporarily makes it read-only.
        tabindex: '0',
        class:
          'composer-tiptap box-border block w-full min-w-0 rounded-none break-words whitespace-pre-wrap text-foreground transition-none! outline-none',
        style: 'text-align: start'
      },
      handleKeyDown: (view: EditorView, event: KeyboardEvent) => {
        const isEnterPressed = (event.key === 'Enter' || event.key === 'NumpadEnter') && !event.isComposing
        const isNewlinePressed = isEnterPressed && matchesComposerShortcut(event, newlineShortcutRef.current)
        const qp = getQuickPanel()
        const { agentSlashCommands } = rootSuggestionStateRef.current
        const exactCommandPanel = isExactCommandCompletionPanel(qp, agentSlashCommands)
        if (
          (!exactCommandPanel || shouldDispatchToExactCommandPanel(event)) &&
          ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Tab', 'Enter', 'NumpadEnter', 'Escape'].includes(event.key)
        ) {
          const handled = qp.dispatchKeyDown(event)
          if (handled) return true
          // The line-break key falls through to the newline branch below even with the panel open.
          if (qp.isVisible && isEnterPressed && !isNewlinePressed) {
            event.preventDefault()
            event.stopPropagation()
            return true
          }
        }

        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const historyRecall = historyRecallRef.current
          const isHistoryShortcut = historyRecall !== 'off' && matchesHistoryRecallShortcut(event, historyRecall)
          if (
            isHistoryShortcut &&
            shouldHandleInputHistoryNavigation({
              ...getComposerSelectionState(view, event.key, isInputHistoryActiveRef.current),
              isHistoryShortcut,
              isComposing: event.isComposing,
              isQuickPanelVisible: qp.isVisible && !exactCommandPanel,
              key: event.key,
              text: textRef.current
            })
          ) {
            const direction: InputHistoryDirection = event.key === 'ArrowUp' ? 'up' : 'down'
            const handled = onInputHistoryNavigateRef.current?.(direction) ?? false
            if (handled) {
              if (exactCommandPanel) qp.close()
              event.preventDefault()
              event.stopPropagation()
              return true
            }
          }
        }

        const suggestion = promptSuggestionRef.current
        if (
          suggestion.text &&
          view.editable &&
          !textRef.current &&
          view.state.doc.content.size <= 2 &&
          !event.isComposing &&
          !view.composing &&
          !qp.isVisible
        ) {
          if (event.key === 'Escape') {
            suggestion.dismiss?.()
            event.preventDefault()
            event.stopPropagation()
            return true
          }
          if (
            (event.key === 'Tab' ||
              event.key === (getComputedStyle(view.dom).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight')) &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey
          ) {
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) editorRef.current?.commands.insertContent({ type: 'text', text: suggestion.text })
            return true
          }
        }

        if (event.key === 'Escape' && isExpandedRef.current) {
          event.stopPropagation()
          toggleEditorExpandedRef.current(false)
          return true
        }

        if (
          markdownLivePreviewRef.current &&
          (handleMarkdownCodeKey(view, event) || handleMarkdownFormatKey(view, event))
        ) {
          event.preventDefault()
          event.stopPropagation()
          return true
        }

        if (event.key === 'Tab' && !event.isComposing && (!qp.isVisible || (exactCommandPanel && event.shiftKey))) {
          const targetToken = editorRef.current
            ? selectPromptVariableToken(editorRef.current, event.shiftKey ? -1 : 1)
            : null

          if (targetToken) {
            event.preventDefault()
            event.stopPropagation()
            promptVariableEditRef.current = { tokenId: targetToken.id, started: false }
            return true
          }
          if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && onShiftTabRef.current) {
            if (!event.repeat) onShiftTabRef.current()
            event.preventDefault()
            event.stopPropagation()
            return true
          }
        }

        // Every Enter combination is resolved here, in priority order, and never falls through to
        // the base keymap: only the configured newline shortcut may end a line.
        if (isEnterPressed) {
          event.preventDefault()

          // Steer wins over send: only the agent composer passes a steer shortcut, and only while
          // streaming, so binding both to the same key means "steer the turn, don't queue".
          const steerShortcut = steerShortcutRef.current
          const isSteerPressed = !!steerShortcut && matchesComposerShortcut(event, steerShortcut)
          if (isSteerPressed || matchesComposerShortcut(event, sendMessageShortcutRef.current)) {
            // Holding the key must not send twice; holding the newline key still repeats.
            if (!event.repeat) {
              if (exactCommandPanel) qp.close()
              surfaceActions.submitDraft(isSteerPressed)
            }
            return true
          }

          if (isNewlinePressed) {
            editorRef.current?.commands.splitComposerLine()
          }
          return true
        }

        if (event.key === 'Backspace' && filesCountRef.current > 0) {
          const detach = () => {
            setFilesRef.current((prev) => prev.slice(0, -1))
            event.preventDefault()
            return true
          }
          const editor = editorRef.current
          if (!editor) {
            // Mount-frame window: the view answers keys before the passive effect assigns the
            // ref, and the merge base gated this branch on the prose term too — text present
            // means the keystroke was not aimed at the attachment.
            return textRef.current.trim().length === 0 ? detach() : false
          }
          // Emptiness needs both terms: a chip is an atom whose text lives in attributes, so a file
          // chip contributes `''` while still being content — and prose with no chip at all is
          // content too, which the painting composer produces by attaching files it never chips.
          const draft = serializeComposerDocument(editor)
          if (!draft.text.trim() && !draft.tokens.length && !hasComposerTokenBeforeSelection(editor)) {
            return detach()
          }
        }

        return false
      },
      handleTextInput: (_view, _from, _to, insertedText) => {
        const editor = editorRef.current
        if (!editor || editor.isDestroyed) return false
        const selectedPromptVariable = getSelectedPromptVariableToken(editor)
        if (!selectedPromptVariable) return false

        const composingToken = promptVariableCompositionRef.current
        if (editor.view.composing || composingToken?.tokenId === selectedPromptVariable.token.id) {
          if (composingToken) composingToken.text = insertedText || composingToken.text
          return true
        }

        const skippedTextInput = promptVariableSkipTextInputRef.current
        if (skippedTextInput?.tokenId === selectedPromptVariable.token.id && skippedTextInput.text === insertedText) {
          promptVariableSkipTextInputRef.current = null
          return true
        }

        const editState = promptVariableEditRef.current
        const shouldAppend = editState?.tokenId === selectedPromptVariable.token.id && editState.started
        const baseText = shouldAppend ? (selectedPromptVariable.token.promptText ?? '') : ''
        const nextPromptText = `${baseText}${insertedText}`
        updateSelectedPromptVariableToken(editor, nextPromptText)
        promptVariableEditRef.current = { tokenId: selectedPromptVariable.token.id, started: true }
        return true
      },
      handleDOMEvents: {
        copy: (view, event) => handleComposerCopy(view, event, tokenByIdRef.current),
        cut: (view, event) => {
          if (!handleComposerCopy(view, event, tokenByIdRef.current)) return false

          const editor = editorRef.current
          if (editor && !editor.isDestroyed && editor.isEditable) {
            editor.chain().focus().deleteSelection().run()
          }
          return true
        },
        compositionstart: () => {
          compositionChangeRef.current?.(true)
          setComposing(true)
          const editor = editorRef.current
          if (!editor || editor.isDestroyed) return false
          const selectedPromptVariable = getSelectedPromptVariableToken(editor)
          if (!selectedPromptVariable) return false

          promptVariableCompositionRef.current = { tokenId: selectedPromptVariable.token.id, text: '' }
          promptVariableEditRef.current = { tokenId: selectedPromptVariable.token.id, started: false }
          return false
        },
        compositionupdate: (_view, event) => {
          const editor = editorRef.current
          const composingToken = promptVariableCompositionRef.current
          if (!editor || editor.isDestroyed || !composingToken) return false
          const selectedPromptVariable = getSelectedPromptVariableToken(editor)
          if (selectedPromptVariable?.token.id !== composingToken.tokenId) return false

          const data = 'data' in event && typeof event.data === 'string' ? event.data : ''
          composingToken.text = data || composingToken.text
          return true
        },
        compositionend: (_view, event) => {
          setComposing(false)
          surfaceActions.scheduleCompositionEndInputNotify()
          const editor = editorRef.current
          const composingToken = promptVariableCompositionRef.current
          promptVariableCompositionRef.current = null

          if (!editor || editor.isDestroyed || !composingToken) return false
          const selectedPromptVariable = getSelectedPromptVariableToken(editor)
          if (selectedPromptVariable?.token.id !== composingToken.tokenId) return false

          const data = 'data' in event && typeof event.data === 'string' ? event.data : ''
          const nextValue = data || composingToken.text
          if (!nextValue) return true

          updateSelectedPromptVariableToken(editor, nextValue)
          promptVariableEditRef.current = { tokenId: selectedPromptVariable.token.id, started: true }
          promptVariableSkipTextInputRef.current = { tokenId: selectedPromptVariable.token.id, text: nextValue }
          return true
        }
      }
    }),
    [compositionChangeRef, getQuickPanel, rootSuggestionStateRef, surfaceActions]
  )

  const editor = useRichTextEditorKernel({
    extensions: editorExtensions,
    content: createComposerDraftContent(
      { text, tokens: resolveComposerRestoreTokens(text, draftTokens, tokens) },
      { tokenizeVariables: !deferredIntent?.preservePlainText, literalFencedCode: markdownLivePreview }
    ),
    editable,
    // Render the view synchronously: the fallback textarea unmounts in the same commit this
    // runtime mounts, so a view that attaches a frame later leaves nothing focused in between.
    immediatelyRender: true,
    enableSpellCheck,
    editorProps: memoizedEditorProps,
    handlePaste: surfaceActions.handleEditorPaste,
    onUpdate: ({ editor: updatedEditor, transaction }) => {
      requestCompactMeasurement()
      if (tokenizePromptVariablesInEditor(updatedEditor, transaction)) return

      const draft = serializeComposerDocument(updatedEditor)
      lastSerializedDraftRef.current = draft
      const nextText = draft.text
      textRef.current = nextText
      pendingLocalTextEchoRef.current = nextText
      if (onDraftChange) onDraftChange(draft)
      else onTextChange(nextText)
      const inputEventCause = isSyncingTokensRef.current ? 'state-sync' : 'user-input'
      if (!updatedEditor.view.composing && inputEventCause === 'user-input') {
        clearTimeoutTimer(COMPOSITION_END_NOTIFY_TIMER_KEY)
        compositionChangeRef.current?.(false)
      }
      inputListenersRef.current.forEach((listener) =>
        listener({ isComposing: updatedEditor.view.composing, cause: inputEventCause })
      )

      const nextTrackedTokenSignature = getTrackedTokenSignature(draft.tokens)
      if (!isSyncingTokensRef.current) {
        if (nextTrackedTokenSignature !== trackedTokenSignatureRef.current) {
          trackedTokenSignatureRef.current = nextTrackedTokenSignature
          onTokensChange(draft.tokens)
        }
      } else {
        trackedTokenSignatureRef.current = nextTrackedTokenSignature
      }
    },
    onCreate: ({ editor: createdEditor }) => {
      lastSerializedDraftRef.current = serializeComposerDocument(createdEditor)
      window.requestAnimationFrame(() => {
        startTransition(() => setEditorReady(true))
      })
    }
  })

  const editorEmpty = useEditorState({ editor, selector: ({ editor }) => editor?.isEmpty })

  useEffect(() => {
    editorRef.current = editor
  }, [editor])

  // One-shot consumers may invoke an action as soon as it is published.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    onActionsChange?.({
      focus: surfaceActions.focusEditor,
      onTextChange: surfaceActions.handleTextChangeFromTool,
      replaceDraft: surfaceActions.replaceDraft,
      appendText: surfaceActions.appendText,
      toggleExpanded: toggleEditorExpanded,
      removeToken: surfaceActions.removeToken,
      insertToken: surfaceActions.insertToken,
      getDraft: surfaceActions.getDraft
    })
  }, [editor, onActionsChange, surfaceActions, toggleEditorExpanded])

  // The fallback textarea is removed in the same commit that attaches this view, so focus has to
  // land on it before paint — a deferred restore would leave a keystroke with nowhere to go.
  const focusHandoffDoneRef = useRef(false)
  useLayoutEffect(() => {
    if (focusHandoffDoneRef.current) return
    if (!editor || editor.isDestroyed) return
    focusHandoffDoneRef.current = true
    const active = document.activeElement
    if (!document.hasFocus()) return
    if (active && active !== document.body && !frameRef.current?.contains(active)) return
    // An eagerly mounted runtime (restored draft after a topic/agent switch) must not steal the
    // focus the fallback never held — hand off only after real fallback interaction.
    if (deferredIntent && !deferredIntent.hadFocus) return

    const selection = initialTextSelection
      ? {
          from: getComposerPositionAtTextOffset(editor, initialTextSelection.start),
          to: getComposerPositionAtTextOffset(editor, initialTextSelection.end)
        }
      : editor.state.doc.content.size
    editor.chain().setTextSelection(selection).run()
    editor.view.focus()
    editor.commands.scrollIntoView()
  }, [deferredIntent, editor, frameRef, initialTextSelection])

  useEffect(() => {
    if (!editor || editor.isDestroyed || draftResetRef.current) return
    const currentText = serializeComposerDocument(editor).text
    if (currentText === text) {
      pendingLocalTextEchoRef.current = null
      return
    }
    if (pendingLocalTextEchoRef.current === text) {
      pendingLocalTextEchoRef.current = null
      return
    }
    pendingLocalTextEchoRef.current = null
    setComposerEditorContent(
      editor,
      lastSerializedDraftRef,
      createComposerDraftContent(
        { text, tokens: resolveComposerRestoreTokens(text, draftTokens, tokens) },
        { literalFencedCode: markdownLivePreview }
      )
    )
  }, [draftTokens, editor, markdownLivePreview, text, tokens])

  useEffect(() => {
    if (editingHighlightKey === undefined) return
    surfaceActions.focusEditor()
  }, [editingHighlightKey, surfaceActions])

  useEffect(() => {
    if (!editor || editor.isDestroyed || draftResetRef.current) return
    const draft = serializeComposerDocument(editor)
    const desiredTokenIds = getTokenIds(tokens)
    isSyncingTokensRef.current = true

    let rejectedManagedToken = false

    try {
      for (const token of tokens) {
        if (!addMissingToken(editor, token, draft.tokens)) rejectedManagedToken = true
      }

      removeComposerTokens(
        editor,
        (token) =>
          managedTokenKindSet.has(token.kind) && !isComposerSkillCommandToken(token) && !desiredTokenIds.has(token.id)
      )
    } finally {
      isSyncingTokensRef.current = false
    }

    trackedTokenSignatureRef.current = getTrackedTokenSignature(serializeComposerDocument(editor).tokens)

    // A rejected insertion (a knowledge token that would exceed the input limit) leaves no document
    // change, so no update event ever reconciles the desynced selection. Feed the actual tokens
    // through the editor-to-state path so the tools unapply it (the picker unchecks) instead of the
    // send paths silently dropping that base's retrieval instruction and scope.
    if (rejectedManagedToken) {
      onTokensChange(serializeComposerDocument(editor).tokens)
    }
  }, [editor, managedTokenKindSet, onTokensChange, tokens])

  const inputAdapter = useMemo<QuickPanelInputAdapter | undefined>(() => {
    if (!editor) return undefined

    return {
      ...createComposerInputAdapter(editor),
      subscribeInput: (listener) => {
        inputListenersRef.current.add(listener)
        return () => {
          inputListenersRef.current.delete(listener)
        }
      }
    }
  }, [editor])

  useLayoutEffect(() => {
    onInputAdapterChange?.(inputAdapter)
    return () => onInputAdapterChange?.(undefined)
  }, [inputAdapter, onInputAdapterChange])

  useLayoutEffect(() => {
    if (!onFocusTargetChange || !editor || editor.isDestroyed) return
    onFocusTargetChange(() => {
      if (editor.isDestroyed || !editor.view.dom.isConnected) return false
      editor.commands.setTextSelection(editor.state.doc.content.size)
      editor.view.focus()
      return editor.view.hasFocus()
    })
    return () => onFocusTargetChange(undefined)
  }, [editor, onFocusTargetChange])

  const isRootQuickPanelVisible =
    quickPanelEnabled && quickPanel.isVisible && quickPanel.symbol === ComposerPanelSymbol.Root
  const openLauncherSubmenuId =
    quickPanelEnabled && quickPanel.isVisible && quickPanel.parentPanel?.symbol === ComposerPanelSymbol.Root
      ? quickPanel.symbol
      : undefined
  useEffect(() => {
    if (!openLauncherSubmenuId) return
    const { getToolLaunchers, onToolLauncherSelect } = rootSuggestionStateRef.current
    const quickPanel = getQuickPanel()
    const launcher = getToolLaunchers?.().find(({ id }) => id === openLauncherSubmenuId)
    if (!launcher?.submenu?.length) return
    quickPanel.updateList(createUnifiedPanelSubmenuItems(launcher, { inputAdapter, onToolLauncherSelect, quickPanel }))
  }, [getQuickPanel, inputAdapter, openLauncherSubmenuId, rootSuggestionStateRef, toolLaunchersVersion])

  const rootQuickPanelQueryAnchor = quickPanel.queryAnchor
  const rootQuickPanelTriggerInfo = quickPanel.triggerInfo
  // Preserve the open-time category seed so a re-list keeps category views (opened via a toolbar
  // shortcut) distinct from the bare root panel — e.g. it keeps the "customize toolbar" chrome hidden.
  const rootQuickPanelInitialSearchText = quickPanel.initialSearchText
  useEffect(() => {
    if (!isRootQuickPanelVisible) {
      unifiedPanelListRefreshKeyRef.current = undefined
      return
    }

    const currentQuickPanel = getQuickPanel()
    const nextOptions = surfaceActions.createUnifiedPanelOptions({
      inputAdapter,
      initialSearchText: rootQuickPanelInitialSearchText,
      queryAnchor: rootQuickPanelQueryAnchor,
      triggerInfo: rootQuickPanelTriggerInfo
    })
    const nextList = nextOptions.list
    const nextIsLoading = Boolean(nextOptions.isLoading)
    // Fold the launcher registry version into the dedup key so a launcher that re-registers with an
    // identical display signature but a different action payload (e.g. the MCP status launcher after a
    // status/scope change) still refreshes the open root panel instead of keeping its stale action closure.
    const nextListSignature = `${toolLaunchersVersion}${nextIsLoading ? '1' : '0'}${getQuickPanelItemsSignature(nextList)}`
    const previous = unifiedPanelListRefreshKeyRef.current
    // Display-only signatures cannot see a static root item (e.g. an agent skill row) that is rebuilt with
    // an unchanged display but a new action closure capturing fresh state (selectedSkills, active topic, ...).
    // Also refresh whenever the leading/additional array identity changes so the open panel never keeps a
    // stale closure. Both arrays are memoized upstream, so this only re-runs on genuine content changes.
    if (
      previous?.signature === nextListSignature &&
      previous.leadingItems === rootPanelLeadingItems &&
      previous.additionalItems === rootPanelAdditionalItems
    ) {
      return
    }
    unifiedPanelListRefreshKeyRef.current = {
      signature: nextListSignature,
      leadingItems: rootPanelLeadingItems,
      additionalItems: rootPanelAdditionalItems
    }
    if (nextIsLoading) currentQuickPanel.updateList(nextList, { isLoading: true })
    else currentQuickPanel.updateList(nextList)
  }, [
    getQuickPanel,
    inputAdapter,
    isRootQuickPanelVisible,
    rootQuickPanelInitialSearchText,
    rootQuickPanelQueryAnchor,
    rootQuickPanelTriggerInfo,
    rootPanelAdditionalItems,
    rootPanelLeadingItems,
    pinnedLauncherIdSet,
    surfaceActions,
    t,
    toolLaunchersVersion
  ])

  useEffect(() => {
    pasteHandling.init()
    return pasteHandling.registerHandler('inputbar', handlePaste)
  }, [handlePaste])

  const unifiedPanelAvailable = useMemo(() => {
    // Recompute when runtime launchers register or unregister.
    toolLaunchersVersion
    if (!quickPanelEnabled || (!isCompact && !quickPanelReady)) return false

    return hasUnifiedQuickPanelRootContent(getToolLaunchers?.() ?? [], {
      leadingItems: rootPanelLeadingItems,
      additionalItems: rootPanelAdditionalItems
    })
  }, [
    getToolLaunchers,
    isCompact,
    quickPanelReady,
    quickPanelEnabled,
    rootPanelAdditionalItems,
    rootPanelLeadingItems,
    toolLaunchersVersion
  ])

  const unifiedPanelControl = useMemo<ComposerUnifiedPanelControl>(
    () => ({
      available: unifiedPanelAvailable,
      open: (options) => {
        if (!unifiedPanelAvailable) return

        const quickPanel = getQuickPanel()
        const requestedSearchText = options?.searchText ?? ''
        const isButtonPanelVisible = quickPanel.isVisible && quickPanel.triggerInfo?.type === 'button'
        // A launcher's action may open a panel whose symbol differs from its id (e.g.
        // Knowledge Base opens '#'); compare against the declared panelSymbol so a second
        // activation of the same pinned launcher toggles its panel closed.
        const targetLauncher = options?.launcherId
          ? getToolLaunchers?.().find((launcher) => launcher.id === options.launcherId)
          : undefined
        const expectedPanelSymbol = targetLauncher?.panelSymbol ?? options?.launcherId
        const isSameLauncherPanel = Boolean(options?.launcherId && quickPanel.symbol === expectedPanelSymbol)
        const isSameRootPanel =
          quickPanel.symbol === ComposerPanelSymbol.Root && (quickPanel.initialSearchText ?? '') === requestedSearchText

        if (isButtonPanelVisible && (isSameLauncherPanel || isSameRootPanel)) {
          quickPanel.close('toggle')
          inputAdapter?.focus()
          return
        }

        // A button takes over the editor without blurring it or dismissing the previous panel.
        activeRootSuggestionSessionRef.current?.exit()
        const queryAnchor = inputAdapter?.getCursorOffset?.() ?? textRef.current.length
        const triggerInfo = {
          type: 'button',
          position: queryAnchor
        } as const
        const didOpenLauncherSubmenu = options?.launcherId
          ? surfaceActions.openUnifiedComposerLauncherSubmenu({
              inputAdapter,
              launcherId: options.launcherId,
              queryAnchor,
              searchText: options.searchText,
              triggerInfo
            })
          : false

        if (!didOpenLauncherSubmenu) {
          surfaceActions.openUnifiedComposerPanel({
            initialSearchText: options?.searchText,
            inputAdapter,
            queryAnchor,
            triggerInfo
          })
        }

        inputAdapter?.focus()
      }
    }),
    [getToolLaunchers, inputAdapter, getQuickPanel, surfaceActions, unifiedPanelAvailable]
  )

  // Replay what the deferred fallback captured while this runtime was still loading. Both transfers
  // are re-dispatched on the editor DOM so they take the very same paths a live event would; the
  // timer queues behind the mount-time focus restore so a paste lands on the caret the user left.
  const unifiedPanelOpen = unifiedPanelControl.open
  useEffect(() => {
    if (!deferredIntent || !editor) return
    const { transfer, openPanel, insertToken: pendingToken } = deferredIntent
    if (!transfer && !openPanel && !pendingToken) return
    if (openPanel && !unifiedPanelAvailable) return

    return setTimeoutTimer(
      'composerDeferredIntent',
      () => {
        if (editor.isDestroyed) return
        delete deferredIntent.transfer
        delete deferredIntent.openPanel
        delete deferredIntent.insertToken
        if (pendingToken) {
          editor.commands.setTextSelection({
            from: getComposerPositionAtTextOffset(editor, pendingToken.selection.start),
            to: getComposerPositionAtTextOffset(editor, pendingToken.selection.end)
          })
          if (pendingToken.updateOnly) updateComposerToken(editor, pendingToken.token)
          else insertComposerTokenAtCursor(editor, pendingToken.token)
        }
        if (transfer?.kind === 'paste') {
          // Do not bubble: ProseMirror listens on the view element itself, while the document-level
          // paste handler would route the same payload to this composer a second time whenever the
          // caret has not made it back into the editor.
          editor.view.dom.dispatchEvent(
            new ClipboardEvent('paste', { clipboardData: transfer.data, bubbles: false, cancelable: true })
          )
        } else if (transfer?.kind === 'drop') {
          editor.view.dom.dispatchEvent(
            new DragEvent('drop', { dataTransfer: transfer.data, bubbles: true, cancelable: true })
          )
        }
        if (openPanel) unifiedPanelOpen(openPanel)
      },
      0
    )
  }, [deferredIntent, editor, setTimeoutTimer, unifiedPanelAvailable, unifiedPanelOpen])

  const quickPanelElement =
    quickPanelEnabled && (quickPanelReady || (isCompact && quickPanel.isVisible)) ? (
      <QuickPanelView inputAdapter={inputAdapter} />
    ) : null
  const showPauseButton = isLoading && sendDisabled
  const leftControls = renderLeftControls?.(inputAdapter, unifiedPanelControl)
  const aboveControls = renderAboveControls?.(inputAdapter, unifiedPanelControl)
  const belowControls = renderBelowControls?.(inputAdapter, unifiedPanelControl)
  const sendAccessoryElement =
    typeof sendAccessory === 'function' ? sendAccessory(inputAdapter, unifiedPanelControl) : sendAccessory
  const compactControls = renderCompactControls?.(inputAdapter, unifiedPanelControl)
  const ExpandIcon = hasCustomHeight ? Minimize2 : Maximize2
  const sendAction = showPauseButton ? (
    <button
      data-ui="chat.composer.action.pause"
      type="button"
      className="flex size-7.5 shrink-0 items-center justify-center rounded-full text-error hover:bg-accent"
      aria-label={t('chat.input.pause')}
      onClick={() => void onPause()}>
      <CirclePause size={20} />
    </button>
  ) : (
    <SendMessageButton
      sendMessage={surfaceActions.sendDraft}
      disabled={sendDisabled}
      onDisabledClick={surfaceActions.showBlockedSendReason}
      shortcutLabel={getComposerShortcutLabel(sendMessageShortcut)}
      label={editingState?.sendLabel}
    />
  )
  const primaryAction = renderPrimaryAction ? renderPrimaryAction(sendAction, inputAdapter) : sendAction
  const editingModeHeader = editingState ? (
    <div
      role="status"
      aria-live="polite"
      aria-label={editingState.description ?? t('chat.input.editing_message')}
      data-composer-editing-header=""
      className="flex h-9 shrink-0 items-center justify-between border-b border-border-subtle bg-transparent px-3 text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-1.5">
        <Pencil aria-hidden="true" data-composer-editing-icon="" className="size-3.5 shrink-0" />
        <span className="min-w-0 font-medium">{editingState.description ?? t('chat.input.editing')}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {editingState.onLocate ? (
          <Tooltip content={t('chat.input.locate_editing_message')}>
            <Button
              type="button"
              onClick={editingState.onLocate}
              variant="ghost"
              size="icon-sm"
              className="shrink-0 rounded-full text-muted-foreground! hover:bg-accent hover:text-foreground!"
              aria-label={t('chat.input.locate_editing_message')}>
              <LocateFixed size={14} />
            </Button>
          </Tooltip>
        ) : null}
        {onSaveEditing ? (
          <Button
            type="button"
            onClick={surfaceActions.saveEditingDraft}
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-full text-muted-foreground! hover:bg-accent hover:text-foreground!"
            aria-label={t('common.save')}>
            <Check size={14} />
          </Button>
        ) : null}
        <Button
          type="button"
          onClick={editingState.onCancel}
          disabled={editingState.cancelDisabled}
          variant="ghost"
          size="icon-sm"
          className="shrink-0 rounded-full text-muted-foreground! hover:bg-accent hover:text-foreground!"
          aria-label={t('chat.input.cancel_editing')}>
          <X size={14} />
        </Button>
      </div>
    </div>
  ) : null
  const inputbarElement = (
    <ComposerSurfaceFrame
      embedded={embedded}
      data-voice-target-id={voiceTarget?.targetId}
      data-composer-presentation={isCompact ? 'compact' : 'regular'}
      onPointerDownCapture={onVoiceTargetInteraction}
      onFocusCapture={onVoiceTargetInteraction}
      className={cn(
        // Let route visibility take effect before tab activation tries to focus the editor.
        'transition-[background-color,border-color,border-radius,border-width,box-shadow,margin,padding] duration-200 ease-in-out',
        minimalHome && isCompact && !embedded && 'rounded-full',
        minimalHome && '[&_.composer-tiptap_.placeholder]:before:text-muted-foreground!',
        minimalHome && !embedded && !isEditingBorderHighlighted && !isDragging && 'focus-within:border-border-strong',
        isCompact || editingState || embedded ? 'pt-0' : 'pt-2',
        !embedded && (belowControls ? 'mb-0.5' : 'mb-3'),
        isEditingBorderHighlighted && !isDragging && 'border-primary ring-2 ring-primary/20',
        isDragging &&
          "border-2 border-dashed border-success before:pointer-events-none before:absolute before:inset-0 before:z-5 before:rounded-[18px] before:bg-success/[0.03] before:content-['']",
        isExpanded && 'expanded'
      )}>
      {!isCompact && !embedded ? (
        <>
          {/* Keyboard focus traces the frame's top edge into its 20px corners, reaching past left-4/right-4 and the 0.5px border. */}
          <div
            data-composer-resize-handle=""
            data-resizing={isEditorResizing || undefined}
            role="separator"
            aria-orientation="horizontal"
            aria-valuemin={editorMinHeight}
            aria-valuemax={editorMaxHeight}
            aria-valuenow={resizeHandleValue}
            aria-label={t('chat.input.resize_height')}
            tabIndex={0}
            onMouseDown={startEditorResize}
            onKeyDown={handleResizeKeyDown}
            className="group/composer-resize-handle absolute top-0 right-4 left-4 z-3 h-2 cursor-row-resize [-webkit-app-region:no-drag] focus-visible:outline-none focus-visible:before:pointer-events-none focus-visible:before:absolute focus-visible:before:-inset-x-[16.5px] focus-visible:before:-top-[0.5px] focus-visible:before:h-5 focus-visible:before:rounded-t-[20px] focus-visible:before:border-t-2 focus-visible:before:border-ring">
            <div className="absolute top-0 right-0 left-0 h-0.5 rounded-full bg-border opacity-0 transition-opacity group-hover/composer-resize-handle:opacity-100 group-focus/composer-resize-handle:opacity-100 group-focus-visible/composer-resize-handle:opacity-0 group-data-[resizing=true]/composer-resize-handle:bg-border-strong group-data-[resizing=true]/composer-resize-handle:opacity-100" />
          </div>
          {!editingState ? (
            <div data-composer-expand-corner="" className="group/expand-corner absolute top-px right-px z-4 size-8">
              <span
                aria-hidden="true"
                data-composer-expand-corner-line=""
                className="pointer-events-none absolute top-1 right-1 size-3 origin-top-right scale-100 rounded-tr-[16px] border-t-[1.5px] border-r-[1.5px] border-foreground/60 opacity-70 transition-[opacity,scale] duration-200 ease-out group-focus-within/expand-corner:scale-50 group-focus-within/expand-corner:opacity-0 group-hover/expand-corner:scale-50 group-hover/expand-corner:opacity-0"
              />
              <Button
                type="button"
                onClick={surfaceActions.handleExpandControlClick}
                variant="ghost"
                size="icon-sm"
                className="pointer-events-none absolute top-1 right-1 size-5.5 translate-x-2.5 -translate-y-2.5 scale-80 rotate-[-8deg] rounded-full bg-transparent text-muted-foreground opacity-0 shadow-none transition-[opacity,translate,scale,rotate,color,background-color] duration-300 ease-out group-focus-within/expand-corner:pointer-events-auto group-focus-within/expand-corner:translate-x-0 group-focus-within/expand-corner:translate-y-0 group-focus-within/expand-corner:scale-100 group-focus-within/expand-corner:rotate-0 group-focus-within/expand-corner:bg-accent/80 group-focus-within/expand-corner:text-foreground group-focus-within/expand-corner:opacity-100 group-hover/expand-corner:pointer-events-auto group-hover/expand-corner:translate-x-0 group-hover/expand-corner:translate-y-0 group-hover/expand-corner:scale-100 group-hover/expand-corner:rotate-0 group-hover/expand-corner:bg-accent/80 group-hover/expand-corner:text-foreground group-hover/expand-corner:opacity-100 hover:bg-accent hover:text-foreground focus-visible:pointer-events-auto focus-visible:translate-x-0 focus-visible:translate-y-0 focus-visible:scale-100 focus-visible:rotate-0 focus-visible:bg-accent focus-visible:text-foreground focus-visible:opacity-100 [&_svg]:!size-3"
                aria-pressed={hasCustomHeight}
                aria-label={hasCustomHeight ? t('chat.input.restore') : t('chat.input.expand')}>
                <ExpandIcon className="transition-[scale] duration-300 ease-out group-focus-within/expand-corner:scale-110 group-hover/expand-corner:scale-110" />
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      {editingModeHeader}
      {editingState?.reasoning ? <EditingReasoningSection reasoning={editingState.reasoning} /> : null}
      {topContent}
      <div
        data-composer-compact-row={isCompact ? '' : undefined}
        className={cn(
          isCompact ? 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 px-2 py-1' : 'contents',
          isCompact && unifiedPanelControl.available && 'grid-cols-[auto_minmax(0,1fr)_auto]',
          isCompact && minimalHome && 'gap-1.5 py-1.5'
        )}>
        {isCompact && unifiedPanelControl.available && (
          <ComposerToolMenu inputAdapter={inputAdapter} unifiedPanelControl={unifiedPanelControl} />
        )}
        <div
          ref={frameRef}
          data-ui="part:composer-input"
          data-composer-editor-frame=""
          className={cn(
            'relative flex min-w-0 flex-1 overflow-hidden transition-[height] ease-out',
            editingState && 'mt-2'
          )}
          onTransitionEnd={handleTransitionEnd}
          style={isCompact ? compactFrameStyle : frameStyle}>
          <ScrollArea
            type="auto"
            orientation={isCompact ? 'none' : 'vertical'}
            className="min-w-0 flex-1 [-webkit-app-region:no-drag]"
            style={{
              ...(markdownLivePreview && codeBlockStyle),
              ...(isCompact ? compactEditorContentStyle : editorContentStyle)
            }}
            contentProps={{ className: 'grid min-h-full min-w-0 grid-cols-[minmax(0,1fr)]' }}>
            <EditorContent
              editor={editor}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)]"
              onFocus={() => {
                onVoiceTargetInteraction?.()
                onFocus?.()
                pasteHandling.setLastFocusedComponent('inputbar')
              }}
            />
          </ScrollArea>
          {promptSuggestion && !composing && !text && tokens.length === 0 && editable && (
            <EditorPromptSuggestion
              text={promptSuggestion}
              fontSize={fontSize}
              compact={isCompact}
              onAccept={() => {
                if (!editor || editor.view.composing || !editor.isEmpty) return
                editor.commands.insertContent({ type: 'text', text: promptSuggestion })
                surfaceActions.focusEditor('end')
              }}
            />
          )}
        </div>
        <ComposerFocusShortcut
          focus={surfaceActions.focusEditor}
          editable={editable}
          inputRef={frameRef}
          editorEmpty={editorEmpty ?? undefined}
          draft={{ text, tokens, draftTokens, filesCount, editingState, editingFollowup }}
        />
        {/* Keep the trailing actions container mounted at one child index across compact transitions so
            stateful composer controls (e.g. model pickers) preserve open popovers instead of remounting. */}

        <div
          data-ui="part:composer-actions"
          data-composer-actions=""
          data-composer-toolbar={isCompact ? undefined : ''}
          className={
            isCompact
              ? 'flex shrink-0 flex-row items-center gap-1'
              : 'relative z-2 flex h-10 shrink-0 flex-row justify-between gap-4 px-2 py-1.25'
          }>
          <ComposerTools left={leftControls} accessory={sendAccessoryElement}>
            {isCompact ? null : (
              <div
                data-composer-fit-group=""
                className="-m-[3px] flex min-w-0 flex-1 items-center overflow-hidden p-[3px]">
                {leftControls}
              </div>
            )}
            <div className={cn('flex flex-row items-center gap-0.5', isCompact ? 'shrink-0' : 'min-w-0 shrink')}>
              {isCompact ? compactControls : null}
              <div
                data-composer-fit-group=""
                className={cn(
                  'flex items-center',
                  isCompact ? 'shrink-0' : '-m-[3px] min-w-0 shrink overflow-hidden p-[3px]'
                )}>
                {sendAccessoryElement}
              </div>
              <div className="flex shrink-0 items-center">{primaryAction}</div>
            </div>
          </ComposerTools>
        </div>
      </div>
    </ComposerSurfaceFrame>
  )
  const inputbarStack = (
    <div className="relative z-1">
      {quickPanelElement}
      {inputbarElement}
    </div>
  )

  return (
    // pointer-events-auto: the composer dock stack above is click-through so the
    // pane behind the flanks stays interactive; this width-capped box is where
    // pointer events come back on.
    <NarrowLayout
      narrowMode={narrowMode}
      withSidePadding={!embedded}
      className="pointer-events-none"
      // Chat wires railGutterPx (0 when the rail is away): the tight base plus the
      // gutter mirrored on both sides keeps the composer centred and aligned with
      // the message column. Other callers keep NarrowLayout's default padding.
      style={{
        width: '100%',
        ...(railGutterPx != null
          ? {
              paddingLeft: sidePaddingPx + railGutterPx,
              paddingRight: sidePaddingPx + railGutterPx
            }
          : {})
      }}>
      <div className="pointer-events-auto w-full">
        {layerActive && <ComposerToolFooterActionsSync />}
        <div
          className="inputbar relative z-2 flex flex-col pt-0"
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}>
          {/* The tray tucks under the input bar, so notices go above it rather than between. */}
          {aboveControls ? queueContent : null}
          {aboveControls ? (
            <div className="relative z-0 -mb-4 min-w-0 rounded-t-2xl bg-muted/65 px-2.5 pt-1 pb-5 dark:bg-muted/35">
              {aboveControls}
            </div>
          ) : null}
          {belowControls ? (
            <div className="mb-6 rounded-[20px] bg-muted/45 pb-1.5 dark:bg-muted/25">
              {aboveControls ? null : queueContent}
              {inputbarStack}
              <div className="min-w-0 px-2 pt-0.5">{belowControls}</div>
            </div>
          ) : (
            <>
              {aboveControls ? null : queueContent}
              {inputbarStack}
            </>
          )}
        </div>
      </div>
    </NarrowLayout>
  )
}

function hasClipboardFiles(data: DataTransfer | null | undefined) {
  if (!data) return false
  if (data.files?.length > 0) return true
  return Array.from(data.items ?? []).some((item) => item.kind === 'file')
}
