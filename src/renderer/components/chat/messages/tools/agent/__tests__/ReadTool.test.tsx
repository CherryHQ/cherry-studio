import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { AgentToolCallCard } from '../AgentToolCallCard'
import { extractReadToolImages } from '../readToolImages'

describe('extractReadToolImages', () => {
  it('extracts Pi/MCP inline PNG and JPEG, resource_link, Anthropic source.base64, legacy file, and ACP wrapped images', () => {
    expect(
      extractReadToolImages({
        content: [
          { type: 'image', data: 'UE5H', mimeType: 'image/png' },
          { type: 'text', text: '[info] Read image file [image/png].' }
        ],
        isError: false
      })
    ).toEqual(['data:image/png;base64,UE5H'])

    expect(
      extractReadToolImages({
        content: [
          { type: 'image', data: 'SlBFRw==', mimeType: 'image/jpeg' },
          { type: 'text', text: '[info] Read image file [image/jpeg].' }
        ],
        isError: false
      })
    ).toEqual(['data:image/jpeg;base64,SlBFRw=='])

    expect(
      extractReadToolImages({
        content: [
          {
            type: 'resource_link',
            uri: 'cherry-media://tool-result/agent-session%3As1/msg-1/call-1/0',
            name: 'image',
            mimeType: 'image/png'
          }
        ]
      })
    ).toEqual(['cherry-media://tool-result/agent-session%3As1/msg-1/call-1/0'])

    expect(
      extractReadToolImages([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'YWJj' } }])
    ).toEqual(['data:image/jpeg;base64,YWJj'])

    expect(extractReadToolImages({ type: 'image', file: { base64: 'ZGVm', type: 'image/png' } })).toEqual([
      'data:image/png;base64,ZGVm'
    ])

    expect(
      extractReadToolImages([{ type: 'content', content: { type: 'image', data: 'QUNQ', mimeType: 'image/webp' } }])
    ).toEqual(['data:image/webp;base64,QUNQ'])
  })

  it('rejects error outputs, unsafe/unsupported MIMEs, empty data, disallowed URIs, and unrecognized shapes', () => {
    expect(
      extractReadToolImages(
        { content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }], isError: false },
        { hasError: true }
      )
    ).toEqual([])
    expect(
      extractReadToolImages({ content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }], isError: true })
    ).toEqual([])
    expect(
      extractReadToolImages({ content: [{ type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' }] })
    ).toEqual([])
    expect(extractReadToolImages({ content: [{ type: 'image', data: 'AAAA', mimeType: 'application/pdf' }] })).toEqual(
      []
    )
    expect(extractReadToolImages({ content: [{ type: 'image', data: '   ', mimeType: 'image/png' }] })).toEqual([])
    expect(
      extractReadToolImages({
        content: [{ type: 'resource_link', uri: 'file:///tmp/secret.png', mimeType: 'image/png' }]
      })
    ).toEqual([])
    expect(
      extractReadToolImages({
        content: [{ type: 'resource_link', uri: 'https://example.com/a.png', mimeType: 'image/png' }]
      })
    ).toEqual([])
    expect(extractReadToolImages({ content: [{ type: 'unknown', payload: 'YWJj' }] })).toEqual([])
    expect(extractReadToolImages('private contents')).toEqual([])
    expect(extractReadToolImages({ $deferredToolResult: { topicId: 't', messageId: 'm', toolCallId: 'c' } })).toEqual(
      []
    )
  })
})

describe('ReadTool rendering', () => {
  it('keeps Read path-only for stored text results', () => {
    const { container } = render(
      <AgentToolCallCard
        toolName="Read"
        input={{ file_path: 'src/net/my file.ts', offset: 18 }}
        output="private contents"
        status="done"
      />
    )
    const fileLabel = screen.getByText('my file.ts')
    expect(fileLabel).toHaveTextContent(/^my file\.ts:18$/)
    expect(screen.getByText('src/net/my file.ts')).toBeInTheDocument()
    expect(container).not.toHaveTextContent('private contents')
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
  })

  it.each([
    [
      'Pi Durable PNG',
      {
        content: [
          { type: 'image', data: 'UE5HREFUQQ==', mimeType: 'image/png' },
          { type: 'text', text: '[info] Read image file [image/png].' }
        ],
        isError: false
      },
      'data:image/png;base64,UE5HREFUQQ==',
      'UE5HREFUQQ=='
    ],
    [
      'Pi Durable JPEG',
      {
        content: [
          { type: 'image', data: 'SlBFR0RBVEE=', mimeType: 'image/jpeg' },
          { type: 'text', text: '[info] Read image file [image/jpeg].' }
        ],
        isError: false
      },
      'data:image/jpeg;base64,SlBFR0RBVEE=',
      'SlBFR0RBVEE='
    ],
    [
      'cherry-media resource_link PNG',
      {
        content: [
          {
            type: 'resource_link',
            uri: 'cherry-media://tool-result/agent-session%3As1/msg-1/call-1/0',
            name: 'image',
            mimeType: 'image/png'
          },
          { type: 'text', text: '[info] Read image file [image/png].' }
        ],
        isError: false
      },
      'cherry-media://tool-result/agent-session%3As1/msg-1/call-1/0',
      'cherry-media://tool-result/'
    ],
    [
      'Claude Code source.base64 JPEG',
      [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'Q0xBVURF' } }],
      'data:image/jpeg;base64,Q0xBVURF',
      'Q0xBVURF'
    ]
  ])('renders %s inline without a disclosure button or raw JSON text', (_label, output, expectedSrc, rawFragment) => {
    const { container } = render(
      <AgentToolCallCard
        toolName="Read"
        input={{ file_path: '/workspace/photo.png' }}
        output={output as never}
        status="done"
      />
    )
    expect(screen.getByText('photo.png')).toBeInTheDocument()
    const img = container.querySelector('img')
    expect(img).not.toBeNull()
    expect(img).toHaveAttribute('src', expectedSrc)
    expect(container.textContent).not.toContain(rawFragment)
    expect(container.textContent).not.toContain('"type":"image"')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it.each([
    ['hasError=true', { content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }], isError: false }, true],
    [
      'output.isError=true',
      { content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }], isError: true },
      false
    ],
    [
      'image/svg+xml',
      { content: [{ type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' }], isError: false },
      false
    ],
    [
      'disallowed resource_link URI',
      { content: [{ type: 'resource_link', uri: 'file:///tmp/a.png', mimeType: 'image/png' }], isError: false },
      false
    ],
    ['unrecognized object', { content: [{ type: 'other', raw: 'SECRET' }], isError: false }, false]
  ])('falls back to path-only without img for %s', (_label, output, hasError) => {
    const { container } = render(
      <AgentToolCallCard
        toolName="Read"
        input={{ file_path: '/workspace/broken.png' }}
        output={output as never}
        hasError={hasError}
        status={hasError ? 'error' : 'done'}
      />
    )
    expect(screen.getByText('broken.png')).toBeInTheDocument()
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).not.toContain('SECRET')
    expect(container.textContent).not.toContain('"type":"image"')
    // A failed call keeps only its error Details action.
    expect(screen.queryAllByRole('button')).toHaveLength(hasError ? 1 : 0)
  })
})
