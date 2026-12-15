import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useInvalidateCache } from '@data/hooks/useDataApi'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'

import AddMcpServerModal from '../AddMcpServerModal'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  patch: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  t: vi.fn<(key: string, options?: Record<string, unknown>) => string>((key) => key),
  invalidate: vi.fn(),
  persistedIsActive: new Map<string, boolean>(),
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

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    warning: mocks.toastWarning
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: mocks.t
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
    created.forEach((server) => mocks.persistedIsActive.set(server.id, server.isActive))
    return created
  })
  const onClose = vi.fn()
  const user = userEvent.setup()

  render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="json" />)

  fireEvent.change(screen.getByRole('textbox', { name: 'server config' }), {
    target: { value: JSON.stringify(config) }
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
    mocks.persistedIsActive.clear()
    mocks.toastError.mockReset()
    mocks.toastSuccess.mockReset()
    mocks.toastWarning.mockReset()
    mocks.t.mockClear()
    mocks.ipcRequest.mockReset()
    mocks.ipcRequest.mockResolvedValue(undefined)
    mocks.listSnapshots.length = 0
    mocks.invalidate.mockReset()
    mocks.invalidate.mockImplementation(async (key: string) => {
      if (key === '/mcp-servers') mocks.listSnapshots.push([...mocks.persistedIsActive.values()])
    })
    vi.mocked(useInvalidateCache).mockReturnValue(mocks.invalidate)
    mocks.patch.mockReset()
    mocks.patch.mockImplementation(async (path: string, { body }: { body: { isActive?: boolean } }) => {
      const id = path.replace('/mcp-servers/', '')
      if (body.isActive !== undefined) mocks.persistedIsActive.set(id, body.isActive)
    })
  })

  it('imports every server from a multi-server JSON config', async () => {
    const { onSuccess, onClose } = await importJson(twoServerConfig)

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(onSuccess).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'pkulaw-law-search',
        type: 'streamableHttp',
        baseUrl: 'https://apim-gateway.pkulaw.com/mcp-law-search-service'
      }),
      expect.objectContaining({
        name: 'pkulaw-law-keyword',
        type: 'streamableHttp',
        baseUrl: 'https://apim-gateway.pkulaw.com/mcp-law'
      })
    ])
    expect(onClose).toHaveBeenCalledTimes(1)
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

  it('leaves imported servers enabled once they connect', async () => {
    await importJson(twoServerConfig)

    await waitFor(() => expect([...mocks.persistedIsActive.values()]).toEqual([true, true]))
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.listSnapshots.at(-1)).toEqual([true, true])
  })

  it('keeps an unreachable imported server enabled and reports the failure', async () => {
    mocks.ipcRequest.mockRejectedValue(new Error('connect ECONNREFUSED'))

    await importJson({ mcpServers: { broken: { type: 'streamablehttp', baseUrl: 'https://127.0.0.1:1/mcp' } } })

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('broken' + 'settings.mcp.addServer.importFrom.connectionFailed')
    )
    expect([...mocks.persistedIsActive.values()]).toEqual([true])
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

  it('still installs a new package whose preview arrives after the modal was closed', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()
    let resolvePreview!: (value: unknown) => void

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') return new Promise((resolve) => (resolvePreview = resolve))
      if (route === 'plugin.install.confirm') {
        return { id: 'late-dxt', display: { displayName: 'Late DXT' }, skills: [], mcpServers: [] }
      }
      return undefined
    })

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />)
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'late.dxt', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.preview_archive', expect.anything())
    )

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    resolvePreview({ previewId: 'prev-late', isUpgrade: false })

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('settings.plugins.installSuccess'))
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.confirm', { previewId: 'prev-late' })
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.cancel', expect.anything())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('releases an upgrade preview that arrives after the modal was closed and says it was not applied', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()
    let resolvePreview!: (value: unknown) => void

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') return new Promise((resolve) => (resolvePreview = resolve))
      return undefined
    })

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />)
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'late.dxt', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.preview_archive', expect.anything())
    )

    await user.keyboard('{Escape}')
    resolvePreview({
      previewId: 'prev-late-upgrade',
      isUpgrade: true,
      existingVersion: '1.0.0',
      version: '2.0.0',
      display: { displayName: 'Late DXT' },
      skills: [],
      mcpServers: []
    })

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'prev-late-upgrade' })
    )
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())
    expect(screen.queryByRole('button', { name: 'settings.plugins.confirmUpdate' })).not.toBeInTheDocument()
    expect(mocks.toastWarning).toHaveBeenCalledWith('settings.mcp.addServer.importFrom.upgradeNotApplied')
    expect(mocks.t).toHaveBeenCalledWith('settings.mcp.addServer.importFrom.upgradeNotApplied', {
      name: 'Late DXT',
      version: '2.0.0'
    })
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('releases an upgrade preview that arrives after the modal unmounted', async () => {
    const user = userEvent.setup()
    let resolvePreview!: (value: unknown) => void

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') return new Promise((resolve) => (resolvePreview = resolve))
      return undefined
    })

    const { unmount } = render(
      <AddMcpServerModal visible onClose={vi.fn()} onSuccess={vi.fn()} initialImportMethod="dxt" />
    )
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'late.dxt', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.preview_archive', expect.anything())
    )

    unmount()
    resolvePreview({
      previewId: 'prev-unmounted-upgrade',
      isUpgrade: true,
      version: '2.0.0',
      display: { displayName: 'Late DXT' }
    })

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'prev-unmounted-upgrade' })
    )
    expect(mocks.toastWarning).toHaveBeenCalledWith('settings.mcp.addServer.importFrom.upgradeNotApplied')
  })

  it('reports an install that fails after the modal was closed only through a toast', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()
    let rejectConfirm!: (reason: unknown) => void

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.preview_archive') return { previewId: 'prev-closed', isUpgrade: false }
      if (route === 'plugin.install.confirm') return new Promise((_, reject) => (rejectConfirm = reject))
      return undefined
    })

    render(<AddMcpServerModal visible onClose={onClose} onSuccess={onSuccess} initialImportMethod="dxt" />)
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'closed.dxt', { type: 'application/octet-stream' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([80, 75, 3, 4]).buffer
    })

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.confirm', { previewId: 'prev-closed' })
    )

    await user.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    rejectConfirm(new Error('disk full'))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('settings.mcp.addServer.importFrom.dxtProcessFailed')
    )
    expect(screen.queryByText('disk full')).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)

    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file)
    expect(screen.getByRole('button', { name: 'common.confirm' })).toBeEnabled()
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
})
