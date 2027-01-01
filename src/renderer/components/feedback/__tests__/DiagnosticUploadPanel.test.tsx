// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { diagnosticsErrorCodes } from '@shared/ipc/errors/diagnostics'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'
import type { AppErrorContext } from '@shared/types/appError'
import type { DiagnosticAiDiagnosis } from '@shared/types/diagnosticAi'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { DIAGNOSTIC_FEEDBACK_FORM_URL } from '@shared/utils/diagnostics'

const mocks = vi.hoisted(() => ({
  loggerError: vi.fn(),
  request: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  translations: {
    'settings.about.diagnostics.actions.cancel': 'Cancel',
    'settings.about.diagnostics.actions.close': 'Close',
    'common.delete': 'Delete',
    'common.loading': 'Loading...',
    'settings.about.diagnostics.actions.reveal': 'Show in folder',
    'settings.about.diagnostics.errors.busy': 'Another diagnostic bundle operation is already in progress',
    'settings.about.diagnostics.errors.reveal_failed': 'Could not open the file location',
    'settings.about.diagnostics.inspecting': 'Inspecting diagnostic data…',
    'settings.about.diagnostics.report.acknowledgement':
      'Upload logs for troubleshooting only. They may contain device information and other data.',
    'settings.about.diagnostics.report.ai_diagnosis_included': 'The AI diagnostic result is included.',
    'settings.about.diagnostics.report.include_incident_context':
      'Include this conversation’s history and the failed turn’s model requests and responses, if available.',
    'settings.about.diagnostics.report.copy_id': 'Copy feedback ID',
    'settings.about.diagnostics.report.copy_url': 'Copy status link',
    'settings.about.diagnostics.report.description_label': 'Problem description',
    'settings.about.diagnostics.report.description_required': 'A problem description is required',
    'settings.about.diagnostics.report.description_too_long': 'The problem description is too long',
    'settings.about.diagnostics.report.failure_reasons.service_unavailable':
      'The diagnostic report service is temporarily unavailable. Try again later or use manual feedback.',
    'settings.about.diagnostics.report.feedback_id': 'Feedback ID',
    'settings.about.diagnostics.report.processing_status': 'Processing status',
    'settings.about.diagnostics.report.open_failed': 'Could not open the diagnostic status page.',
    'settings.about.diagnostics.report.open_location': 'Open location',
    'settings.about.diagnostics.report.open_manual_form': 'Manual feedback',
    'settings.about.diagnostics.report.retry': 'Retry',
    'settings.about.diagnostics.report.save_locally': 'Save locally',
    'settings.about.diagnostics.report.saving': 'Saving diagnostic report…',
    'settings.about.diagnostics.report.status_url': 'Status link',
    'settings.about.diagnostics.report.submitting': 'Submitting diagnostic report…',
    'settings.about.diagnostics.report.success_title': 'Diagnostic report submitted',
    'settings.about.diagnostics.status.pending': 'Pending',
    'settings.about.feedback.history.open': 'Open status page',
    'settings.about.diagnostics.report.saved_locally': 'Saved locally',
    'settings.about.diagnostics.range_title': 'Time range',
    'settings.about.diagnostics.ranges.24h': 'Last 24 hours',
    'settings.about.diagnostics.ranges.3d': 'Last 3 days',
    'settings.about.diagnostics.ranges.7d': 'Last 7 days',
    'settings.about.diagnostics.sources.chat_records.title': 'Chat history',
    'settings.about.diagnostics.sources.logs.title': 'App logs',
    'settings.about.diagnostics.sources.traces.title': 'Detailed activity records',
    'settings.about.diagnostics.upload.actions.consent_upload': 'Submit diagnostic report',
    'settings.about.diagnostics.upload.errors.discard_failed': 'Could not close the problem report. Try again.',
    'settings.about.diagnostics.upload.errors.open_form_failed': 'Could not open the feedback form',
    'settings.about.diagnostics.upload.errors.save_failed': 'Could not save the diagnostic report',
    'settings.about.diagnostics.upload.manual.title': 'Diagnostic report was not submitted',
    'settings.about.diagnostics.upload.unknown.description':
      'Could not confirm whether this submission succeeded. Save the diagnostic file locally, then contact the Cherry Studio support team or upload it through the Feishu form via Manual feedback. Retrying may submit the same diagnostic report again.',
    'settings.about.diagnostics.upload.unknown.title': 'Submission result is unknown'
  } as Record<string, string>
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (...args: unknown[]) => mocks.request(...args) }
}))

vi.mock('@renderer/services/LoggerService', () => ({
  loggerService: { withContext: () => ({ error: mocks.loggerError }) }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
    success: (...args: unknown[]) => mocks.toastSuccess(...args)
  },
  toastInlineError: (message: string) => mocks.toastError({ title: message, data: { suppressDetail: true } })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => mocks.translations[key] ?? key })
}))

import { DiagnosticUploadPanel } from '../DiagnosticUploadPanel'

const bundleId = '9de71f3c-f4cf-4311-a3f3-86f12a930451'
const reportId = 'opaque-report-id'
const fallbackPath = AbsoluteFilePathSchema.parse('/tmp/cherry-studio-diagnostics.zip')

const uploadedResult: Extract<OutputFor<'diagnostics.bundle.upload'>, { status: 'uploaded' }> = {
  reportId,
  reportUrl: `https://api.cherry-ai.com/diagnostics/${reportId}`,
  processingStatus: 'pending',
  historySaved: true,
  status: 'uploaded'
}

const submissionFailedResult: Extract<OutputFor<'diagnostics.bundle.upload'>, { status: 'submission_failed' }> = {
  bundleId,
  fileName: 'cherry-studio-diagnostics.zip',
  reason: 'service_unavailable',
  status: 'submission_failed'
}

const submissionUnknownResult: Extract<OutputFor<'diagnostics.bundle.upload'>, { status: 'submission_unknown' }> = {
  bundleId,
  fileName: 'cherry-studio-diagnostics.zip',
  status: 'submission_unknown'
}

const busyResult: Extract<OutputFor<'diagnostics.bundle.upload'>, { status: 'busy' }> = { status: 'busy' }

const savedUploadResult: Extract<OutputFor<'diagnostics.bundle.save_upload'>, { status: 'saved' }> = {
  bundleId,
  fileName: 'saved-diagnostics.zip',
  filePath: fallbackPath,
  status: 'saved'
}

async function completeReview(user: ReturnType<typeof userEvent.setup>, description = '  App freezes on launch.  ') {
  await user.type(screen.getByRole('textbox', { name: 'Problem description' }), description)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Submit diagnostic report' })).toBeEnabled())
}

async function closeResultDialog(user: ReturnType<typeof userEvent.setup>) {
  const closeButton = (await screen.findAllByRole('button', { name: 'Delete' })).find(
    (button) => button.textContent === 'Delete'
  )
  expect(closeButton).toBeDefined()
  await user.click(closeButton!)
}

function TestDiagnosticUploadPanel({
  aiDiagnosis,
  errorContext,
  initialDescription = '',
  incident,
  onBusyChange,
  onClose = () => undefined
}: {
  readonly aiDiagnosis?: DiagnosticAiDiagnosis
  readonly errorContext?: AppErrorContext
  readonly initialDescription?: string
  readonly incident?: { topicId: string; messageId: string }
  readonly onBusyChange?: (busy: boolean) => void
  readonly onClose?: () => void
}) {
  const [description, setDescription] = useState(initialDescription)
  return (
    <DiagnosticUploadPanel
      aiDiagnosis={aiDiagnosis}
      incident={incident}
      description={description}
      errorContext={errorContext}
      onBusyChange={onBusyChange}
      onClose={onClose}
      onDescriptionChange={setDescription}
    />
  )
}

function DiagnosticUploadDialog({
  initialDescription,
  onOpenChange,
  open
}: {
  readonly initialDescription?: string
  readonly onOpenChange: (open: boolean) => void
  readonly open: boolean
}) {
  if (!open) return null
  return <TestDiagnosticUploadPanel initialDescription={initialDescription} onClose={() => onOpenChange(false)} />
}

describe('DiagnosticUploadPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return uploadedResult
      return undefined
    })
  })

  it('renders the controlled problem-report form without creating another dialog', async () => {
    const onDescriptionChange = vi.fn()
    const user = userEvent.setup()
    render(
      <DiagnosticUploadPanel description="Reviewed issue" onDescriptionChange={onDescriptionChange} onClose={vi.fn()} />
    )

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    const description = screen.getByRole('textbox', { name: 'Problem description' })
    expect(description).toHaveValue('Reviewed issue')
    await user.type(description, '!')
    expect(onDescriptionChange).toHaveBeenLastCalledWith('Reviewed issue!')
  })

  it('validates an empty description on submit and keeps the error current while editing', async () => {
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)

    const submit = screen.getByRole('button', { name: 'Submit diagnostic report' })
    const description = screen.getByRole('textbox', { name: 'Problem description' })
    const acknowledgement = screen.getByRole('checkbox', {
      name: 'Upload logs for troubleshooting only. They may contain device information and other data.'
    })

    expect(acknowledgement).toBeChecked()
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)

    expect(description).toHaveAttribute('aria-invalid', 'true')
    expect(description).toHaveAttribute('aria-describedby', 'diagnostic-description-error')
    expect(screen.getByText('A problem description is required')).toBeInTheDocument()
    expect(mocks.request.mock.calls.filter(([route]) => route === 'diagnostics.bundle.upload')).toHaveLength(0)

    await user.type(description, 'App freezes on launch.')
    expect(description).toHaveAttribute('aria-invalid', 'false')
    expect(description).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText('A problem description is required')).not.toBeInTheDocument()

    await user.clear(description)
    expect(screen.getByText('A problem description is required')).toBeInTheDocument()
  })

  it('validates an overlong description only after submit', async () => {
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)

    const submit = screen.getByRole('button', { name: 'Submit diagnostic report' })
    const description = screen.getByRole('textbox', { name: 'Problem description' })
    await user.click(description)
    await user.paste('x'.repeat(4097))

    expect(screen.queryByText('The problem description is too long')).not.toBeInTheDocument()
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)

    expect(screen.getByText('The problem description is too long')).toBeInTheDocument()
    expect(mocks.request.mock.calls.filter(([route]) => route === 'diagnostics.bundle.upload')).toHaveLength(0)
  })

  it('uploads diagnostics without chat history and blocks submission when unchecked', async () => {
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)

    const description = screen.getByRole('textbox', { name: 'Problem description' })
    const acknowledgement = screen.getByRole('checkbox', {
      name: 'Upload logs for troubleshooting only. They may contain device information and other data.'
    })
    const submit = screen.getByRole('button', { name: 'Submit diagnostic report' })
    expect(acknowledgement).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: /include chat history/i })).not.toBeInTheDocument()
    expect(submit).toBeEnabled()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.queryByText('Time range')).not.toBeInTheDocument()
    await user.type(description, '  App freezes on launch.  ')
    await user.click(acknowledgement)
    expect(acknowledgement).not.toBeChecked()
    expect(submit).toBeDisabled()
    await user.click(acknowledgement)
    await waitFor(() => expect(submit).toBeEnabled())

    await user.type(description, ' Please investigate. ')
    expect(acknowledgement).toBeChecked()
    await user.click(submit)

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.upload', {
        description: 'App freezes on launch.   Please investigate.',
        includeLogs: true,
        includeTraces: true,
        range: '24h'
      })
    )
  })

  it('uploads the same error context that opened the report', async () => {
    const errorContext: AppErrorContext = {
      id: 'op-1',
      message: 'quota exceeded',
      occurredAt: '2026-01-01T00:00:00.000Z',
      operation: 'painting.generate',
      responseBody: '{"error":"quota"}',
      source: 'painting',
      statusCode: 429
    }
    const user = userEvent.setup()
    render(<TestDiagnosticUploadPanel errorContext={errorContext} />)
    await completeReview(user)

    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        'diagnostics.bundle.upload',
        expect.objectContaining({
          description: 'App freezes on launch.',
          errorContext,
          includeLogs: true,
          includeTraces: true,
          range: '24h'
        })
      )
    )
  })

  it.each([false, true])('attaches the errored conversation only with opt-in (%s)', async (optIn) => {
    const user = userEvent.setup()
    render(
      <TestDiagnosticUploadPanel
        initialDescription="A model request failed"
        incident={{ topicId: 'errored-conversation', messageId: 'failed-message' }}
      />
    )

    const chatHistory = screen.getByRole('checkbox', {
      name: 'Include this conversation’s history and the failed turn’s model requests and responses, if available.'
    })
    expect(chatHistory).not.toBeChecked()
    if (optIn) await user.click(chatHistory)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    expect(await screen.findByText(reportId)).toBeInTheDocument()
    expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.upload', {
      description: 'A model request failed',
      incident: { topicId: 'errored-conversation', messageId: 'failed-message' },
      includeIncidentContext: optIn,
      includeLogs: true,
      includeTraces: false,
      range: '24h'
    })
  })

  it.each([false, true])('sends a failed-message AI analysis only with the chat opt-in (%s)', async (optIn) => {
    const aiDiagnosis: DiagnosticAiDiagnosis = {
      source: 'doctor-agent',
      status: 'completed',
      text: 'The previous message asked for a long summary.',
      topicId: 'errored-conversation',
      messageId: 'failed-message'
    }
    const user = userEvent.setup()
    render(
      <TestDiagnosticUploadPanel
        aiDiagnosis={aiDiagnosis}
        initialDescription="A model request failed"
        incident={{ topicId: 'errored-conversation', messageId: 'failed-message' }}
      />
    )

    expect(screen.queryByText('The AI diagnostic result is included.')).not.toBeInTheDocument()
    if (optIn) {
      await user.click(
        screen.getByRole('checkbox', {
          name: 'Include this conversation’s history and the failed turn’s model requests and responses, if available.'
        })
      )
      expect(screen.getByText('The AI diagnostic result is included.')).toBeInTheDocument()
    }
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    expect(await screen.findByText(reportId)).toBeInTheDocument()
    const [, input] = mocks.request.mock.calls.find(([route]) => route === 'diagnostics.bundle.upload') ?? []
    expect(input?.aiDiagnosis).toEqual(optIn ? aiDiagnosis : undefined)
  })

  it('exposes no dismiss action while submitting and shows the report status details on success', async () => {
    let resolveUpload: (result: typeof uploadedResult) => void = () => undefined
    mocks.request.mockImplementation((route: string) => {
      if (route === 'diagnostics.bundle.upload') {
        return new Promise((resolve) => {
          resolveUpload = resolve
        })
      }
      return Promise.resolve(undefined)
    })
    const onBusyChange = vi.fn()
    const user = userEvent.setup()
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText')
    render(<TestDiagnosticUploadPanel onBusyChange={onBusyChange} />)
    await completeReview(user)

    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    expect(screen.getByRole('button', { name: 'Submitting diagnostic report…' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
    expect(onBusyChange).toHaveBeenLastCalledWith(true)

    resolveUpload(uploadedResult)
    expect(await screen.findByText('Diagnostic report submitted')).toBeInTheDocument()
    expect(screen.getByText('Feedback ID')).toBeInTheDocument()
    expect(screen.getByText(reportId)).toBeInTheDocument()
    expect(screen.getByText('Status link')).toBeInTheDocument()
    expect(screen.getByText(uploadedResult.reportUrl)).toBeInTheDocument()
    expect(screen.getByText('Pending')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open status page' })).toBeInTheDocument()
    expect(screen.queryByText(bundleId)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy feedback ID' }))
    expect(clipboardWrite).toHaveBeenCalledWith(reportId)
    expect(mocks.toastSuccess).toHaveBeenCalledWith('message.copy.success')
  })

  it('offers explicit recovery actions for a rejected submission without opening the manual form automatically', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'diagnostics.bundle.retry_upload') return uploadedResult
      return undefined
    })
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    expect(await screen.findByText('Diagnostic report was not submitted')).toBeInTheDocument()
    expect(
      screen.getByText(
        'The diagnostic report service is temporarily unavailable. Try again later or use manual feedback.'
      )
    ).toBeInTheDocument()
    expect(mocks.request).not.toHaveBeenCalledWith('system.shell.open_external_website', DIAGNOSTIC_FEEDBACK_FORM_URL)

    expect(screen.queryByRole('region', { name: 'Saved locally' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save locally' })).toBeInTheDocument()
    const manualFeedback = screen.getByRole('button', { name: 'Manual feedback' })
    const retry = screen.getByRole('button', { name: 'Retry' })

    await user.click(manualFeedback)
    expect(mocks.request).toHaveBeenCalledWith('system.shell.open_external_website', DIAGNOSTIC_FEEDBACK_FORM_URL)
    await user.click(retry)
    expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.retry_upload', { bundleId })
    expect(await screen.findByText(reportId)).toBeInTheDocument()
  })

  it('reports a busy upload without replacing the editable submission form', async () => {
    let uploadAttempts = 0
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return uploadAttempts++ === 0 ? busyResult : uploadedResult
      return undefined
    })
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Another diagnostic bundle operation is already in progress'
    )
    const description = screen.getByRole('textbox', { name: 'Problem description' })
    expect(description).toHaveValue('  App freezes on launch.  ')
    expect(screen.getByRole('button', { name: 'Submit diagnostic report' })).toBeEnabled()

    await user.clear(description)
    await user.type(description, 'The app freezes after reopening.')
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    expect(await screen.findByText(reportId)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mocks.request.mock.calls.filter(([route]) => route === 'diagnostics.bundle.upload')).toHaveLength(2)
    expect(mocks.request).toHaveBeenLastCalledWith('diagnostics.bundle.upload', {
      description: 'The app freezes after reopening.',
      includeLogs: true,
      includeTraces: true,
      range: '24h'
    })
  })

  it('saves a retained upload on demand and then exposes its selected filename and location', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'diagnostics.bundle.save_upload') return savedUploadResult
      return undefined
    })
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    await user.click(await screen.findByRole('button', { name: 'Save locally' }))

    expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.save_upload', { bundleId })
    const savedBundle = await screen.findByRole('region', { name: 'Saved locally' })
    expect(within(savedBundle).getByText('saved-diagnostics.zip')).toBeInTheDocument()
    expect(within(savedBundle).getByText('Saved locally')).toBeInTheDocument()
    await user.click(within(savedBundle).getByRole('button', { name: 'Open location' }))
    expect(mocks.request).toHaveBeenCalledWith('file.show_in_folder', { kind: 'path', path: fallbackPath })
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save locally' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('treats an already discarded retained upload as a successful close', async () => {
    let resolveDiscard: (result: OutputFor<'diagnostics.bundle.discard_upload'>) => void = () => undefined
    mocks.request.mockImplementation((route: string) => {
      if (route === 'diagnostics.bundle.upload') return Promise.resolve(submissionFailedResult)
      if (route === 'diagnostics.bundle.discard_upload') {
        return new Promise<OutputFor<'diagnostics.bundle.discard_upload'>>((resolve) => {
          resolveDiscard = resolve
        })
      }
      return Promise.resolve(undefined)
    })
    const onClose = vi.fn()
    const user = userEvent.setup()
    render(<TestDiagnosticUploadPanel onClose={onClose} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    await closeResultDialog(user)

    expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.discard_upload', { bundleId })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Loading...' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save locally' })).not.toBeInTheDocument()
    resolveDiscard({ status: 'not_found' })
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it('discards a retained upload when its owning dialog unmounts', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'diagnostics.bundle.discard_upload') return { status: 'discarded' }
      return undefined
    })
    const user = userEvent.setup()
    const { unmount } = render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    expect(await screen.findByText('Diagnostic report was not submitted')).toBeInTheDocument()

    unmount()

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.discard_upload', { bundleId }))
  })

  it('discards a retained upload that finishes after its owning dialog unmounts', async () => {
    let resolveUpload: (result: typeof submissionUnknownResult) => void = () => undefined
    mocks.request.mockImplementation((route: string) => {
      if (route === 'diagnostics.bundle.upload') {
        return new Promise((resolve) => {
          resolveUpload = resolve
        })
      }
      if (route === 'diagnostics.bundle.discard_upload') return Promise.resolve({ status: 'discarded' })
      return Promise.resolve(undefined)
    })
    const onBusyChange = vi.fn()
    const user = userEvent.setup()
    const { unmount } = render(<TestDiagnosticUploadPanel onBusyChange={onBusyChange} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    await waitFor(() =>
      expect(mocks.request.mock.calls.some(([route]) => route === 'diagnostics.bundle.upload')).toBe(true)
    )
    expect(onBusyChange).toHaveBeenLastCalledWith(true)

    unmount()
    expect(onBusyChange).toHaveBeenLastCalledWith(false)
    await act(async () => resolveUpload(submissionUnknownResult))

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.discard_upload', { bundleId }))
  })

  it('keeps a retained upload accessible when discard is busy', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'diagnostics.bundle.discard_upload') return { status: 'busy' }
      return undefined
    })
    const onOpenChange = vi.fn()
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={onOpenChange} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    await closeResultDialog(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Another diagnostic bundle operation is already in progress'
    )
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('keeps a retained upload accessible and reports a discard failure', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'diagnostics.bundle.discard_upload') throw new Error('discard failed')
      return undefined
    })
    const onOpenChange = vi.fn()
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={onOpenChange} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    await closeResultDialog(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not close the problem report. Try again.')
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('retries an unknown submission directly and keeps retry locked', async () => {
    let resolveRetry: (result: typeof uploadedResult) => void = () => undefined
    mocks.request.mockImplementation((route: string) => {
      if (route === 'diagnostics.bundle.upload') return Promise.resolve(submissionUnknownResult)
      if (route === 'diagnostics.bundle.retry_upload') {
        return new Promise((resolve) => {
          resolveRetry = resolve
        })
      }
      return Promise.resolve(undefined)
    })
    const onOpenChange = vi.fn()
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={onOpenChange} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))

    expect(await screen.findByText('Submission result is unknown')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Could not confirm whether this submission succeeded. Save the diagnostic file locally, then contact the Cherry Studio support team or upload it through the Feishu form via Manual feedback. Retrying may submit the same diagnostic report again.'
      )
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mocks.request).toHaveBeenCalledWith('diagnostics.bundle.retry_upload', { bundleId })
    expect(screen.queryByRole('dialog', { name: 'Retry diagnostic report?' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Submitting diagnostic report…' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()

    resolveRetry(uploadedResult)
    expect(await screen.findByText(reportId)).toBeInTheDocument()
  })

  it('keeps retry available when manually saving a retained upload fails', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'diagnostics.bundle.save_upload') throw new IpcError(diagnosticsErrorCodes.FALLBACK_SAVE_FAILED)
      return undefined
    })
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    await user.click(await screen.findByRole('button', { name: 'Save locally' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the diagnostic report')
    expect(screen.getByRole('button', { name: 'Save locally' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByText('Diagnostic report submitted')).not.toBeInTheDocument()
  })

  it('keeps the saved upload and retry when opening its location fails', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'diagnostics.bundle.save_upload') return savedUploadResult
      if (route === 'file.show_in_folder') throw new Error('reveal failed')
      return undefined
    })
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    await user.click(await screen.findByRole('button', { name: 'Save locally' }))
    const savedBundle = await screen.findByRole('region', { name: 'Saved locally' })
    await user.click(within(savedBundle).getByRole('button', { name: 'Open location' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the file location')
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(within(savedBundle).getByText('saved-diagnostics.zip')).toBeInTheDocument()
    expect(within(savedBundle).getByRole('button', { name: 'Open location' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('keeps manual feedback and retry when the feedback form cannot be opened', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return submissionFailedResult
      if (route === 'system.shell.open_external_website') throw new Error('form failed')
      return undefined
    })
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    await user.click(await screen.findByRole('button', { name: 'Manual feedback' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the feedback form')
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(screen.getByText('Diagnostic report was not submitted')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Manual feedback' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('keeps the submitted report when its status page cannot be opened', async () => {
    mocks.request.mockImplementation(async (route: string) => {
      if (route === 'diagnostics.bundle.upload') return uploadedResult
      if (route === 'system.shell.open_external_website') throw new Error('status failed')
      return undefined
    })
    const user = userEvent.setup()
    render(<DiagnosticUploadDialog open onOpenChange={vi.fn()} />)
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    await user.click(await screen.findByRole('button', { name: 'Open status page' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the diagnostic status page.')
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(screen.getByText(reportId)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open status page' })).toBeInTheDocument()
  })

  it('keeps the first AI snapshot in a retry upload after the prop changes', async () => {
    const first: DiagnosticAiDiagnosis = {
      source: 'error-summary',
      status: 'completed',
      text: 'First conclusion.'
    }
    const replacement: DiagnosticAiDiagnosis = {
      source: 'error-summary',
      status: 'completed',
      text: 'Replacement conclusion.'
    }
    let attempts = 0
    mocks.request.mockImplementation(async (route: string) => {
      if (route !== 'diagnostics.bundle.upload') return undefined
      attempts += 1
      if (attempts === 1) throw new Error('upload failed')
      return uploadedResult
    })
    const user = userEvent.setup()
    const view = render(<TestDiagnosticUploadPanel aiDiagnosis={first} />)

    expect(screen.getByText('The AI diagnostic result is included.')).toBeInTheDocument()
    await completeReview(user)
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    await waitFor(() => expect(attempts).toBe(1))

    view.rerender(<TestDiagnosticUploadPanel aiDiagnosis={replacement} />)
    expect(screen.getByText('The AI diagnostic result is included.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Submit diagnostic report' }))
    await waitFor(() => expect(attempts).toBe(2))

    const uploads = mocks.request.mock.calls.filter(([route]) => route === 'diagnostics.bundle.upload')
    expect(uploads).toHaveLength(2)
    expect(uploads[0]?.[1]).toEqual(expect.objectContaining({ aiDiagnosis: first }))
    expect(uploads[1]?.[1]).toEqual(expect.objectContaining({ aiDiagnosis: first }))
  })
})
