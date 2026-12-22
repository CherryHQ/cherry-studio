import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'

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
