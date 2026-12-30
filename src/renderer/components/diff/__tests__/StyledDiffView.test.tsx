import type * as Pierre from '@pierre/diffs'
import type { FileDiffMetadata, parseDiffFromFile as parseDiffFromFileFn } from '@pierre/diffs'
import type * as PierreComponents from '@pierre/diffs/react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { createContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createSelectionReferenceToken } from '@renderer/components/composer/selectionReferenceToken'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import { DiffLane } from '@renderer/services/agentDiff'
import type { AbsoluteFilePath } from '@shared/types/file'

import {
  PIERRE_WORKER_IDLE_TTL_MS,
  PierreWorkerPoolProvider,
  resetPierreWorkerPoolForTesting
} from '../PierreWorkerPoolProvider'
import { type DiffLineComment, extractDiffLines, StyledDiffView } from '../StyledDiffView'

const mocks = vi.hoisted(() => {
  const poolInstances: Array<{ terminate: ReturnType<typeof vi.fn>; setRenderOptions: ReturnType<typeof vi.fn> }> = []
  let activeTheme = 'github-light'
  const defaultParseDiffFromFile = (
    oldFile: { name: string; contents: string } | null,
    newFile: { name: string; contents: string } | null
  ): FileDiffMetadata => ({
    name: newFile?.name ?? oldFile?.name ?? '',
    type: 'change',
    hunks: [],
    splitLineCount: 2,
    unifiedLineCount: 2,
    isPartial: false,
    deletionLines: oldFile ? oldFile.contents.split('\n') : [],
    additionLines: newFile ? newFile.contents.split('\n') : [],
    deletionCharacterCount: 0,
    additionCharacterCount: 0
  })
  const parseDiffFromFile = vi.fn(defaultParseDiffFromFile)
  const parsePatchFiles = vi.fn<typeof Pierre.parsePatchFiles>((patch) => {
    if (patch.includes('__THROW__')) throw new Error('Malformed patch')
    if (!patch.includes('@@')) return []
    return [
      {
        files: [
          {
            name: 'src/app.ts',
            type: 'change' as const,
            hunks: [],
            splitLineCount: 2,
            unifiedLineCount: 2,
            isPartial: false,
            deletionLines: ['const a = 1', 'const b = 2'],
            additionLines: ['const a = 1', 'const b = 3'],
            deletionCharacterCount: 0,
            additionCharacterCount: 0
          }
        ]
      }
    ]
  })
  const capturedDiffProps: Array<{
    fileDiff: FileDiffMetadata
    options: Record<string, unknown>
    lineAnnotations?: Array<{ side: string; lineNumber: number; metadata?: unknown }>
    selectedLines?: unknown
  }> = []
  return {
    poolInstances,
    getActiveTheme: () => activeTheme,
    setActiveTheme: (theme: string) => {
      activeTheme = theme
    },
    parseDiffFromFile,
    translation: undefined as ReturnType<typeof createInstance> | undefined,
    defaultParseDiffFromFile,
    parsePatchFiles,
    capturedDiffProps
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () =>
    mocks.translation
      ? { i18n: mocks.translation, t: mocks.translation.t }
      : {
          t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
        }
}))

vi.mock('@pierre/diffs', () => ({
  parseDiffFromFile: mocks.parseDiffFromFile,
  parsePatchFiles: mocks.parsePatchFiles,
  registerCustomTheme: vi.fn()
}))

vi.mock('@pierre/diffs/worker', () => {
  class MockWorkerPoolManager {
    terminate = vi.fn()
    setRenderOptions = vi.fn(() => Promise.resolve())
    constructor() {
      mocks.poolInstances.push(this)
    }
  }
  return {
    WorkerPoolManager: MockWorkerPoolManager
  }
})

vi.mock('@pierre/diffs/react', () => {
  const WorkerPoolContext = createContext<unknown>(undefined)
  function firstAdditionLineNumber(fileDiff: FileDiffMetadata): number {
    const hunk = fileDiff.hunks?.[0]
    if (!hunk) return 2
    let line = hunk.additionStart
    for (const item of hunk.hunkContent ?? []) {
      if (item.type === 'context') {
        line += item.lines
      } else {
        return line
      }
    }
    return hunk.additionStart
  }
  return {
    WorkerPoolContext,
    FileDiff: (props: {
      fileDiff: FileDiffMetadata
      options: Record<string, unknown>
      lineAnnotations?: Array<{ side: string; lineNumber: number; metadata?: unknown }>
      selectedLines?: unknown
      renderAnnotation?: (annotation: unknown, diff: FileDiffMetadata) => React.ReactNode
    }) => {
      mocks.capturedDiffProps.push({
        fileDiff: props.fileDiff,
        options: props.options,
        lineAnnotations: props.lineAnnotations,
        selectedLines: props.selectedLines
      })
      const annotations = props.lineAnnotations ?? []
      const targetLine = firstAdditionLineNumber(props.fileDiff)
      return (
        <div data-testid="mock-pierre-file-diff" data-diff-style={String(props.options.diffStyle)}>
          <span>{props.fileDiff.name}</span>
          {props.options.enableGutterUtility && typeof props.options.onGutterUtilityClick === 'function' ? (
            <button
              type="button"
              onClick={() =>
                (props.options.onGutterUtilityClick as (range: unknown) => void)({
                  start: targetLine,
                  end: targetLine,
                  side: 'additions',
                  endSide: 'additions'
                })
              }>
              Trigger gutter comment
            </button>
          ) : null}
          {props.renderAnnotation
            ? annotations.map((annotation, idx) => (
                <div key={idx}>{props.renderAnnotation?.(annotation, props.fileDiff)}</div>
              ))
            : null}
        </div>
      )
    }
  }
})

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({
    activeCodeTheme: mocks.getActiveTheme(),
    isCodeThemeDark: false
  })
}))

vi.mock('@renderer/components/FileCommentBox', () => ({
  default: ({ onSubmit, onCancel }: { onSubmit: (c: string) => void; onCancel: (r: 'escape' | 'blur') => void }) => (
    <div data-testid="mock-file-comment-box">
      <button type="button" onClick={() => onSubmit('Use const instead')}>
        Submit comment
      </button>
      <button type="button" onClick={() => onCancel('escape')}>
        Cancel comment
      </button>
    </div>
  )
}))

describe('extractDiffLines', () => {
  it('extracts 1-based inclusive lines from full file metadata', () => {
    const fileDiff = {
      name: 'a.ts',
      type: 'change',
      hunks: [],
      splitLineCount: 3,
      unifiedLineCount: 3,
      isPartial: false,
      deletionLines: ['old 1\n', 'old 2\r\n', 'old 3\n'],
      additionLines: ['new 1\n', 'new 2\n', 'new 3\n'],
      deletionCharacterCount: 0,
      additionCharacterCount: 0
    } as FileDiffMetadata

    expect(extractDiffLines(fileDiff, 'deletions', 1, 2)).toBe('old 1\nold 2')
    expect(extractDiffLines(fileDiff, 'additions', 3, 2)).toBe('new 2\nnew 3')
  })

  it('extracts lines across partial hunks for both sides', () => {
    const partialDiff = {
      name: 'b.ts',
      type: 'change',
      isPartial: true,
      splitLineCount: 5,
      unifiedLineCount: 5,
      deletionLines: ['ctx-1', 'removed-10', 'removed-11', 'ctx-12'],
      additionLines: ['ctx-1', 'added-10', 'ctx-11'],
      deletionCharacterCount: 0,
      additionCharacterCount: 0,
      hunks: [
        {
          collapsedBefore: 0,
          deletionStart: 1,
          deletionCount: 1,
          additionStart: 1,
          additionCount: 1,
          hunkContent: [{ type: 'context', lines: 1, deletionLineIndex: 0, additionLineIndex: 0 }],
          splitLineStart: 0,
          splitLineCount: 1,
          unifiedLineStart: 0,
          unifiedLineCount: 1,
          noEOFCRDeletions: false,
          noEOFCRAdditions: false
        },
        {
          collapsedBefore: 8,
          deletionStart: 10,
          deletionCount: 3,
          additionStart: 10,
          additionCount: 2,
          hunkContent: [
            { type: 'change', deletions: 2, deletionLineIndex: 1, additions: 1, additionLineIndex: 1 },
            { type: 'context', lines: 1, deletionLineIndex: 3, additionLineIndex: 2 }
          ],
          splitLineStart: 1,
          splitLineCount: 3,
          unifiedLineStart: 1,
          unifiedLineCount: 3,
          noEOFCRDeletions: false,
          noEOFCRAdditions: false
        }
      ]
    } as FileDiffMetadata

    expect(extractDiffLines(partialDiff, 'deletions', 10, 12)).toBe('removed-10\nremoved-11\nctx-12')
    expect(extractDiffLines(partialDiff, 'additions', 10, 11)).toBe('added-10\nctx-11')
  })
})

describe('StyledDiffView', () => {
  beforeEach(() => {
    mocks.capturedDiffProps.length = 0
    mocks.parseDiffFromFile.mockReset()
    mocks.parseDiffFromFile.mockImplementation(mocks.defaultParseDiffFromFile)
    mocks.parsePatchFiles.mockClear()
    mocks.translation = undefined
  })

  it('reuses a completed worker parse only for the same recorded file version', async () => {
    const source = { kind: 'patch' as const, filePath: 'a', patch: '@@' + 'x'.repeat(20000) }
    const fileDiff = mocks.parsePatchFiles(source.patch)[0].files[0]
    using run = vi
      .spyOn(DiffLane.prototype, 'run')
      .mockResolvedValue([{ fileDiff, hasDeletionFileLines: true, hasAdditionFileLines: true }])
    const version = {}
    const first = render(<StyledDiffView source={source} contentVersion={version} />)
    await waitFor(() => expect(mocks.capturedDiffProps.length).toBeGreaterThan(0))
    first.unmount()
    const next = render(<StyledDiffView source={source} contentVersion={version} />)
    expect(run).toHaveBeenCalledTimes(1)
    next.rerender(<StyledDiffView source={{ ...source, patch: source.patch + 'y' }} contentVersion={{}} />)
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2))
  })

  it.each([
    ['unified', 96, '96 unmodified lines'],
    ['split', 96, '96 unmodified lines'],
    ['unified', 1, '1 unmodified line']
  ] as const)(
    'localizes collapsed lines when switching languages in %s mode (%i lines)',
    async (diffStyle, count, english) => {
      const stylesheet = globalThis.CSSStyleSheet
      globalThis.CSSStyleSheet = class extends stylesheet {
        replaceSync = vi.fn()
      }
      onTestFinished(() => {
        globalThis.CSSStyleSheet = stylesheet
      })
      const pierre = await vi.importActual<typeof Pierre>('@pierre/diffs')
      const react = await vi.importActual<typeof PierreComponents>('@pierre/diffs/react')
      const PierreReact = await import('@pierre/diffs/react')
      using fileDiff = vi.spyOn(PierreReact, 'FileDiff')
      fileDiff.mockImplementation(react.FileDiff)
      const i18n = createInstance()
      await i18n.init({ lng: 'zh-CN', fallbackLng: false, resources: { 'zh-CN': { translation: zhCN } } })
      mocks.translation = i18n
      const source = {
        kind: 'patch' as const,
        filePath: 'a.txt',
        patch: `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -${count + 1},7 +${count + 1},7 @@
 a
 b
 c
-old
+new
 d
 e
 f
`
      }
      mocks.parsePatchFiles.mockReturnValueOnce(pierre.parsePatchFiles(source.patch))
      const { container, rerender } = render(<StyledDiffView source={source} diffStyle={diffStyle} />)
      const labels = () =>
        Array.from(
          container.querySelector('diffs-container')?.shadowRoot?.querySelectorAll('[data-unmodified-lines]') ?? [],
          (node) => node.textContent
        )
      await waitFor(() => expect(new Set(labels())).toEqual(new Set([`${count} 行未修改`])))
      for (const language of ['en-US', 'ru-RU', 'zh-CN']) {
        await i18n.changeLanguage(language)
        rerender(<StyledDiffView source={source} diffStyle={diffStyle} />)
        expect(new Set(labels())).toEqual(new Set([language === 'zh-CN' ? `${count} 行未修改` : english]))
      }
    }
  )

  it('keeps parsed FileDiffMetadata identity stable when toggling diffStyle with inline source objects', () => {
    const hunks = [{ oldString: 'old', newString: 'new' }]
    const { rerender } = render(
      <StyledDiffView source={{ kind: 'hunks', filePath: 'src/a.ts', hunks }} diffStyle="unified" />
    )
    expect(mocks.parseDiffFromFile).toHaveBeenCalledTimes(1)

    rerender(<StyledDiffView source={{ kind: 'hunks', filePath: 'src/a.ts', hunks }} diffStyle="split" />)
    expect(mocks.parseDiffFromFile).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('mock-pierre-file-diff')).toHaveAttribute('data-diff-style', 'split')
  })

  it('renders emptyMessage gracefully on empty or malformed patch strings', () => {
    const { rerender } = render(
      <StyledDiffView source={{ kind: 'patch', filePath: 'a.ts', patch: '' }} emptyMessage="No patch lines" />
    )
    expect(screen.getByText('No patch lines')).toBeInTheDocument()

    rerender(
      <StyledDiffView source={{ kind: 'patch', filePath: 'a.ts', patch: '__THROW__' }} emptyMessage="No patch lines" />
    )
    expect(screen.getByText('No patch lines')).toBeInTheDocument()
  })

  it('opens FileCommentBox via gutter utility click and submits line comment', () => {
    const onLineComment = vi.fn()
    render(
      <StyledDiffView
        source={{ kind: 'patch', filePath: 'src/app.ts', patch: '@@ -1,2 +1,2 @@' }}
        onLineComment={onLineComment}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Trigger gutter comment' }))
    expect(screen.getByTestId('mock-file-comment-box')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Submit comment' }))

    expect(onLineComment).toHaveBeenCalledWith({
      coordinateSpace: 'file',
      side: 'additions',
      startLine: 2,
      endLine: 2,
      lines: 'const b = 3',
      comment: 'Use const instead'
    })
  })

  it('enforces comment coordinate provenance through real @pierre/diffs parsing and the composer serializer', async () => {
    const actualPierre = await vi.importActual<{ parseDiffFromFile: typeof parseDiffFromFileFn }>('@pierre/diffs')
    mocks.parseDiffFromFile.mockImplementation(actualPierre.parseDiffFromFile)

    const emitted: DiffLineComment[] = []
    const onLineComment = vi.fn((c: DiffLineComment) => {
      emitted.push(c)
    })
    const targetPath = '/repo/src/app.ts' as AbsoluteFilePath
    const toToken = (c: DiffLineComment) =>
      createSelectionReferenceToken(
        c.coordinateSpace === 'file'
          ? { path: targetPath, startLine: c.startLine, endLine: c.endLine, excerpt: c.lines, comment: c.comment }
          : { path: targetPath, kind: 'excerpt', excerpt: c.lines, comment: c.comment },
        (key) => key
      )

    // 1. Offset-less snippet edited away from line 1: hides line numbers and never serializes as app.ts:1 or L1.
    const { rerender } = render(
      <StyledDiffView
        source={{
          kind: 'hunks',
          filePath: targetPath,
          hunks: [{ oldString: 'const x = oldExpr()', newString: 'const x = newExpr()' }]
        }}
        onLineComment={onLineComment}
      />
    )
    expect(mocks.capturedDiffProps.at(-1)?.options.disableLineNumbers).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Trigger gutter comment' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit comment' }))

    expect(emitted.at(-1)).toEqual({
      coordinateSpace: 'excerpt',
      side: 'additions',
      lines: 'const x = newExpr()',
      comment: 'Use const instead'
    })
    const excerptToken = toToken(emitted.at(-1)!)
    expect(excerptToken.label).toBe('app.ts · chat.input.selection_reference.excerpt')
    expect(excerptToken.label).not.toMatch(/L1\b/)
    expect(excerptToken.promptText).toContain('(diff excerpt)')
    expect(excerptToken.promptText).not.toContain('app.ts:1')

    // 2. Offset-bearing hunk from line 120: shifts metadata to line 120 and emits file coordinates :120.
    rerender(
      <StyledDiffView
        source={{
          kind: 'hunks',
          filePath: targetPath,
          hunks: [
            {
              oldString: 'const x = oldExpr()',
              newString: 'const x = newExpr()',
              oldStartLine: 120,
              newStartLine: 120
            }
          ]
        }}
        onLineComment={onLineComment}
      />
    )
    const offsetProps = mocks.capturedDiffProps.at(-1)!
    expect(offsetProps.options.disableLineNumbers).toBe(false)
    expect(offsetProps.fileDiff.isPartial).toBe(true)
    expect(offsetProps.fileDiff.hunks[0]?.additionStart).toBe(120)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger gutter comment' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit comment' }))

    expect(emitted.at(-1)).toEqual({
      coordinateSpace: 'file',
      side: 'additions',
      startLine: 120,
      endLine: 120,
      lines: 'const x = newExpr()',
      comment: 'Use const instead'
    })
    const offsetToken = toToken(emitted.at(-1)!)
    expect(offsetToken.label).toBe('app.ts · L120')
    expect(offsetToken.promptText).toContain(`${targetPath}:120`)

    // 3. Full-file contents source edited at line 120: emits file coordinates :120 cleanly.
    const baseLines = Array.from({ length: 125 }, (_, i) => `const line${i + 1} = ${i + 1}`)
    const oldLines = [...baseLines]
    const newLines = [...baseLines]
    oldLines[119] = 'const x = oldExpr()'
    newLines[119] = 'const x = newExpr()'

    rerender(
      <StyledDiffView
        source={{
          kind: 'contents',
          filePath: targetPath,
          oldContents: oldLines.join('\n'),
          newContents: newLines.join('\n')
        }}
        onLineComment={onLineComment}
      />
    )
    expect(mocks.capturedDiffProps.at(-1)?.options.disableLineNumbers).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Trigger gutter comment' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit comment' }))

    expect(emitted.at(-1)).toEqual({
      coordinateSpace: 'file',
      side: 'additions',
      startLine: 120,
      endLine: 120,
      lines: 'const x = newExpr()',
      comment: 'Use const instead'
    })
    const fullFileToken = toToken(emitted.at(-1)!)
    expect(fullFileToken.label).toBe('app.ts · L120')
    expect(fullFileToken.promptText).toContain(`${targetPath}:120`)
  })

  it('supports contents source and forwards expandUnchanged without re-parsing file contents', () => {
    const { rerender } = render(
      <StyledDiffView
        source={{
          kind: 'contents',
          filePath: 'src/full.ts',
          oldContents: 'line 1\nline 2',
          newContents: 'line 1\nline 2 updated'
        }}
        expandUnchanged={false}
      />
    )
    expect(mocks.parseDiffFromFile).toHaveBeenCalledTimes(1)
    expect(mocks.parseDiffFromFile).toHaveBeenCalledWith(
      { name: 'src/full.ts', contents: 'line 1\nline 2' },
      { name: 'src/full.ts', contents: 'line 1\nline 2 updated' }
    )
    expect(mocks.capturedDiffProps.at(-1)?.options.expandUnchanged).toBe(false)

    rerender(
      <StyledDiffView
        source={{
          kind: 'contents',
          filePath: 'src/full.ts',
          oldContents: 'line 1\nline 2',
          newContents: 'line 1\nline 2 updated'
        }}
        expandUnchanged
      />
    )
    expect(mocks.parseDiffFromFile).toHaveBeenCalledTimes(1)
    expect(mocks.capturedDiffProps.at(-1)?.options.expandUnchanged).toBe(true)

    rerender(
      <StyledDiffView
        source={{
          kind: 'contents',
          filePath: 'src/full.ts',
          oldContents: 'identical',
          newContents: 'identical'
        }}
        emptyMessage="No changes"
      />
    )
    expect(screen.getByText('No changes')).toBeInTheDocument()
  })

  it('renders labeled section dividers when hunks source has multiple changes for the same file', () => {
    const { rerender } = render(
      <StyledDiffView
        source={{
          kind: 'hunks',
          filePath: 'src/multi.ts',
          hunks: [{ oldString: 'a', newString: 'b' }]
        }}
      />
    )
    expect(screen.queryAllByTestId('styled-diff-hunk-header')).toHaveLength(0)

    rerender(
      <StyledDiffView
        source={{
          kind: 'hunks',
          filePath: 'src/multi.ts',
          hunks: [
            { oldString: 'a', newString: 'b' },
            { oldString: 'c', newString: 'd' }
          ]
        }}
      />
    )
    const headers = screen.getAllByTestId('styled-diff-hunk-header')
    expect(headers).toHaveLength(2)
    expect(headers[0]).toHaveTextContent('"index":1,"total":2')
    expect(headers[1]).toHaveTextContent('"index":2,"total":2')
  })

  it('forwards external lineAnnotations, renderAnnotation, and onGutterAction and clears empty annotations explicitly', () => {
    const onGutterAction = vi.fn()
    const source = {
      kind: 'patch' as const,
      filePath: 'src/app.ts',
      patch:
        'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n const a = 1\n-const b = 2\n+const b = 3\n'
    }

    const { rerender } = render(
      <StyledDiffView<{ id: string; text: string }>
        source={source}
        lineDiffType="word-alt"
        enableLineSelection
        lineAnnotations={[{ side: 'additions', lineNumber: 2, metadata: { id: 'c1', text: 'External note' } }]}
        renderAnnotation={(annotation) => <span data-testid="external-annotation">{annotation.metadata.text}</span>}
        onGutterAction={onGutterAction}
      />
    )

    expect(screen.getByTestId('external-annotation')).toHaveTextContent('External note')
    expect(mocks.capturedDiffProps.at(-1)?.options.enableLineSelection).toBe(true)
    expect(mocks.capturedDiffProps.at(-1)?.options.lineDiffType).toBe('word-alt')
    expect(mocks.capturedDiffProps.at(-1)?.selectedLines).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Trigger gutter comment' }))
    expect(onGutterAction).toHaveBeenCalledWith({
      start: 2,
      end: 2,
      side: 'additions',
      endSide: 'additions'
    })

    rerender(
      <StyledDiffView<{ id: string; text: string }>
        source={source}
        lineAnnotations={[]}
        renderAnnotation={(annotation) => <span data-testid="external-annotation">{annotation.metadata.text}</span>}
        onGutterAction={onGutterAction}
      />
    )
    expect(screen.queryByTestId('external-annotation')).not.toBeInTheDocument()
    expect(mocks.capturedDiffProps.at(-1)?.lineAnnotations).toEqual([])
  })
})

describe('PierreWorkerPoolProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.poolInstances.length = 0
    mocks.setActiveTheme('github-light')
    resetPierreWorkerPoolForTesting()
    vi.stubGlobal('Worker', vi.fn())
  })

  afterEach(() => {
    resetPierreWorkerPoolForTesting()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('shares a singleton pool across nested/sibling providers and disposes after idle TTL', () => {
    const { rerender, unmount } = render(
      <PierreWorkerPoolProvider>
        <PierreWorkerPoolProvider>
          <div>child</div>
        </PierreWorkerPoolProvider>
      </PierreWorkerPoolProvider>
    )

    expect(mocks.poolInstances).toHaveLength(1)
    mocks.setActiveTheme('github-dark')
    rerender(
      <PierreWorkerPoolProvider>
        <div>child</div>
      </PierreWorkerPoolProvider>
    )
    expect(mocks.poolInstances[0].setRenderOptions).toHaveBeenCalledWith({ theme: 'github-dark' })

    unmount()
    expect(mocks.poolInstances[0].terminate).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(PIERRE_WORKER_IDLE_TTL_MS - 1)
    })
    expect(mocks.poolInstances[0].terminate).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(mocks.poolInstances[0].terminate).toHaveBeenCalledTimes(1)
  })
})
