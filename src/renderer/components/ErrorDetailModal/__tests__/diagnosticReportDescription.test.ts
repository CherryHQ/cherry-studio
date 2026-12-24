import { describe, expect, it } from 'vitest'

import type { SerializedError } from '@renderer/types/error'
import { diagnosticDescriptionByteLength } from '@shared/utils/diagnostics'

import {
  buildDiagnosticReportDescription,
  buildErrorContextReportDescription,
  DIAGNOSTIC_REPORT_PREFILL_MAX_BYTES,
  type DiagnosticReportDescriptionLabels,
  diagnosticMachineLocationId,
  diagnosticReportFields,
  formatDiagnosticReportLocation,
  resolveDiagnosticReportLocation
} from '../diagnosticReportDescription'

const labels: DiagnosticReportDescriptionLabels = {
  errorMessage: 'Error message',
  location: 'Location',
  model: 'Model'
}

describe('buildDiagnosticReportDescription', () => {
  it('projects normalized location, combined model, and combined error fields in display order', () => {
    const error = {
      name: ' ProviderError ',
      message: ' failed ',
      stack: null,
      status: 503,
      statusCode: 429
    } as SerializedError

    expect(
      diagnosticReportFields({
        diagnosisContext: { modelId: ' gpt-5 ', providerId: ' OpenAI ' },
        error,
        location: ' Home conversation '
      })
    ).toEqual([
      { id: 'location', value: 'Home conversation' },
      { id: 'model', value: 'OpenAI:gpt-5' },
      { id: 'errorMessage', value: 'ProviderError: failed' }
    ])
  })

  it('keeps whichever model and error parts are available', () => {
    expect(
      diagnosticReportFields({
        diagnosisContext: { modelId: 'gpt-5' },
        error: { name: null, message: 'failed', stack: null },
        location: 'Home conversation'
      })
    ).toEqual([
      { id: 'location', value: 'Home conversation' },
      { id: 'model', value: 'gpt-5' },
      { id: 'errorMessage', value: 'failed' }
    ])

    expect(
      diagnosticReportFields({
        error: { name: 'AuthError', message: 'Unauthorized', stack: null },
        localizedErrorMessage: 'API Key 无效，请检查并重新配置',
        location: 'Home conversation'
      })
    ).toEqual([
      { id: 'location', value: 'Home conversation' },
      { id: 'errorMessage', value: 'API Key 无效，请检查并重新配置 (Unauthorized)' }
    ])

    expect(
      diagnosticReportFields({
        diagnosisContext: { providerId: 'OpenAI' },
        error: { name: 'ProviderError', message: null, stack: null },
        location: 'Home conversation'
      })
    ).toEqual([
      { id: 'location', value: 'Home conversation' },
      { id: 'model', value: 'OpenAI' },
      { id: 'errorMessage', value: 'ProviderError' }
    ])

    expect(
      diagnosticReportFields({
        error: { name: null, message: null, stack: null },
        location: 'Home conversation'
      })
    ).toEqual([{ id: 'location', value: 'Home conversation' }])
  })

  it('keeps provider-returned text already present in the message without copying payload fields', () => {
    const error = {
      name: 'AI_APICallError',
      message: 'Rate limit exceeded for private-account@example.com',
      stack: 'secret stack',
      cause: 'secret cause',
      statusCode: 429,
      url: 'https://provider.example/private',
      requestBodyValues: { prompt: 'secret prompt' },
      responseBody: 'secret response payload',
      toolInput: 'secret tool input'
    } as SerializedError

    const description = buildDiagnosticReportDescription({
      diagnosisContext: { modelId: 'gpt-5', providerId: 'OpenAI' },
      error,
      labels,
      location: 'Home conversation'
    })

    expect(description).toBe(
      [
        'Location: Home conversation',
        'Model: OpenAI:gpt-5',
        'Error message: AI_APICallError: Rate limit exceeded for private-account@example.com'
      ].join('\r\n')
    )
    expect(description).not.toContain('secret response payload')
  })

  it('prefills the error message without secrets or home directories', () => {
    const description = buildDiagnosticReportDescription({
      error: {
        name: 'ProviderError',
        message: 'cannot open /Users/alice/a.pdf with Bearer sk-proj-abcdefghijklmnopqrstuvwxyz123456',
        stack: null
      },
      localizedErrorMessage: '无法打开 /Users/alice/a.pdf',
      labels,
      location: 'Home conversation'
    })

    expect(description).toContain('Error message: 无法打开 ~/a.pdf (cannot open ~/a.pdf')
    expect(description).not.toContain('alice')
    expect(description).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456')
  })

  it('omits unavailable context', () => {
    expect(
      buildDiagnosticReportDescription({
        error: { name: null, message: 'failed', stack: null },
        labels,
        location: 'Agent conversation'
      })
    ).toBe(['Location: Agent conversation', 'Error message: failed'].join('\r\n'))
  })

  it('prefills a provider summary without copying a response envelope into an unselected report', () => {
    const response = '400: {"error":{"message":"Model not available"},"access_token":"synthetic-secret"}'
    const description = buildDiagnosticReportDescription({
      error: { name: 'Error', message: response, stack: null },
      localizedErrorMessage: response,
      labels,
      location: 'Work conversation'
    })
    expect(description).toContain('Model not available')
    expect(description).not.toContain('access_token')
    expect(description).not.toContain('synthetic-secret')
  })

  it('truncates multibyte descriptions within the normalized UTF-8 byte budget', () => {
    const description = buildDiagnosticReportDescription({
      error: { name: 'ProviderError', message: '故障\n'.repeat(2_000), stack: null },
      labels,
      location: 'Home conversation'
    })

    expect(diagnosticDescriptionByteLength(description)).toBeLessThanOrEqual(DIAGNOSTIC_REPORT_PREFILL_MAX_BYTES)
    expect(description).not.toContain('\uFFFD')
    expect(description).not.toMatch(/\r$/)
  })
})

describe('buildErrorContextReportDescription', () => {
  it('prefills the upload description from the redacted error, not the raw message', () => {
    const description = buildErrorContextReportDescription(
      {
        id: 'err-1',
        occurredAt: '2026-10-14T00:00:00.000Z',
        source: 'file.preview',
        operation: 'file.preview.load_error',
        message: 'cannot open /Users/alice/a.pdf with Bearer sk-proj-abcdefghijklmnopqrstuvwxyz123456'
      },
      { errorMessage: 'Error message', model: 'Model', operation: 'Operation', source: 'Source' }
    )

    expect(description).toContain('Error message: cannot open ~/a.pdf')
    expect(description).not.toContain('alice')
    expect(description).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456')
  })
})

describe('resolveDiagnosticReportLocation', () => {
  const labels: Record<string, string> = {
    'error.diagnostic_report.locations.application': '应用',
    'error.diagnostic_report.locations.files': '文件',
    'error.diagnostic_report.locations.home': '普通对话',
    'error.diagnostic_report.locations.painting': '图像',
    'error.diagnostic_report.locations.runtime': '运行时',
    'error.diagnostic_report.locations.work': '工作对话'
  }
  const t = (key: string, options?: { defaultValue?: string }) => labels[key] ?? options?.defaultValue ?? key

  it('maps Agent location ids and leftover Chinese copy to the work-conversation label', () => {
    expect(resolveDiagnosticReportLocation(t, 'agent', 'zh-CN')).toBe('工作对话')
    expect(resolveDiagnosticReportLocation(t, 'Agent 对话', 'zh-CN')).toBe('工作对话')
    expect(diagnosticMachineLocationId('agent')).toBeUndefined()
  })

  it('maps the home location id', () => {
    expect(resolveDiagnosticReportLocation(t, 'home')).toBe('普通对话')
    expect(diagnosticMachineLocationId('home')).toBeUndefined()
  })

  it('maps painting, files, and runtime module ids', () => {
    expect(resolveDiagnosticReportLocation(t, 'painting')).toBe('图像')
    expect(resolveDiagnosticReportLocation(t, 'files')).toBe('文件')
    expect(resolveDiagnosticReportLocation(t, 'runtime')).toBe('运行时')
    expect(diagnosticMachineLocationId('painting')).toBeUndefined()
  })

  it('uses a generic heading for a route id and keeps that id', () => {
    expect(resolveDiagnosticReportLocation(t, 'main:/settings/provider')).toBe('应用')
    expect(diagnosticMachineLocationId('main:/settings/provider')).toBe('main:/settings/provider')
    expect(formatDiagnosticReportLocation(t, 'main:/settings/provider')).toBe('应用 (main:/settings/provider)')
  })

  it('leaves already-translated locations unchanged', () => {
    expect(resolveDiagnosticReportLocation(t, 'Agent conversation')).toBe('Agent conversation')
    expect(diagnosticMachineLocationId('Agent conversation')).toBeUndefined()
  })
})
