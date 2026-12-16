// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import CustomTag from '../custom-tag'

afterEach(cleanup)

function TagForm({ disabled = false }: { disabled?: boolean }) {
  const [selected, setSelected] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        setSubmitted(true)
      }}>
      <CustomTag
        color="#6372bd"
        aria-label="Reasoning"
        aria-pressed={selected}
        inactive={!selected}
        disabled={disabled}
        onClick={() => setSelected(!selected)}
      />
      <button type="submit">Save</button>
      <output>{submitted ? 'Submitted' : 'Draft'}</output>
    </form>
  )
}

describe('CustomTag interaction', () => {
  it('toggles with Space and Enter without submitting the enclosing form', async () => {
    const user = userEvent.setup()
    render(<TagForm />)
    const tag = screen.getByRole('button', { name: 'Reasoning' })
    await user.tab()
    expect(tag).toHaveFocus()
    await user.keyboard(' ')
    expect(tag).toHaveAttribute('aria-pressed', 'true')
    await user.keyboard('{Enter}')
    expect(tag).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('status')).toHaveTextContent('Draft')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('status')).toHaveTextContent('Submitted')
  })

  it('skips disabled tags in the tab order and prevents pointer activation', async () => {
    const user = userEvent.setup()
    render(<TagForm disabled />)
    const tag = screen.getByRole('button', { name: 'Reasoning' })
    expect(tag).toBeDisabled()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus()
    await user.click(tag)
    expect(tag).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('status')).toHaveTextContent('Draft')
  })
})
