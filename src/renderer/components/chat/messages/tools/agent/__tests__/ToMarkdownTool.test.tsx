import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => `${key}:${options?.count ?? ''}` })
}))
vi.mock('../../shared/ClickableFilePath', () => ({
  ClickableFilePath: ({ path, displayName }: { path: string; displayName?: string }) => (
    <span data-testid="file-path" data-path={path}>
      {displayName ?? path}
    </span>
  )
}))
vi.mock('../../shared/GenericTools', () => ({
  SkeletonValue: ({ value }: { value: ReactNode }) => <>{value}</>
}))

vi.mock('../../ToolHeader', () => ({
  default: ({ params, stats }: { params?: ReactNode; stats?: ReactNode }) => (
    <div data-testid="tool-header">
      {params}
      <span data-testid="stats">{stats}</span>
    </div>
  )
}))

import { ToMarkdownTool } from '../ToMarkdownTool'

const receipt = (path: string, chars: number) => ({
  content: [{ type: 'text', text: JSON.stringify({ path, chars }) }]
})

const Harness = (props: { input?: unknown; output?: unknown }) => {
  const presentation = ToMarkdownTool(props)
  return (
    <>
      <div data-testid="to-markdown-header">
        {presentation.header}
        {presentation.headerLink}
        {presentation.headerTrailing}
      </div>
      {presentation.renderBody?.()}
    </>
  )
}

describe('ToMarkdownTool', () => {
  it('shows the source file by name and links the converted Markdown', () => {
    render(
      <Harness input={{ path: '/Users/me/Data/Files/019fd4ff.pptx' }} output={receipt('/tmp/to-markdown/a.md', 4210)} />
    )

    const paths = screen.getAllByTestId('file-path')
    // The source keeps its basename in the header; the receipt path is the expandable body.
    expect(paths[0]).toHaveAttribute('data-path', '/Users/me/Data/Files/019fd4ff.pptx')
    expect(paths[0]).toHaveTextContent('019fd4ff.pptx')
    expect(paths[1]).toHaveAttribute('data-path', '/tmp/to-markdown/a.md')
    expect(screen.getByText('message.tools.units.char:4210')).toBeInTheDocument()
  })

  it('shows only the basename for a Windows source path', () => {
    render(<Harness input={{ path: 'C:\\docs\\report.pdf' }} />)

    const source = screen.getByTestId('file-path')
    expect(source).toHaveAttribute('data-path', 'C:\\docs\\report.pdf')
    expect(source).toHaveTextContent('report.pdf')
  })

  it('renders no body and no stats when the conversion failed', () => {
    render(
      <Harness
        input={{ path: '/tmp/secret.pptx' }}
        output={{ content: [{ type: 'text', text: 'Error: File not found: /tmp/secret.pptx' }], isError: true }}
      />
    )

    expect(screen.getAllByTestId('file-path')).toHaveLength(1)
    expect(screen.queryByText(/message\.tools\.units\.char/)).not.toBeInTheDocument()
  })

  it('parses unwrapped MCP content-array receipts', () => {
    render(
      <Harness
        input={{ path: '/Users/me/Data/Files/report.pdf' }}
        output={[{ type: 'text', text: JSON.stringify({ path: '/tmp/to-markdown/unwrapped.md', chars: 1280 }) }]}
      />
    )

    const paths = screen.getAllByTestId('file-path')
    expect(paths[0]).toHaveAttribute('data-path', '/Users/me/Data/Files/report.pdf')
    expect(paths[1]).toHaveAttribute('data-path', '/tmp/to-markdown/unwrapped.md')
    expect(screen.getByText('message.tools.units.char:1280')).toBeInTheDocument()
  })

  it('parses nested ACP content-block receipts', () => {
    render(
      <Harness
        input={{ path: '/Users/me/Data/Files/acp.pdf' }}
        output={[
          {
            type: 'content',
            content: { type: 'text', text: JSON.stringify({ path: '/tmp/to-markdown/acp.md', chars: 950 }) }
          }
        ]}
      />
    )

    const paths = screen.getAllByTestId('file-path')
    expect(paths[0]).toHaveAttribute('data-path', '/Users/me/Data/Files/acp.pdf')
    expect(paths[1]).toHaveAttribute('data-path', '/tmp/to-markdown/acp.md')
    expect(screen.getByText('message.tools.units.char:950')).toBeInTheDocument()
  })

  it('survives a partial streaming input with no path yet', () => {
    render(<Harness input={{}} />)
    expect(screen.queryByTestId('file-path')).toBeNull()
  })
})
