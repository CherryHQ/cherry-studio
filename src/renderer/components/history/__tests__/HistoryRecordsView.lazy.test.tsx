import { render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

const moduleMocks = vi.hoisted(() => ({
  agentLoaded: vi.fn()
}))

vi.mock('../AgentHistoryRecords', () => {
  moduleMocks.agentLoaded()
  return { default: () => <div>Agent history implementation</div> }
})

import HistoryRecordsView from '../HistoryRecordsView'

beforeEach(() => {
  moduleMocks.agentLoaded.mockClear()
})

it('loads the agent implementation only when opened', async () => {
  const props = { onClose: vi.fn(), onRecordSelect: vi.fn() }
  const { rerender } = render(<HistoryRecordsView {...props} mode="agent" open={false} />)

  expect(moduleMocks.agentLoaded).not.toHaveBeenCalled()

  rerender(<HistoryRecordsView {...props} mode="agent" open />)

  expect(await screen.findByText('Agent history implementation')).toBeInTheDocument()
  expect(moduleMocks.agentLoaded).toHaveBeenCalledOnce()
})
