import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import { toast } from '@renderer/services/toast'

import { FileProcessingApiKeyList } from '../components/FileProcessingApiKeyList'

const setApiKeysMock = vi.hoisted(() => vi.fn())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/components/icons/EditIcon', () => ({
  default: ({ size }: { size?: number }) => <span data-size={size}>edit</span>
}))

vi.mock('@cherrystudio/ui', () => ({
  HelpTooltip: MockCherrystudioUI.HelpTooltip,
  ScrollArea: MockCherrystudioUI.ScrollArea,
  Button: ({ asChild, children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) => {
    if (asChild) {
      return <>{children}</>
    }

    return (
      <button type="button" {...props}>
        {children}
      </button>
    )
  },
  Dialog: ({ children, open }: React.HTMLAttributes<HTMLDivElement> & { open?: boolean }) =>
    open === false ? null : <>{children}</>,
  DialogContent: ({
    children,
    closeOnOverlayClick,
    ...props
  }: React.HTMLAttributes<HTMLDivElement> & { closeOnOverlayClick?: boolean }) => {
    return (
      <div role="dialog" {...props}>
        {children}
      </div>
    )
  },
  DialogHeader: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
  DialogTitle: ({ children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) => <h2 {...props}>{children}</h2>,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Tooltip: ({ children }: React.HTMLAttributes<HTMLDivElement> & { content?: React.ReactNode; delay?: number }) => (
    <>{children}</>
  )
}))

describe('FileProcessingApiKeyList', () => {
  let loggerErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    loggerErrorSpy = vi.spyOn(mockRendererLoggerService, 'error').mockImplementation(() => {})
    setApiKeysMock.mockReset()
    setApiKeysMock.mockImplementation((_id: string, keys: string[]) =>
      preferenceService.set('feature.file_processing.overrides', { mistral: { apiKeys: keys.map(() => '••••••••') } })
    )
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockResolvedValue(undefined)
      }
    })
  })

  it('adds API keys through the file processing list', async () => {
    render(<FileProcessingApiKeyList processorId="mistral" apiKeys={[]} onSetApiKeys={setApiKeysMock} />)

    fireEvent.click(screen.getByRole('button', { name: /common.add/ }))
    fireEvent.change(screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder'), {
      target: { value: ' key-1 ' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(setApiKeysMock).toHaveBeenCalledWith('mistral', ['key-1'])
    })
    await waitFor(() => {
      expect(screen.queryByPlaceholderText('settings.provider.api.key.new_key.placeholder')).not.toBeInTheDocument()
    })
    expect(screen.queryByText('error.no_api_key')).not.toBeInTheDocument()
    expect(screen.getByText('••••••••')).toBeInTheDocument()
  })

  it('rejects duplicate API keys', async () => {
    render(<FileProcessingApiKeyList processorId="mistral" apiKeys={['key-1']} onSetApiKeys={setApiKeysMock} />)

    fireEvent.click(screen.getByRole('button', { name: /common.add/ }))
    fireEvent.change(screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder'), {
      target: { value: 'key-1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    expect(setApiKeysMock).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith('settings.provider.api.key.error.duplicate')
    })
  })

  it('deletes the selected masked slot without dropping the last credential', async () => {
    vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({ ok: true, data: { value: 'last-key' } })
    render(
      <FileProcessingApiKeyList
        processorId="mistral"
        apiKeys={['••••••••', '••••••••', '••••••••']}
        onSetApiKeys={setApiKeysMock}
      />
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'common.delete' })[0])
    await waitFor(() => expect(setApiKeysMock).toHaveBeenCalledWith('mistral', ['last-key', '••••••••']))
  })
  it('removes the last API key', async () => {
    render(<FileProcessingApiKeyList processorId="mistral" apiKeys={['key-1']} onSetApiKeys={setApiKeysMock} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))

    await waitFor(() => {
      expect(setApiKeysMock).toHaveBeenCalledWith('mistral', [])
    })
    await waitFor(() => {
      expect(screen.queryByText('key-1')).not.toBeInTheDocument()
    })
    expect(screen.getByText('error.no_api_key')).toBeInTheDocument()
  })

  it('keeps editing when API key persistence fails', async () => {
    const error = new Error('persist failed')
    setApiKeysMock.mockRejectedValueOnce(error)
    render(<FileProcessingApiKeyList processorId="mistral" apiKeys={[]} onSetApiKeys={setApiKeysMock} />)

    fireEvent.click(screen.getByRole('button', { name: /common.add/ }))
    fireEvent.change(screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder'), {
      target: { value: 'key-1' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.tool.file_processing.errors.save_failed')
    })
    expect(loggerErrorSpy).toHaveBeenCalledWith('Failed to save file processing API key', error)
    expect(screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder')).toHaveValue('key-1')
  })

  it('reports remove failures without treating the deletion as successful', async () => {
    const error = new Error('persist failed')
    setApiKeysMock.mockRejectedValueOnce(error)
    render(<FileProcessingApiKeyList processorId="mistral" apiKeys={['key-1']} onSetApiKeys={setApiKeysMock} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.tool.file_processing.errors.save_failed')
    })
    expect(loggerErrorSpy).toHaveBeenCalledWith('Failed to remove file processing API key', error)
    expect(screen.getByText('••••••••')).toBeInTheDocument()
  })

  it('uses the latest apiKeys snapshot when remounted', () => {
    const { unmount } = render(
      <FileProcessingApiKeyList processorId="mistral" apiKeys={['key-1']} onSetApiKeys={setApiKeysMock} />
    )

    expect(screen.getByText('••••••••')).toBeInTheDocument()

    unmount()
    render(<FileProcessingApiKeyList processorId="mistral" apiKeys={['••••••••abcd']} onSetApiKeys={setApiKeysMock} />)

    expect(screen.queryByText('key-1')).not.toBeInTheDocument()
    expect(screen.getByText('••••••••abcd')).toBeInTheDocument()
  })
})
