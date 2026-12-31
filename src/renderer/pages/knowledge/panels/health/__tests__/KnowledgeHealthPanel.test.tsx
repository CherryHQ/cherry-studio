import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: requestMock }
}))

import KnowledgeHealthPanel from '../KnowledgeHealthPanel'

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, ...props }: { children: ReactNode; [key: string]: unknown }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  ScrollArea: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts?.count !== undefined ? `${key}:${opts.count}` : key)
  })
}))

const finding = (kind: string, fingerprint: string) => ({
  kind,
  itemIds: ['i-1'],
  label: `label-${kind}`,
  fingerprint
})

const report = {
  baseId: 'kb-1',
  scannedAt: '2026-12-31T12:00:00.000Z',
  staleDays: 90,
  findings: [finding('failed', 'failed:i-1'), finding('empty_folder', 'empty_folder:d-1')]
}

describe('KnowledgeHealthPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('opens with the stored report without scanning', async () => {
    requestMock.mockResolvedValueOnce(report)

    render(<KnowledgeHealthPanel baseId="kb-1" />)

    await waitFor(() => expect(screen.getByText('label-failed')).toBeTruthy())
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock).toHaveBeenCalledWith('knowledge.get_health_report', { baseId: 'kb-1' })
    expect(screen.queryByText('knowledge.health.new')).toBeNull()
  })

  it('renders the clean state for an empty stored report', async () => {
    requestMock.mockResolvedValueOnce({ ...report, findings: [] })

    render(<KnowledgeHealthPanel baseId="kb-1" />)

    await waitFor(() => expect(screen.getByText('knowledge.health.clean')).toBeTruthy())
  })

  it('rescan updates the report and badges findings that are new', async () => {
    requestMock
      .mockResolvedValueOnce({ ...report, findings: [] })
      .mockResolvedValueOnce({ report, newFindings: [finding('failed', 'failed:i-1')] })

    render(<KnowledgeHealthPanel baseId="kb-1" />)
    await waitFor(() => expect(screen.getByText('knowledge.health.clean')).toBeTruthy())

    fireEvent.click(screen.getByText('knowledge.health.rescan'))

    await waitFor(() => expect(screen.getByText('label-failed')).toBeTruthy())
    expect(requestMock).toHaveBeenLastCalledWith('knowledge.scan_health', { baseId: 'kb-1' })
    // Only the diff-listed finding is badged "New".
    expect(screen.getAllByText('knowledge.health.new')).toHaveLength(1)
  })

  it('surfaces a scan failure without losing the previous view', async () => {
    requestMock.mockResolvedValueOnce(report).mockRejectedValueOnce(new Error('boom'))

    render(<KnowledgeHealthPanel baseId="kb-1" />)
    await waitFor(() => expect(screen.getByText('label-failed')).toBeTruthy())

    fireEvent.click(screen.getByText('knowledge.health.rescan'))

    await waitFor(() => expect(screen.getByText('knowledge.health.error')).toBeTruthy())
    expect(screen.getByText('label-failed')).toBeTruthy()
  })
})
