import type { FileDiffMetadata } from '@pierre/diffs'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { createContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  PIERRE_WORKER_IDLE_TTL_MS,
  PierreWorkerPoolProvider,
  resetPierreWorkerPoolForTesting
} from '../PierreWorkerPoolProvider'
import { extractDiffLines, StyledDiffView } from '../StyledDiffView'

const mocks = vi.hoisted(() => {
  const poolInstances: Array<{ terminate: ReturnType<typeof vi.fn>; setRenderOptions: ReturnType<typeof vi.fn> }> = []
  let activeTheme = 'github-light'
  const parseDiffFromFile = vi.fn(
    (oldFile: { name: string; contents: string } | null, newFile: { name: string; contents: string } | null) => ({
      name: newFile?.name ?? oldFile?.name ?? '',
      type: 'change' as const,
      hunks: [],
      splitLineCount: 2,
      unifiedLineCount: 2,
      isPartial: false,
      deletionLines: oldFile ? oldFile.contents.split('\n') : [],
      additionLines: newFile ? newFile.contents.split('\n') : [],
      deletionCharacterCount: 0,
      additionCharacterCount: 0
    })
  )
  const parsePatchFiles = vi.fn((patch: string) => {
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
  const capturedDiffProps: Array<{ fileDiff: FileDiffMetadata; options: Record<string, unknown> }> = []
  return {
    poolInstances,
    getActiveTheme: () => activeTheme,
    setActiveTheme: (theme: string) => {
      activeTheme = theme
    },
    parseDiffFromFile,
    parsePatchFiles,
    capturedDiffProps
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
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
  return {
    WorkerPoolContext,
    FileDiff: (props: {
      fileDiff: FileDiffMetadata
      options: Record<string, unknown>
      lineAnnotations?: Array<{ side: string; lineNumber: number }>
      renderAnnotation?: (annotation: unknown, diff: FileDiffMetadata) => React.ReactNode
    }) => {
      mocks.capturedDiffProps.push({ fileDiff: props.fileDiff, options: props.options })
      const annotation = props.lineAnnotations?.[0]
      return (
        <div data-testid="mock-pierre-file-diff" data-diff-style={String(props.options.diffStyle)}>
          <span>{props.fileDiff.name}</span>
          {props.options.enableGutterUtility && typeof props.options.onGutterUtilityClick === 'function' ? (
            <button
              type="button"
              onClick={() =>
                (props.options.onGutterUtilityClick as (range: unknown) => void)({
                  start: 2,
                  end: 2,
                  side: 'additions',
                  endSide: 'additions'
                })
              }>
              Trigger gutter comment
            </button>
          ) : null}
          {annotation && props.renderAnnotation ? props.renderAnnotation(annotation, props.fileDiff) : null}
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
    mocks.parseDiffFromFile.mockClear()
    mocks.parsePatchFiles.mockClear()
  })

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
      side: 'additions',
      startLine: 2,
      endLine: 2,
      lines: 'const b = 3',
      comment: 'Use const instead'
    })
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
