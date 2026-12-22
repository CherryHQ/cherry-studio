import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { expect, it, vi } from 'vitest'

import { AgentToolCallCard } from '../AgentToolCallCard'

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
it('shows loading and unavailable states instead of a partial extract when the full read fails', async () => {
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
