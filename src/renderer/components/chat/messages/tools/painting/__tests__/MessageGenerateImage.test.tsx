import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'
import type * as SharedFileUtils from '@shared/utils/file'

import { projectToolCall } from '../../model/projectToolCall'
import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'
import { isGeneratedImageResultPart } from '../generateImageTool'
import { MessageGenerateImageToolTitle } from '../MessageGenerateImage'

const mocks = vi.hoisted(() => ({
  getPhysicalPath: vi.fn(),
  messageListActions: undefined as
    | { addGeneratedImageToComposer?: (image: { url: string; name: string }) => void }
    | undefined
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: { width: number; height: number; ratio: string }) =>
      args ? `${key}: ${args.width} × ${args.height} · ${args.ratio}` : key
  })
}))
vi.mock('@shared/utils/file', async (importOriginal) => ({
  ...(await importOriginal<typeof SharedFileUtils>()),
  toSafeFileUrl: (path: string) => `file://${path}`
}))
vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListTopicId: () => undefined,
  useOptionalMessageListActions: () => mocks.messageListActions
}))
vi.mock('@renderer/components/ImageViewer', () => ({
  default: ({ src }: { src: string }) => (
    <div data-testid="image-viewer" data-src={src}>
      {src}
    </div>
  )
}))

function createImageView(
  overrides: {
    rawOutput?: unknown
    execution?: ToolExecutionState
    approval?: ToolCallView['approval']
  } = {}
): ToolCallView {
  return {
    id: 'tc1',
    identity: {
      toolCallId: 'tc1',
      wireName: 'generate_image',
      displayName: 'generate_image',
      toolType: 'builtin'
    },
    input: { prompt: 'a cat' },
    execution: overrides.execution ?? {
      phase: 'done',
      output: { storage: 'inline', raw: overrides.rawOutput, isError: false }
    },
    ...(overrides.approval ? { approval: overrides.approval } : {}),
    turnEnded: false
  }
}

function mcpImageView(rawOutput: unknown): ToolCallView {
  return {
    id: 'tc-agent',
    identity: {
      toolCallId: 'tc-agent',
      wireName: 'mcp__cherry-tools__generate_image',
      displayName: 'generate_image',
      toolType: 'mcp',
      mcp: {
        serverId: 'cherry-tools',
        serverName: 'cherry-tools',
        toolName: 'generate_image'
      }
    },
    input: { prompt: 'a cat' },
    execution: {
      phase: 'done',
      output: { storage: 'inline', raw: rawOutput, isError: false }
    },
    turnEnded: false
  }
}

describe('MessageGenerateImageToolTitle', () => {
  beforeEach(() => {
    mocks.messageListActions = undefined
    mocks.getPhysicalPath.mockReset().mockResolvedValue('/data/f1.png')
    ;(window as unknown as { api: unknown }).api = {
      ipcApi: {
        request: async (route: string, input: unknown) =>
          route === 'file.get_physical_path' ? { ok: true, data: await mocks.getPhysicalPath(input) } : undefined
      }
    }
  })

  it.each([
    [128, 80, '8:5'],
    [128, 128, '1:1']
  ])('shows decoded dimensions %i × %i', async (width, height, ratio) => {
    class DecodedImage {
      naturalWidth = width
      naturalHeight = height
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('Image', DecodedImage)
    try {
      render(<MessageGenerateImageToolTitle view={createImageView({ rawOutput: [{ id: 'f1', name: 'a.png' }] })} />)
      expect(
        await screen.findByText(`chat.input.tools.generate_image.actual_dimensions: ${width} × ${height} · ${ratio}`)
      ).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows unavailable when decoding fails', async () => {
    class BrokenImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.())
      }
    }
    vi.stubGlobal('Image', BrokenImage)
    try {
      render(<MessageGenerateImageToolTitle view={createImageView({ rawOutput: [{ id: 'f1', name: 'a.png' }] })} />)
      expect(await screen.findByText('chat.input.tools.generate_image.dimensions_unavailable')).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    { id: 'f1', name: 'a.png' },
    { id: 'f1', name: 'a.png', metadata: { format: 'png', frameCount: 1 }, warning: 'GIF request not met' }
  ])('renders historical and inspected generated images resolved to file URLs: %j', async (file) => {
    render(<MessageGenerateImageToolTitle view={createImageView({ rawOutput: [file] })} />)
    await waitFor(() => expect(screen.getByTestId('image-viewer')).toHaveTextContent('file:///data/f1.png'))
    expect(mocks.getPhysicalPath).toHaveBeenCalledWith({ id: 'f1' })
  })

  it('groups multiple generated images into one preview sequence', async () => {
    mocks.getPhysicalPath.mockImplementation(({ id }: { id: string }) => Promise.resolve(`/data/${id}.png`))
    render(
      <MessageGenerateImageToolTitle
        view={createImageView({
          rawOutput: [
            { id: 'f1', name: 'a.png' },
            { id: 'f2', name: 'b.png' }
          ]
        })}
      />
    )
    await waitFor(() => expect(screen.getAllByTestId('image-viewer')).toHaveLength(2))
    expect(screen.getAllByTestId('image-viewer').map((image) => image.getAttribute('data-src'))).toEqual([
      'file:///data/f1.png',
      'file:///data/f2.png'
    ])
  })

  it('uses the matching image name when only part of a generated image group resolves', async () => {
    const addGeneratedImageToComposer = vi.fn()
    mocks.messageListActions = { addGeneratedImageToComposer }
    mocks.getPhysicalPath
      .mockReset()
      .mockImplementation(({ id }: { id: string }) =>
        id === 'f1' ? Promise.reject(new Error('gone')) : Promise.resolve(`/data/${id}.png`)
      )
    render(
      <MessageGenerateImageToolTitle
        view={createImageView({
          rawOutput: [
            { id: 'f1', name: 'a.png' },
            { id: 'f2', name: 'b.png' }
          ]
        })}
      />
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'chat.input.use_as_reference' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'chat.input.use_as_reference' }))

    expect(addGeneratedImageToComposer).toHaveBeenCalledWith({
      url: 'file:///data/f2.png',
      name: 'b.png'
    })
  })

  it('does not show the reference action when the message surface does not provide it', async () => {
    render(<MessageGenerateImageToolTitle view={createImageView({ rawOutput: [{ id: 'f1', name: 'a.png' }] })} />)
    await waitFor(() => expect(screen.getByTestId('image-viewer')).toHaveTextContent('file:///data/f1.png'))
    expect(screen.queryByRole('button', { name: 'chat.input.use_as_reference' })).not.toBeInTheDocument()
  })

  it('renders agent MCP image blocks without resolving FileEntry paths', () => {
    render(
      <MessageGenerateImageToolTitle
        view={mcpImageView({
          content: [
            { type: 'text', text: 'Generated image' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
          ]
        })}
      />
    )

    expect(screen.getByTestId('image-viewer')).toHaveTextContent('data:image/png;base64,iVBORw0KGgo=')
    expect(mocks.getPhysicalPath).not.toHaveBeenCalled()
  })

  it('renders resource-backed image previews without FileEntry or inline base64 reads', () => {
    const uri = 'cherry-media://tool-result/topic/message/call/0'
    render(
      <MessageGenerateImageToolTitle
        view={mcpImageView({
          content: [{ type: 'resource_link', uri, name: 'image', mimeType: 'image/png' }]
        })}
      />
    )
    expect(screen.getByTestId('image-viewer')).toHaveAttribute('data-src', uri)
    expect(mocks.getPhysicalPath).not.toHaveBeenCalled()
  })

  it('shows localized failure copy (not the English MCP text) when no image block was returned', () => {
    render(
      <MessageGenerateImageToolTitle
        view={mcpImageView({ content: [{ type: 'text', text: 'Image generation failed' }] })}
      />
    )

    expect(screen.getByText('chat.input.tools.generate_image.failed')).toBeInTheDocument()
    expect(screen.queryByText('Image generation failed')).not.toBeInTheDocument()
    expect(screen.queryByTestId('image-viewer')).not.toBeInTheDocument()
  })

  it('shows localized failure copy (not the English error note) when generation returned an error', () => {
    render(<MessageGenerateImageToolTitle view={createImageView({ rawOutput: { error: 'boom' } })} />)
    expect(screen.getByText('chat.input.tools.generate_image.failed')).toBeInTheDocument()
    expect(screen.queryByText('boom')).not.toBeInTheDocument()
    expect(screen.queryByTestId('image-viewer')).not.toBeInTheDocument()
  })

  it('keeps the resolvable images when only some FileEntry paths fail', async () => {
    mocks.getPhysicalPath
      .mockReset()
      .mockImplementation(({ id }: { id: string }) =>
        id === 'f2' ? Promise.reject(new Error('gone')) : Promise.resolve(`/data/${id}.png`)
      )
    render(
      <MessageGenerateImageToolTitle
        view={createImageView({
          rawOutput: [
            { id: 'f1', name: 'a.png' },
            { id: 'f2', name: 'b.png' }
          ]
        })}
      />
    )
    await waitFor(() => expect(screen.getByTestId('image-viewer')).toHaveTextContent('file:///data/f1.png'))
    expect(screen.getAllByTestId('image-viewer')).toHaveLength(1)
    expect(screen.queryByText('chat.input.tools.generate_image.failed')).not.toBeInTheDocument()
  })

  it('falls back to an error note (not a perpetual spinner) when path resolution fails', async () => {
    mocks.getPhysicalPath.mockReset().mockRejectedValue(new Error('file gone'))
    render(<MessageGenerateImageToolTitle view={createImageView({ rawOutput: [{ id: 'f1', name: 'a.png' }] })} />)
    await waitFor(() => expect(screen.getByText('chat.input.tools.generate_image.failed')).toBeInTheDocument())
    expect(screen.queryByTestId('image-viewer')).not.toBeInTheDocument()
  })

  it('renders a spinner while the tool is still running', () => {
    render(<MessageGenerateImageToolTitle view={createImageView({ execution: { phase: 'running' } })} />)
    expect(screen.getByTestId('spinner')).toHaveTextContent('chat.input.tools.generate_image.generating')
  })

  it('renders the denied outcome and rejection reason instead of a perpetual spinner', () => {
    render(
      <MessageGenerateImageToolTitle
        view={createImageView({
          execution: { phase: 'denied', reason: 'Use the approved image provider instead' },
          approval: { approved: false, reason: 'Use the approved image provider instead' }
        })}
      />
    )

    expect(screen.getByText('agent.toolPermission.decisionDenied')).toBeInTheDocument()
    expect(screen.getByText('Use the approved image provider instead')).toBeInTheDocument()
    expect(screen.queryByTestId('spinner')).not.toBeInTheDocument()
  })

  it.each(['mcp__image_generation__generate_image', 'mcp__cherry_tools__generate_image'])(
    'renders Pi nested %s GenerateImageOutput via file.get_physical_path without failure copy',
    async (toolName) => {
      const part: CherryMessagePart = {
        type: 'dynamic-tool',
        toolCallId: 'script-1/1',
        toolName,
        state: 'output-available',
        input: { prompt: 'a red square' },
        output: [{ id: 'f1', name: 'red-square.png' }],
        callProviderMetadata: {
          pi: { parentToolCallId: 'script-1', nested: true, resultOmitted: false },
          cherry: {
            transport: 'pi-durable',
            tool: { type: 'mcp', serverId: 'image-generation', serverName: 'image-generation', name: 'generate_image' }
          }
        }
      }
      expect(isGeneratedImageResultPart(part)).toBe(true)
      render(<MessageGenerateImageToolTitle view={projectToolCall(part)!} />)
      await waitFor(() => expect(screen.getByTestId('image-viewer')).toHaveTextContent('file:///data/f1.png'))
      expect(mocks.getPhysicalPath).toHaveBeenCalledWith({ id: 'f1' })
      expect(screen.queryByText('chat.input.tools.generate_image.failed')).not.toBeInTheDocument()
    }
  )

  it.each([
    {
      label: 'plain text failure note',
      part: {
        type: 'dynamic-tool' as const,
        toolCallId: 'script-1/2',
        toolName: 'mcp__image_generation__generate_image',
        state: 'output-available' as const,
        input: { prompt: 'a red square' },
        output: 'No painting model is configured',
        callProviderMetadata: {
          pi: { parentToolCallId: 'script-1', nested: true, resultOmitted: false },
          cherry: {
            transport: 'pi-durable',
            tool: { type: 'mcp', serverId: 'image-generation', serverName: 'image-generation', name: 'generate_image' }
          }
        }
      }
    },
    {
      label: 'output-error state',
      part: {
        type: 'dynamic-tool' as const,
        toolCallId: 'script-1/3',
        toolName: 'mcp__cherry_tools__generate_image',
        state: 'output-error' as const,
        input: { prompt: 'a blue circle' },
        errorText: 'Image generation failed',
        callProviderMetadata: {
          pi: { parentToolCallId: 'script-1', nested: true, resultOmitted: false },
          cherry: {
            transport: 'pi-durable',
            tool: { type: 'mcp', serverId: 'image-generation', serverName: 'image-generation', name: 'generate_image' }
          }
        }
      }
    }
  ])('renders failure copy for Pi nested generate_image with $label', ({ part }) => {
    expect(isGeneratedImageResultPart(part)).toBe(false)
    render(<MessageGenerateImageToolTitle view={projectToolCall(part)!} />)
    expect(screen.getByText('chat.input.tools.generate_image.failed')).toBeInTheDocument()
    expect(screen.queryByTestId('image-viewer')).not.toBeInTheDocument()
  })
})
