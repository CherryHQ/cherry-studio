import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildInlineErrorDetailRequest } from '@renderer/services/AppErrorDetailService'
import { projectAppErrorContext } from '@shared/utils/appErrorSnapshot'

import GraphvizPreview from '../GraphvizPreview'

const mocks = vi.hoisted(() => ({
  renderSvgInShadowHost: vi.fn(),
  renderFunction: undefined as ((content: string, container: HTMLDivElement) => Promise<void>) | undefined,
  failure: undefined as unknown,
  layoutProps: vi.fn()
}))

vi.mock('@cherrystudio/ui/mermaid', () => ({
  resolveMermaidTheme: () => ({ roles: { border: '#111111', text: '#222222', line: '#333333' } })
}))

vi.mock('../hooks/useDebouncedRender', () => ({
  useDebouncedRender: (
    _content: string,
    renderFunction: (content: string, container: HTMLDivElement) => Promise<void>,
    options: { describeForReport?: (cause: unknown) => string }
  ) => {
    mocks.renderFunction = renderFunction
    const { failure } = mocks
    return {
      containerRef: { current: null },
      error: failure ? 'failed' : null,
      cause: failure ?? null,
      reportMessage: failure ? options.describeForReport?.(failure) : undefined,
      isLoading: false
    }
  }
}))

vi.mock('../ImagePreviewLayout', () => ({
  default: (props: { children: ReactNode; cause: unknown; reportMessage?: string }) => {
    mocks.layoutProps(props)
    return <>{props.children}</>
  }
}))

vi.mock('../utils', () => ({
  renderSvgInShadowHost: mocks.renderSvgInShadowHost
}))

async function renderDot(content: string): Promise<string> {
  render(<GraphvizPreview>{content}</GraphvizPreview>)
  await mocks.renderFunction?.(content, document.createElement('div'))
  return mocks.renderSvgInShadowHost.mock.lastCall?.[0] as string
}

describe('GraphvizPreview', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.renderFunction = undefined
    mocks.failure = undefined
  })

  it('draws the diagram in the theme colours on a transparent background', async () => {
    const svg = await renderDot('digraph { a -> b }')

    expect(svg).toContain('<ellipse fill="none" stroke="#111111"')
    expect(svg).toContain('fill="#222222">a</text>')
    expect(svg).toContain('<path fill="none" stroke="#333333"')
    expect(svg).not.toContain('fill="white"')
  })

  it('keeps colours the source sets itself', async () => {
    const svg = await renderDot('digraph { node [color=red]; a -> b [color=green] }')

    expect(svg).toContain('<ellipse fill="none" stroke="red"')
    expect(svg).toContain('<path fill="none" stroke="green"')
  })

  it.each(['digraph "a{b"', '/* { */ digraph example'])('themes the body after the DOT header %s', async (header) => {
    const svg = await renderDot(`${header} { a -> b }`)

    expect(svg).toContain('<ellipse fill="none" stroke="#111111"')
    expect(svg).toContain('<path fill="none" stroke="#333333"')
  })

  it.each([
    { dot: 'digraph { a -> "PRIVATE_MARKER salary }', reported: 'syntax error in line 1 scanning a quoted string' },
    { dot: 'digraph { a -> PRIVATE_MARKER -> }', reported: 'syntax error in line 1' },
    { dot: 'digraph {\n a -> b\n PRIVATE_MARKER ->\n}', reported: 'syntax error in line 4' }
  ])('keeps the parser reason in Details and reports it without the source: $reported', async ({ dot, reported }) => {
    const { rerender } = render(<GraphvizPreview>{dot}</GraphvizPreview>)
    const cause = await mocks.renderFunction?.(dot, document.createElement('div')).catch((error: unknown) => error)
    mocks.failure = cause
    rerender(<GraphvizPreview>{`${dot} `}</GraphvizPreview>)

    const { cause: error, reportMessage } = mocks.layoutProps.mock.lastCall![0]
    const request = buildInlineErrorDetailRequest({
      error,
      reportMessage,
      source: 'preview',
      operation: 'preview.render'
    })

    // Graphviz names the offending token or quotes the string after the line it reports.
    expect(request.error?.message).toMatch(/syntax error in line \d+.*(near|starting)/s)
    for (const view of ['export', 'upload'] as const) {
      const report = projectAppErrorContext(request.context, view)
      expect(report.message).toBe(reported)
      expect(JSON.stringify(report)).not.toContain('PRIVATE_MARKER')
    }
  })
})
