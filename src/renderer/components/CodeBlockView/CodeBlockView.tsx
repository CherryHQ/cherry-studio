import type { EditorState } from '@uiw/react-codemirror'
import dayjs from 'dayjs'
import React, {
  memo,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { type CodeEditorHandles, ErrorBoundary } from '@cherrystudio/ui'
import { codeBlockHighlightStyle } from '@cherrystudio/ui/code-block'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { ActionTool } from '@renderer/components/ActionTools'
import {
  CodeToolbar,
  useCopyTool,
  useDialogTool,
  useDownloadTool,
  useExpandTool,
  useRunInTerminalTool,
  useRunTool,
  useSaveTool,
  useSplitViewTool,
  useViewSourceTool,
  useWrapTool
} from '@renderer/components/CodeToolbar'
import CodeViewer from '@renderer/components/CodeViewer'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import ImageViewer from '@renderer/components/ImageViewer'
import { LazyCodeEditor } from '@renderer/components/LazyCodeEditor'
import type { BasicPreviewHandles } from '@renderer/components/Preview/types'
import { usePreviewImageReady } from '@renderer/components/Preview/usePreviewImageReady'
import { useOptionalTerminalResources } from '@renderer/components/terminal/TerminalResourcesProvider'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { pyodideService } from '@renderer/services/PyodideService'
import { toast } from '@renderer/services/toast'
import { getExtensionByLanguage, isTerminalRunnableLanguage } from '@renderer/utils/codeLanguage'
import { extractHtmlTitle, getFileNameFromHtmlTitle } from '@renderer/utils/formats'
import { cn } from '@renderer/utils/style'

import {
  MAX_COLLAPSED_CODE_HEIGHT,
  SPECIAL_VIEW_COMPONENTS,
  SPECIAL_VIEWS,
  type SpecialViewDefinition
} from './constants'
import StatusBar from './StatusBar'
import type { ViewMode } from './types'
import { useCodeBlockWrapLines } from './wrapLinesContext'

const logger = loggerService.withContext('CodeBlockView')
const HIGHLIGHTED_CODE_VIEWER_OPTIONS = { highlight: true } as const

interface Props {
  children: string
  language: string
  onSave?: (newContent: string) => void
  editable?: boolean
  allowExecution?: boolean
  isStreaming?: boolean
  showToolbar?: boolean
  maxHeight?: string | number
}

/**
 * 代码块视图
 *
 * 视图类型：
 * - preview: 预览视图，其中非源代码的是特殊视图
 * - edit: 编辑视图
 *
 * 视图模式：
 * - source: 源代码视图模式
 * - edit: 编辑视图模式
 * - special: 特殊视图模式（Mermaid、PlantUML、SVG）
 * - split: 分屏模式（源代码和特殊视图并排显示）
 *
 * 顶部 sticky 工具栏：
 * - quick 工具
 * - core 工具
 */
export const CodeBlockView: React.FC<Props> = memo((props) => {
  const {
    children,
    language,
    onSave,
    editable = true,
    allowExecution = true,
    isStreaming = false,
    showToolbar = true,
    maxHeight
  } = props
  const { t } = useTranslation()
  const [document, setDocument] = useState(() => ({
    accepted: children,
    language,
    stateRef: { current: null as EditorState | null },
    epoch: 0
  }))
  if (document.accepted !== children || document.language !== language) {
    const echoed = document.language === language && document.stateRef.current?.sliceDoc() === children
    setDocument({
      accepted: children,
      language,
      stateRef: echoed ? document.stateRef : { current: null },
      epoch: document.epoch + Number(!echoed)
    })
  }
  const source = document.stateRef.current?.sliceDoc() ?? children
  const { codeBlockStyle, isCodeThemeDark } = useCodeStyle()

  const [codeExecutionEnabled] = usePreference('chat.code.execution.enabled')
  const [codeExecutionTimeoutMinutes] = usePreference('chat.code.execution.timeout_minutes')
  const [codeCollapsible] = usePreference('chat.code.collapsible')
  const [codeWrappable] = usePreference('chat.code.wrappable')
  const [mermaidAutoRender] = usePreference('chat.code.mermaid.auto_render')
  const wrapLines = useCodeBlockWrapLines()
  const [codeImageTools] = usePreference('chat.code.image_tools')
  const [fontSize] = usePreference('chat.message.font_size')
  const [codeShowLineNumbers] = usePreference('chat.code.show_line_numbers')
  const [codeEditor] = useMultiplePreferences({
    enabled: 'chat.code.editor.enabled',
    autocompletion: 'chat.code.editor.autocompletion',
    foldGutter: 'chat.code.editor.fold_gutter',
    highlightActiveLine: 'chat.code.editor.highlight_active_line',
    keymap: 'chat.code.editor.keymap'
  })

  const canEdit = codeEditor.enabled && editable && !isStreaming
  const hasSpecialView = SPECIAL_VIEWS.includes(language)
  const specialViewDefinition: SpecialViewDefinition | undefined = hasSpecialView
    ? SPECIAL_VIEW_COMPONENTS[language as keyof typeof SPECIAL_VIEW_COMPONENTS]
    : undefined
  const defaultViewMode: ViewMode = language === 'mermaid' && !mermaidAutoRender ? 'source' : 'special'

  const [viewState, setViewState] = useState<{
    mode: ViewMode
    previousMode: ViewMode
    language: string
    explicit: boolean
  }>(() => {
    const initialMode = defaultViewMode
    return { mode: initialMode, previousMode: initialMode, language, explicit: false }
  })
  if (viewState.language !== language) {
    const mode = defaultViewMode
    setViewState({
      ...viewState,
      language,
      ...(viewState.explicit ? {} : { mode, previousMode: mode })
    })
  }
  const viewMode = useMemo<ViewMode>(() => {
    if (language === 'plantuml' && isStreaming) return 'source'
    if (viewState.mode === 'edit' && !canEdit) return 'source'
    if (!hasSpecialView && viewState.mode !== 'edit') {
      return 'source'
    }
    return viewState.mode
  }, [canEdit, hasSpecialView, isStreaming, language, viewState.mode])

  const setViewMode = useCallback((newMode: ViewMode) => {
    setViewState((current) => ({
      ...current,
      explicit: true,
      mode: newMode,
      // 当新模式不是 'split' 时才更新
      previousMode: newMode !== 'split' ? newMode : current.previousMode
    }))
  }, [])

  const toggleSplitView = useCallback(() => {
    setViewState((current) => {
      // 如果当前是 split 模式，恢复到上一个模式
      if (current.mode === 'split') {
        return { ...current, explicit: true, mode: current.previousMode }
      }
      return { ...current, explicit: true, mode: 'split', previousMode: current.mode }
    })
  }, [])

  const [isRunning, setIsRunning] = useState(false)
  const [isRunningInTerminal, setIsRunningInTerminal] = useState(false)
  const [executionResult, setExecutionResult] = useState<{ text: string; image?: string } | null>(null)
  const [tools, setTools] = useState<ActionTool[]>([])
  const terminal = useOptionalTerminalResources()

  const isExecutable = useMemo(() => {
    return allowExecution && codeExecutionEnabled && language === 'python'
  }, [allowExecution, codeExecutionEnabled, language])

  const sourceViewRef = useRef<CodeEditorHandles>(null)
  const specialViewRef = useRef<BasicPreviewHandles>(null)
  const latestActionContextRef = useRef({ source, stateRef: document.stateRef, language, t })

  useLayoutEffect(() => {
    latestActionContextRef.current = { source, stateRef: document.stateRef, language, t }
  }, [source, document.stateRef, language, t])

  const isInSpecialView = useMemo(() => {
    return hasSpecialView && viewMode === 'special'
  }, [hasSpecialView, viewMode])
  const isEditing = canEdit && (viewMode === 'edit' || (viewMode === 'split' && viewState.previousMode === 'edit'))
  const canRunInTerminal = useMemo(
    () =>
      Boolean(
        allowExecution &&
        !isStreaming &&
        !isInSpecialView &&
        terminal?.canRunCommand &&
        isTerminalRunnableLanguage(language) &&
        source.trim().length > 0
      ),
    [allowExecution, isStreaming, isInSpecialView, terminal?.canRunCommand, language, source]
  )

  const [expandOverride, setExpandOverride] = useState(!codeCollapsible)
  const [wrapOverride, setWrapOverride] = useState(codeWrappable)
  const handleRequestExpand = useCallback(() => setExpandOverride(true), [])

  // 重置用户操作
  useEffect(() => {
    setExpandOverride(!codeCollapsible)
  }, [codeCollapsible])

  // 重置用户操作
  useEffect(() => {
    setWrapOverride(codeWrappable)
  }, [codeWrappable])

  const shouldExpand = useMemo(
    () => maxHeight === undefined && (!codeCollapsible || expandOverride),
    [codeCollapsible, expandOverride, maxHeight]
  )
  const shouldWrap = useMemo(
    () => wrapLines || (codeWrappable && wrapOverride),
    [codeWrappable, wrapLines, wrapOverride]
  )
  const sourceMaxHeight =
    typeof maxHeight === 'number' ? `${maxHeight}px` : (maxHeight ?? `${MAX_COLLAPSED_CODE_HEIGHT}px`)

  const [sourceScrollHeight, setSourceScrollHeight] = useState(0)
  const expandable = useMemo(() => {
    return codeCollapsible && sourceScrollHeight > MAX_COLLAPSED_CODE_HEIGHT
  }, [codeCollapsible, sourceScrollHeight])

  const handleHeightChange = useCallback((height: number) => {
    startTransition(() => {
      setSourceScrollHeight((prev) => (prev === height ? prev : height))
    })
  }, [])

  const handleCopySource = useCallback(async (): Promise<boolean> => {
    try {
      const content =
        sourceViewRef.current?.getContent?.() ??
        latestActionContextRef.current.stateRef.current?.sliceDoc() ??
        latestActionContextRef.current.source
      await navigator.clipboard.writeText(content)
      toast.success(latestActionContextRef.current.t('code_block.copy.success'))
      return true
    } catch (error) {
      logger.error('Failed to copy to clipboard:', { error })
      toast.error(latestActionContextRef.current.t('code_block.copy.failed'))
      return false
    }
  }, [])

  const handleDownloadSource = useCallback(() => {
    const { language: currentLanguage } = latestActionContextRef.current
    const currentSource =
      sourceViewRef.current?.getContent?.() ??
      latestActionContextRef.current.stateRef.current?.sliceDoc() ??
      latestActionContextRef.current.source
    let fileName = ''

    // 尝试提取 HTML 标题
    if (currentLanguage === 'html') {
      fileName = getFileNameFromHtmlTitle(extractHtmlTitle(currentSource)) || ''
    }

    // 默认使用日期格式命名
    if (!fileName) {
      fileName = `${dayjs().format('YYYYMMDDHHmm')}`
    }

    const ext = getExtensionByLanguage(currentLanguage)
    void window.api.file.save(`${fileName}${ext}`, currentSource)
  }, [])

  const handleRunScript = useCallback(() => {
    const source =
      sourceViewRef.current?.getContent?.() ??
      latestActionContextRef.current.stateRef.current?.sliceDoc() ??
      latestActionContextRef.current.source
    setIsRunning(true)
    setExecutionResult(null)

    pyodideService
      .runScript(source, {}, codeExecutionTimeoutMinutes * 60000)
      .then((result) => {
        setExecutionResult(result)
      })
      .catch((error) => {
        logger.error('Unexpected error:', error)
        setExecutionResult({
          text: `Unexpected error: ${error.message || 'Unknown error'}`
        })
      })
      .finally(() => {
        setIsRunning(false)
      })
  }, [codeExecutionTimeoutMinutes])

  const handleRunInTerminal = useCallback(() => {
    if (!terminal?.canRunCommand) return
    const content =
      sourceViewRef.current?.getContent?.() ??
      latestActionContextRef.current.stateRef.current?.sliceDoc() ??
      latestActionContextRef.current.source
    if (!content.trim()) return
    setIsRunningInTerminal(true)
    void terminal.runCommand(content, { language: latestActionContextRef.current.language }).finally(() => {
      setIsRunningInTerminal(false)
    })
  }, [terminal])

  const showPreviewTools =
    Boolean(specialViewDefinition?.supportsImageActions) && (viewMode === 'special' || viewMode === 'split')

  const { previewImageReady, onImageReadyChange: handleImageReadyChange } = usePreviewImageReady(
    JSON.stringify([language, source, isStreaming, showPreviewTools]),
    language === 'plantuml'
  )

  const handleToggleExpanded = useCallback(() => setExpandOverride((current) => !current), [])
  const handleToggleWrapped = useCallback(() => setWrapOverride((current) => !current), [])

  useCopyTool({
    showPreviewTools,
    previewRef: specialViewRef,
    previewImageReady,
    onCopySource: handleCopySource,
    setTools
  })

  useDownloadTool({
    showPreviewTools,
    previewRef: specialViewRef,
    onDownloadSource: handleDownloadSource,
    setTools
  })

  useDialogTool({
    showPreviewTools,
    previewRef: specialViewRef,
    previewImageReady,
    setTools
  })

  useViewSourceTool({
    canEdit,
    hasSpecialView,
    isStreaming,
    viewMode,
    onViewModeChange: setViewMode,
    setTools
  })

  useSplitViewTool({
    enabled: hasSpecialView,
    viewMode,
    onToggleSplitView: toggleSplitView,
    setTools
  })

  useRunTool({
    enabled: isExecutable,
    isRunning,
    onRun: handleRunScript,
    setTools
  })

  useRunInTerminalTool({
    enabled: canRunInTerminal,
    isRunning: isRunningInTerminal,
    onRun: handleRunInTerminal,
    setTools
  })

  useExpandTool({
    enabled: !isInSpecialView && maxHeight === undefined,
    expanded: shouldExpand,
    expandable,
    toggle: handleToggleExpanded,
    setTools
  })

  useWrapTool({
    enabled: !isInSpecialView,
    wrapped: shouldWrap,
    wrappable: codeWrappable && !wrapLines,
    toggle: handleToggleWrapped,
    setTools
  })

  useSaveTool({
    enabled: isEditing && !isStreaming && !isInSpecialView,
    sourceViewRef,
    setTools
  })

  const hasStatusBar = isExecutable && !!executionResult
  const editorState = document.stateRef.current

  const viewer = useMemo(
    () => (
      <CodeViewer
        className="source-view"
        value={source}
        editorState={editorState}
        language={language}
        onHeightChange={handleHeightChange}
        expanded={shouldExpand}
        wrapped={shouldWrap}
        maxHeight={sourceMaxHeight}
        onRequestExpand={maxHeight === undefined && codeCollapsible ? handleRequestExpand : undefined}
        autoScrollToBottom={isStreaming && !shouldExpand}
        options={HIGHLIGHTED_CODE_VIEWER_OPTIONS}
      />
    ),
    [
      source,
      editorState,
      language,
      handleHeightChange,
      shouldExpand,
      shouldWrap,
      sourceMaxHeight,
      maxHeight,
      codeCollapsible,
      handleRequestExpand,
      isStreaming
    ]
  )

  const sourceView = isEditing ? (
    <ErrorBoundary
      fallback={viewer}
      resetKeys={[document.epoch]}
      onError={(error) => logger.error('Code editor unavailable', error)}>
      <LazyCodeEditor
        key={document.epoch}
        className="source-view"
        ref={sourceViewRef}
        stateRef={document.stateRef}
        fallback={viewer}
        syntaxHighlightStyle={codeBlockHighlightStyle}
        theme={isCodeThemeDark ? 'dark' : 'light'}
        fontSize={fontSize - 1}
        value={source}
        language={language}
        onSave={onSave}
        onHeightChange={handleHeightChange}
        maxHeight={sourceMaxHeight}
        options={{ lineNumbers: codeShowLineNumbers, ...codeEditor }}
        expanded={shouldExpand}
        wrapped={shouldWrap}
        style={{ backgroundColor: 'var(--code-background)', color: 'var(--code-foreground)' }}
        autoScrollToBottom={isStreaming && !shouldExpand}
      />
    </ErrorBoundary>
  ) : (
    viewer
  )

  // 特殊视图组件映射
  const specialView = useMemo(() => {
    if (!specialViewDefinition) return null
    const SpecialView = specialViewDefinition.component

    return (
      <Suspense fallback={null}>
        <SpecialView
          ref={specialViewDefinition.supportsImageActions ? specialViewRef : undefined}
          enableToolbar={codeImageTools}
          isStreaming={isStreaming}
          onImageReadyChange={handleImageReadyChange}>
          {source}
        </SpecialView>
      </Suspense>
    )
  }, [source, codeImageTools, isStreaming, specialViewDefinition, handleImageReadyChange])

  const renderHeader = useMemo(() => {
    if (isInSpecialView) {
      return (
        <div className="code-block-header flex h-8 items-center rounded-t-lg bg-transparent px-2.5 text-xs leading-none font-medium text-muted-foreground" />
      )
    }
    const ext = getExtensionByLanguage(language)
    return (
      <div className="code-block-header flex h-8 items-center border-b-[0.5px] border-border-subtle bg-background-subtle px-2.5 text-xs leading-none font-medium text-muted-foreground">
        <FileIcon path={`file${ext}`} style={{ fontSize: '1.1em', marginRight: 6 }} />
        {language.toUpperCase()}
      </div>
    )
  }, [isInSpecialView, language])

  // 根据视图模式和语言选择组件，优先展示特殊视图，fallback是源代码视图
  const showSpecialView = !!specialView && ['special', 'split'].includes(viewMode)
  const showSourceView = !specialView || viewMode !== 'special'
  const renderContent = (
    <div
      className={cn(
        'split-view-wrapper flex *:min-w-0 *:flex-1',
        !hasStatusBar && (showSpecialView && !showSourceView ? 'rounded-lg' : 'rounded-b-lg'),
        !hasStatusBar && '[&_.code-viewer]:rounded-[inherit]',
        showSpecialView &&
          showSourceView &&
          "relative before:absolute before:top-0 before:bottom-0 before:left-1/2 before:z-[1] before:w-px before:-translate-x-1/2 before:bg-muted before:content-['']"
      )}>
      {showSpecialView && specialView}
      {showSourceView && sourceView}
    </div>
  )

  return (
    <div
      data-ui="part:code-block"
      style={codeBlockStyle}
      className={cn(
        'code-block relative w-full min-w-0 overflow-clip rounded-lg',
        isInSpecialView ? 'bg-transparent' : 'border-[0.5px] border-border bg-background-subtle',
        '[&_.code-toolbar]:transform-gpu [&_.code-toolbar]:opacity-0 [&_.code-toolbar]:transition-opacity [&_.code-toolbar]:duration-200 [&_.code-toolbar]:ease-in-out [&_.code-toolbar]:will-change-[opacity]',
        '[&_.code-toolbar.show]:opacity-100 [&:hover_.code-toolbar]:opacity-100 [&_.code-toolbar:focus-within]:opacity-100',
        isInSpecialView
          ? '[&_.code-toolbar]:rounded-none [&_.code-toolbar]:bg-transparent'
          : '[&_.code-toolbar]:rounded-[4px] [&_.code-toolbar]:bg-muted'
      )}>
      {renderHeader}
      {showToolbar ? <CodeToolbar tools={tools} /> : null}
      {renderContent}
      {isExecutable && executionResult && (
        <StatusBar>
          {executionResult.text}
          {executionResult.image && (
            <ImageViewer
              src={executionResult.image}
              alt={t('code_block.execution.plot_alt')}
              style={{ cursor: 'pointer' }}
            />
          )}
        </StatusBar>
      )}
    </div>
  )
})
