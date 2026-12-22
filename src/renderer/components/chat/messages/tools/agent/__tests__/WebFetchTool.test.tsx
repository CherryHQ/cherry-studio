import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { expect, it, vi } from 'vitest'

import { toolResultService } from '@renderer/services/aiTransport'

import { AgentToolCallCard } from '../AgentToolCallCard'
import { DeferredWebFetchDetails } from '../WebFetchTool'

it.each([
  [1, 2000],
  [1, 2365],
  [2, 2365]
])('reveals the complete saved result for %i pages of %i characters', async (count, length) => {
  const user = userEvent.setup()
  const finalSection = 'Appendix B: final saved section.'
  const content = 'Saved page text.\n'.repeat(150).slice(0, length - finalSection.length) + finalSection
  const urls = Array.from({ length: count }, (_, index) => `https://example.com/page-${index}`)
  render(
    <AgentToolCallCard
      toolName="WebFetch"
      input={{ urls }}
      output={urls.map((url, index) => ({ id: index + 1, url, title: `Page ${index + 1}`, content }))}
      status="done"
    />
  )

  await user.click(screen.getByRole('button'))

  expect(screen.getAllByText(/Appendix B: final saved section\./)).toHaveLength(count)
  for (const extract of screen.getAllByText(/Appendix B: final saved section\./)) {
    expect(extract.textContent).toBe(content)
  }
})

// An unreadable saved output must not make the bounded preview appear complete.
it('shows loading and unavailable states instead of a partial extract when the preview read fails', async () => {
  const user = userEvent.setup()
  const ref = { topicId: 'unavailable-web-fetch', messageId: 'message-1', toolCallId: 'fetch-1' }
  let finish = () => {}
  const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true, data: { status: 'unavailable' } })
      })
  )
  try {
    render(
      <AgentToolCallCard
        toolName="WebFetch"
        input={{ url: 'https://example.com' }}
        output={{ content: 'Partial saved extract' }}
        outputReference={{ $deferredToolResult: ref }}
        status="done"
      />
    )
    await user.click(screen.getByRole('button'))
    expect(await screen.findByText(i18next.t('common.loading'))).toBeVisible()
    expect(screen.queryByText('Partial saved extract')).not.toBeInTheDocument()
    await act(async () => finish())
    expect(await screen.findByText(i18next.t('message.tools.noData'))).toBeVisible()
    expect(screen.queryByText('Partial saved extract')).not.toBeInTheDocument()
  } finally {
    request.mockRestore()
  }
})

// A result replacement must not repeat a large full read without another user request.
it('returns to a bounded preview after invalidation and closing the card', async () => {
  const user = userEvent.setup()
  const ref = { topicId: 'replaced-web-fetch', messageId: 'message-1', toolCallId: 'fetch-1' }
  const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (_route, input) => {
    const purpose = (input as { purpose: string }).purpose
    return {
      ok: true,
      data: {
        status: 'ready',
        purpose,
        output: { content: purpose === 'full' ? 'Complete saved page' : 'Preview page' },
        truncated: true
      }
    }
  })
  try {
    render(
      <AgentToolCallCard
        toolName="WebFetch"
        input={{ url: 'https://example.com' }}
        outputReference={{ $deferredToolResult: ref }}
        status="done"
      />
    )
    await user.click(screen.getByRole('button'))
    expect(await screen.findByText('Preview page')).toBeVisible()
    await user.click(screen.getByRole('button', { name: i18next.t('common.expand') }))
    expect(await screen.findByText('Complete saved page')).toBeVisible()
    await act(async () => toolResultService.invalidate(ref))
    expect(await screen.findByText('Preview page')).toBeVisible()
    expect(screen.queryByText('Complete saved page')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: `${i18next.t('message.tools.labels.webFetch')} example.com` }))
    await user.click(screen.getByRole('button', { name: `${i18next.t('message.tools.labels.webFetch')} example.com` }))
    expect(await screen.findByText('Preview page')).toBeVisible()
    const fullReads = request.mock.calls.filter(([, input]) => (input as { purpose: string }).purpose === 'full')
    expect(fullReads).toHaveLength(1)
  } finally {
    request.mockRestore()
  }
})

// A late full response must not be displayed after switching results, even after switching back.
it('discards a full response from an obsolete result selection', async () => {
  const user = userEvent.setup()
  const first = { topicId: 'stale-web-fetch', messageId: 'message-1', toolCallId: 'fetch-1' }
  const second = { ...first, toolCallId: 'fetch-2' }
  let finish = () => {}
  const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (_route, input) => {
    const options = input as { purpose: string; toolCallId: string }
    if (options.purpose === 'full')
      return new Promise((resolve) => {
        finish = () =>
          resolve({ ok: true, data: { status: 'ready', purpose: 'full', output: { content: 'OBSOLETE FULL RESULT' } } })
      })
    return {
      ok: true,
      data: {
        status: 'ready',
        purpose: 'preview',
        truncated: true,
        output: { content: options.toolCallId === first.toolCallId ? 'First preview' : 'Second preview' }
      }
    }
  })
  try {
    const { rerender } = render(<DeferredWebFetchDetails resultRef={first} />)
    await user.click(await screen.findByRole('button', { name: i18next.t('common.expand') }))
    rerender(<DeferredWebFetchDetails resultRef={second} />)
    expect(await screen.findByText('Second preview')).toBeVisible()
    rerender(<DeferredWebFetchDetails resultRef={first} />)
    expect(await screen.findByText('First preview')).toBeVisible()
    await act(async () => finish())
    expect(screen.queryByText('OBSOLETE FULL RESULT')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: i18next.t('common.expand') })).toBeVisible()
  } finally {
    request.mockRestore()
  }
})

// Failed explicit reads retain the bounded output and offer another attempt.
it('keeps its preview and allows retry after the explicit full read is unavailable', async () => {
  const user = userEvent.setup()
  const ref = { topicId: 'retry-web-fetch', messageId: 'message-1', toolCallId: 'fetch-1' }
  let fullReads = 0
  const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (_route, input) => {
    if ((input as { purpose: string }).purpose === 'preview') {
      return {
        ok: true,
        data: { status: 'ready', purpose: 'preview', output: { content: 'Retained preview' }, truncated: true }
      }
    }
    if (++fullReads === 1) return { ok: true, data: { status: 'unavailable' } }
    return { ok: true, data: { status: 'ready', purpose: 'full', output: { content: 'Recovered complete page' } } }
  })
  try {
    render(<DeferredWebFetchDetails resultRef={ref} />)
    await user.click(await screen.findByRole('button', { name: i18next.t('common.expand') }))
    expect(await screen.findByText(i18next.t('message.tools.noData'))).toBeVisible()
    expect(screen.getByText('Retained preview')).toBeVisible()
    await user.click(screen.getByRole('button', { name: i18next.t('common.expand') }))
    expect(await screen.findByText('Recovered complete page')).toBeVisible()
    expect(screen.queryByText(i18next.t('error.truncatedBadge'))).not.toBeInTheDocument()
  } finally {
    request.mockRestore()
  }
})
