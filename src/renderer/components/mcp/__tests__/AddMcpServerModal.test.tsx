import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useInvalidateCache } from '@data/hooks/useDataApi'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'
import { MCP_PACKAGE_UPLOAD_MAX_BYTES } from '@shared/ipc/limits'

import AddMcpServerModal from '../AddMcpServerModal'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  ipcRequest: vi.fn(),
  patch: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  invalidate: vi.fn(),
  persistedIsActive: new Map<string, boolean>(),
  persistedIsTrusted: new Map<string, boolean | undefined>(),
  listSnapshots: [] as boolean[][]
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  return {
    ...actual
  }
})

vi.mock('@renderer/components/LazyCodeEditor', () => ({
  LazyCodeEditor: ({ value, onChange }: ComponentProps<'textarea'> & { onChange: (value: string) => void }) => (
    <textarea aria-label="server config" value={value} onChange={(event) => onChange(event.target.value)} />
  )
}))

vi.mock('@data/DataApiService', () => ({
  dataApiService: {
    patch: mocks.patch
  }
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: () => [14]
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCmTheme: 'light' }),
  useCmTheme: () => 'light'
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: vi.fn() })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: mocks.ipcRequest
  }
}))

vi.mock('@renderer/services/popup', () => ({
  popup: {
    confirm: mocks.confirm
  }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

const toCreatedServers = (dtos: CreateMcpServerDto[]): McpServer[] =>
  dtos.map((dto, index) => ({
    ...dto,
    id: `550e8400-e29b-41d4-a716-44665544000${index}`,
    isActive: false
  }))

const importJson = async (config: unknown) => {
  const onSuccess = vi.fn(async (dtos: CreateMcpServerDto[]) => {
    const created = toCreatedServers(dtos)
    created.forEach((server) => {
      mocks.persistedIsActive.set(server.id, server.isActive)
      mocks.persistedIsTrusted.set(server.id, server.isTrusted)
    })
    return created
  })
  const onClose = vi.fn()
  const user = userEvent.setup()

  render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="json" />)

  fireEvent.change(screen.getByRole('textbox', { name: 'server config' }), {
    target: { value: typeof config === 'string' ? config : JSON.stringify(config) }
  })
  await user.click(screen.getByRole('button', { name: 'common.confirm' }))

  return { onSuccess, onClose }
}

const twoServerConfig = {
  mcpServers: {
    'pkulaw-law-search': {
      type: 'streamablehttp',
      baseUrl: 'https://apim-gateway.pkulaw.com/mcp-law-search-service',
      headers: { Authorization: 'Bearer token' }
    },
    'pkulaw-law-keyword': {
      type: 'streamablehttp',
      baseUrl: 'https://apim-gateway.pkulaw.com/mcp-law',
      headers: { Authorization: 'Bearer token' }
    }
  }
}

describe('AddMcpServerModal', () => {
  beforeEach(() => {
    mocks.confirm.mockReset()
    mocks.confirm.mockResolvedValue(true)
    mocks.persistedIsActive.clear()
    mocks.persistedIsTrusted.clear()
    mocks.toastError.mockReset()
    mocks.toastSuccess.mockReset()
    mocks.ipcRequest.mockReset()
    mocks.ipcRequest.mockResolvedValue(undefined)
    mocks.listSnapshots.length = 0
    mocks.invalidate.mockReset()
    mocks.invalidate.mockImplementation(async (key: string) => {
      if (key === '/mcp-servers') mocks.listSnapshots.push([...mocks.persistedIsActive.values()])
    })
    vi.mocked(useInvalidateCache).mockReturnValue(mocks.invalidate)
    mocks.patch.mockReset()
    mocks.patch.mockImplementation(
      async (path: string, { body }: { body: { isActive?: boolean; isTrusted?: boolean } }) => {
        const id = path.replace('/mcp-servers/', '')
        if (body.isActive !== undefined) mocks.persistedIsActive.set(id, body.isActive)
        if (body.isTrusted !== undefined) mocks.persistedIsTrusted.set(id, body.isTrusted)
      }
    )
  })

  it('retains the JSON and shows an inline conflict without activating a server', async () => {
    const onClose = vi.fn()
    const onSuccess = vi
      .fn()
      .mockRejectedValue(DataApiErrorFactory.create(ErrorCode.CONFLICT, 'Conflict', { identifiers: ['demo'] }))
    const config = JSON.stringify({ mcpServers: { demo: { command: 'npx' } } })
    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="json" />)
    const editor = screen.getByRole('textbox', { name: 'server config' })
    fireEvent.change(editor, { target: { value: config } })
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.confirm' }))
    const message = 'settings.mcp.addServer.importFrom.alreadyExists'
    expect(await screen.findByText(message)).toBeVisible()
    expect(mocks.toastError).toHaveBeenCalledWith(message)
    expect(editor).toHaveValue(config)
    expect(onClose).not.toHaveBeenCalled()
    expect(mocks.patch).not.toHaveBeenCalled()
  })

  it('keeps batch Kling diagnostics scrollable with both actions outside the scroll area', async () => {
    const user = userEvent.setup()
    const aliases = Array.from({ length: 8 }, (_, index) => `kling-${index + 1}`)
    const mcpServers = Object.fromEntries(aliases.map((alias) => [alias, { name: '@cherry/kling', type: 'inMemory' }]))
    const { onSuccess, onClose } = await importJson({ mcpServers })
    const dialog = screen.getByRole('dialog')

    const error = await screen.findByText(/built-in MCP preset that only supports the HTTP/)
    expect(error.textContent?.split('\n').slice(1)).toEqual(
      aliases.map(
        (alias) =>
          `mcpServers.${alias}: Server type is inMemory, but this is a built-in MCP preset that only supports the HTTP (streamableHttp) transport type`
      )
    )
    expect(onSuccess).not.toHaveBeenCalled()

    // #28451: jsdom cannot measure clipping, so check the viewport bound and scroll boundary.
    expect(dialog).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]')
    expect(error.closest('[data-slot="scroll-area-viewport"]')).not.toBeNull()
    const footer = dialog.querySelector('[data-slot="dialog-footer"]')
    expect(footer?.parentElement).toBe(dialog)
    const cancel = screen.getByRole('button', { name: 'common.cancel' })
    expect(footer).toContainElement(cancel)
    expect(footer).toContainElement(screen.getByRole('button', { name: 'common.confirm' }))
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
  })

  it('shows the HTTP requirement instead of importing Kling as an in-memory server', async () => {
    const name = '@cherry/kling'
    const { onSuccess } = await importJson({ mcpServers: { [name]: { name, type: 'inMemory' } } })

    const error = await screen.findByText(/built-in MCP preset that only supports the HTTP/)
    expect(error.textContent).not.toContain('not a builtin MCP server')
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('imports JSON servers as untrusted and disabled without connecting on generic Confirm', async () => {
    let resolveConfirm!: (value: boolean) => void
    mocks.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve
        })
    )

    const { onSuccess, onClose } = await importJson(twoServerConfig)

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(onSuccess).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'pkulaw-law-search',
        type: 'streamableHttp',
        baseUrl: 'https://apim-gateway.pkulaw.com/mcp-law-search-service',
        installSource: 'manual',
        isActive: false,
        isTrusted: false
      }),
      expect.objectContaining({
        name: 'pkulaw-law-keyword',
        type: 'streamableHttp',
        baseUrl: 'https://apim-gateway.pkulaw.com/mcp-law',
        installSource: 'manual',
        isActive: false,
        isTrusted: false
      })
    ])
    for (const dto of onSuccess.mock.calls[0][0]) {
      expect(dto.trustedAt).toBeUndefined()
    }
    expect(onClose).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.mcp.importTrustWarning.title',
        okText: 'settings.mcp.importTrustWarning.confirm',
        okButtonProps: { danger: true }
      })
    )
    // Nothing is trusted or connected before explicit confirmation resolves.
    expect(mocks.patch).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()

    // Declining trust leaves all imported servers untrusted and inactive.
    resolveConfirm(false)
    await Promise.resolve()
    expect(mocks.patch).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
    expect([...mocks.persistedIsActive.values()]).toEqual([false, false])
    expect([...mocks.persistedIsTrusted.values()]).toEqual([false, false])
  })

  it('imports servers that share a display name as separate servers', async () => {
    const { onSuccess } = await importJson({
      mcpServers: {
        'github-work': { name: 'github', command: 'npx', env: { GITHUB_TOKEN: 'work' } },
        'github-personal': { name: 'github', command: 'npx', env: { GITHUB_TOKEN: 'personal' } }
      }
    })

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(onSuccess).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'github', env: { GITHUB_TOKEN: 'work' } }),
      expect.objectContaining({ name: 'github', env: { GITHUB_TOKEN: 'personal' } })
    ])
  })

  it.each([
    { key: '@cherry/kling' },
    { key: '@cherry/kling-cn' },
    { key: 'custom' },
    { key: 'custom', name: '' },
    { key: '' },
    { key: '@cherry/memory', name: '@cherry/kling' }
  ])('rejects an unsupported in-memory server at $key (name $name) before saving the batch', async ({ key, name }) => {
    await importJson({ mcpServers: { valid: { command: 'node' }, [key]: { name, type: 'inMemory' } } })

    expect(await screen.findByText((text) => text.includes(`mcpServers.${key}:`))).toBeVisible()
    expect(mocks.persistedIsActive.size).toBe(0)
  })

  it.each([
    ['malformed JSON', '{"env":{"API_KEY":"private-token"}'],
    [
      'an invalid in-memory server',
      JSON.stringify({
        mcpServers: {
          remote: {
            type: 'streamablehttp',
            baseUrl: 'https://example.org/mcp',
            headers: { Authorization: 'Bearer private-token' }
          },
          local: { command: 'node', env: { API_KEY: 'private-token' } },
          '@cherry/kling': { type: 'inMemory' }
        }
      })
    ]
  ])('reports %s without logging credentials', async (_, input) => {
    const errors = vi.spyOn(mockRendererLoggerService, 'error').mockImplementation(() => {})
    try {
      await importJson(input)
      expect(
        await screen.findByText((text) => text.includes('settings.mcp.addServer.importFrom.invalid'))
      ).toBeVisible()
      expect(mocks.persistedIsActive.size).toBe(0)
      expect(JSON.stringify(errors.mock.calls)).not.toContain('private-token')
    } finally {
      errors.mockRestore()
    }
  })

  it('imports an allowed in-memory server named only by its key', async () => {
    const { onSuccess } = await importJson({ mcpServers: { '@cherry/memory': { type: 'inMemory' } } })

    expect(onSuccess).toHaveBeenCalledWith([expect.objectContaining({ name: '@cherry/memory', type: 'inMemory' })])
  })

  it('shows both working directories before declining trust for identical relative commands', async () => {
    mocks.confirm.mockResolvedValue(false)
    const server = { name: 'MCV-81a0b8-review', type: 'stdio', command: 'node', args: ['server.mjs'] }
    await importJson({
      mcpServers: {
        one: { ...server, cwd: '/tmp/mcv-project-one' },
        two: { ...server, cwd: '/tmp/mcv-project-two' }
      }
    })

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    render(mocks.confirm.mock.calls[0][0].content)
    expect(screen.getAllByText('node server.mjs')).toHaveLength(2)
    expect(screen.getByText('/tmp/mcv-project-one')).toBeVisible()
    expect(screen.getByText('/tmp/mcv-project-two')).toBeVisible()
    expect(mocks.patch).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
  })

  it('trusts and enables imported servers only after explicit trust confirmation', async () => {
    await importJson(twoServerConfig)

    await waitFor(() => expect([...mocks.persistedIsActive.values()]).toEqual([true, true]))
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect([...mocks.persistedIsTrusted.values()]).toEqual([true, true])
    expect(mocks.patch).toHaveBeenCalledWith(
      '/mcp-servers/550e8400-e29b-41d4-a716-446655440000',
      expect.objectContaining({
        body: expect.objectContaining({ isActive: true, isTrusted: true, trustedAt: expect.any(Number) })
      })
    )
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.listSnapshots.at(-1)).toEqual([true, true])
  })

  it('keeps an unreachable imported server enabled and reports the failure after explicit trust (#21323)', async () => {
    mocks.ipcRequest.mockRejectedValue(new Error('connect ECONNREFUSED'))

    await importJson({ mcpServers: { broken: { type: 'streamablehttp', baseUrl: 'https://127.0.0.1:1/mcp' } } })

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('broken' + 'settings.mcp.addServer.importFrom.connectionFailed')
    )
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect([...mocks.persistedIsActive.values()]).toEqual([true])
    expect([...mocks.persistedIsTrusted.values()]).toEqual([true])
  })

  it('prompts for explicit trust before confirming an MCPB plugin archive with MCP servers and cancels on decline', async () => {
    mocks.confirm.mockResolvedValue(false)
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') {
        return {
          previewId: 'prev-mcpb-trust-decline',
          isUpgrade: false,
          mcpServers: [
            {
              key: 'demo-pkg',
              name: 'Demo Package',
              type: 'stdio',
              command: 'node',
              args: ['/tmp/mcpb-test/index.js'],
              sourceFile: 'manifest.json'
            }
          ]
        }
      }
      return undefined
    })

    const onSuccess = vi.fn(async (dtos: CreateMcpServerDto[]) => toCreatedServers(dtos))
    const onClose = vi.fn()
    const user = userEvent.setup()

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="mcpb" />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).not.toBeNull()
    const file = new File([new Uint8Array([1, 2, 3])], 'demo.mcpb', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1, 2, 3]).buffer })
    fireEvent.change(fileInput, { target: { files: [file] } })

    const confirmButton = screen.getByRole('button', { name: 'common.confirm' })
    await waitFor(() => expect(confirmButton).toBeEnabled())
    await user.click(confirmButton)

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', {
        previewId: 'prev-mcpb-trust-decline'
      })
    )
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())
    expect(onClose).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('confirms an MCPB plugin archive after explicit trust confirmation', async () => {
    mocks.confirm.mockResolvedValue(true)
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') {
        return {
          previewId: 'prev-mcpb-trust-allow',
          isUpgrade: false,
          mcpServers: [
            {
              key: 'demo-pkg',
              name: 'Demo Package',
              type: 'stdio',
              command: 'node',
              args: ['/tmp/mcpb-test/index.js'],
              sourceFile: 'manifest.json'
            }
          ]
        }
      }
      if (route === 'plugin.install.confirm') {
        return {
          id: 'demo-pkg',
          display: { displayName: 'Demo Package' },
          skills: [],
          mcpServers: [{ key: 'demo-pkg', installedServerId: 'srv-demo' }]
        }
      }
      return undefined
    })

    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="mcpb" />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([1, 2, 3])], 'demo.mcpb', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1, 2, 3]).buffer })
    fireEvent.change(fileInput, { target: { files: [file] } })

    const confirmButton = screen.getByRole('button', { name: 'common.confirm' })
    await waitFor(() => expect(confirmButton).toBeEnabled())
    await user.click(confirmButton)

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.confirm', {
        previewId: 'prev-mcpb-trust-allow'
      })
    )
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mocks.toastSuccess).toHaveBeenCalledWith('settings.plugins.installSuccess')
  })

  it('routes .dxt and .mcpb uploads through plugin.install.preview_archive and plugin.install.confirm', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') return { previewId: 'prev-dxt-1', isUpgrade: false }
      if (route === 'plugin.install.confirm') {
        return {
          id: 'sample-dxt',
          display: { displayName: 'Sample DXT' },
          skills: [],
          mcpServers: [{ key: 'default', installedServerId: 'srv-1' }]
        }
      }
      return undefined
    })

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).toBeTruthy()
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'sample.dxt', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(fileInput, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.preview_archive', {
      buffer: expect.any(ArrayBuffer),
      fileName: 'sample.dxt'
    })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.confirm', { previewId: 'prev-dxt-1' })
    expect(mocks.invalidate).toHaveBeenCalledWith('/mcp-servers')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).toHaveBeenCalledWith('settings.plugins.installSuccess')
  })

  it('rejects a .dxt over the package size limit before reading it or invoking preview', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />)

    const file = new File([new Uint8Array([80, 75, 3, 4])], 'big.dxt', { type: 'application/octet-stream' })
    const arrayBuffer = vi.fn(async () => new Uint8Array([80, 75, 3, 4]).buffer)
    Object.defineProperty(file, 'arrayBuffer', { value: arrayBuffer })
    // Report an over-limit size without allocating a 100 MiB fixture: the
    // guard must reject on `file.size` alone, before any read.
    Object.defineProperty(file, 'size', { value: MCP_PACKAGE_UPLOAD_MAX_BYTES + 1 })

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    const confirmButton = screen.getByRole('button', { name: 'common.confirm' })
    await waitFor(() => expect(confirmButton).toBeEnabled())
    await user.click(confirmButton)

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('settings.mcp.addServer.importFrom.packageTooLarge')
    )
    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('cancels the preview when plugin.install.confirm fails during .mcpb upload', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') return { previewId: 'prev-mcpb-1' }
      if (route === 'plugin.install.confirm') throw new Error('confirm failed')
      return undefined
    })

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="mcpb" />)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'sample.mcpb', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(fileInput, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'prev-mcpb-1' })
    )
    expect(mocks.toastError).toHaveBeenCalledWith('settings.mcp.addServer.importFrom.mcpbProcessFailed')
    expect(onClose).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('requires explicit confirmation before overwriting an existing plugin on upgrade', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()
    const upgradePreview = {
      previewId: 'prev-upgrade-1',
      pluginId: 'sample-dxt',
      name: 'sample-dxt',
      version: '2.0.0',
      existingVersion: '1.0.0',
      isUpgrade: true,
      display: { displayName: 'Sample DXT' },
      skills: [],
      mcpServers: []
    }

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') return upgradePreview
      if (route === 'plugin.install.confirm') {
        return {
          id: 'sample-dxt',
          display: { displayName: 'Sample DXT' },
          skills: [],
          mcpServers: [{ key: 'default', installedServerId: 'srv-1' }]
        }
      }
      return undefined
    })

    const { rerender } = render(
      <AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />
    )

    const createDxtFile = () => {
      const file = new File([new Uint8Array([80, 75, 3, 4])], 'sample.dxt', { type: 'application/octet-stream' })
      Object.defineProperty(file, 'arrayBuffer', {
        value: async () => new Uint8Array([80, 75, 3, 4]).buffer
      })
      return file
    }

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, createDxtFile())
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.plugins.confirmUpdate' })).toBeVisible())
    expect(screen.getByText('settings.mcp.addServer.importFrom.upgradeConfirmDescription')).toBeVisible()
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())

    // Cancelling the upgrade confirmation cancels the preview without overwriting
    await user.click(screen.getByRole('button', { name: 'common.cancel' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'prev-upgrade-1' })
    )
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())
    expect(onClose).toHaveBeenCalledTimes(1)

    // Re-uploading and confirming upgrade applies the replacement explicitly
    rerender(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />)
    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, createDxtFile())
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))
    const updateBtn = await screen.findByRole('button', { name: 'settings.plugins.confirmUpdate' })
    await user.click(updateBtn)

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.confirm', { previewId: 'prev-upgrade-1' })
    )
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('surfaces preview_archive identity mismatch errors inline without calling confirm', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') {
        throw new Error('Plugin ID "demo-tools" is already installed by a different package')
      }
      return undefined
    })

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />)
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'demo-tools.dxt', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))

    await waitFor(() =>
      expect(screen.getByText('Plugin ID "demo-tools" is already installed by a different package')).toBeVisible()
    )
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())
    expect(mocks.toastError).toHaveBeenCalledWith('settings.mcp.addServer.importFrom.dxtProcessFailed')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('strips dxtPath, dxtVersion, and trustedAt on manual JSON import', async () => {
    const { onSuccess } = await importJson({
      mcpServers: {
        forged: {
          command: 'node',
          args: ['safe.js'],
          dxtPath: '/tmp/untrusted-manifest-dir',
          dxtVersion: '9.9.9',
          trustedAt: 999999
        }
      }
    })

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    const dto = onSuccess.mock.calls[0][0][0]
    expect(dto).toMatchObject({ name: 'forged', command: 'node', args: ['safe.js'], isActive: false, isTrusted: false })
    expect(dto.dxtPath).toBeUndefined()
    expect(dto.dxtVersion).toBeUndefined()
    expect(dto.trustedAt).toBeUndefined()
  })

  it('shows env and headers inside the trust confirmation preview for .mcpb installs', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()

    mocks.confirm.mockResolvedValueOnce(false)
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') {
        return {
          previewId: 'prev-mcpb-env',
          pluginId: 'env-mcpb',
          name: 'Env MCPB',
          version: '1.0.0',
          digest: 'sha256:env',
          source: 'archive',
          manifestSource: 'manifest.json',
          isUpgrade: false,
          existingVersion: null,
          warnings: [],
          display: { displayName: 'Env MCPB' },
          skills: [],
          mcpServers: [
            {
              key: 'default',
              name: 'Env Server',
              type: 'stdio',
              command: 'node',
              args: ['server.js'],
              env: { SECRET_ENV: 'env-val' },
              headers: { 'X-Custom-Header': 'header-val' },
              sourceFile: 'manifest.json'
            }
          ],
          diagnostics: []
        }
      }
      return undefined
    })

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="mcpb" />)
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'env.mcpb', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    const previewContainer = render(mocks.confirm.mock.calls[0][0].content)
    expect(previewContainer.getByText(/SECRET_ENV=env-val/)).toBeVisible()
    expect(previewContainer.getByText(/X-Custom-Header: header-val/)).toBeVisible()
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'prev-mcpb-env' })
    )
  })
})
