// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import CustomTag from '../custom-tag'

describe('CustomTag', () => {
  it('keeps passive and disabled tags out of the tab order and activates without submitting a form', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const onDisabledClick = vi.fn()
    const onSubmit = vi.fn((event) => event.preventDefault())
    render(
      <form onSubmit={onSubmit}>
        <CustomTag color="#1890ff">Passive</CustomTag>
        <CustomTag color="#1890ff" disabled onClick={onDisabledClick}>
          Disabled
        </CustomTag>
        <CustomTag color="#1890ff" onClick={onClick}>
          Active
        </CustomTag>
      </form>
    )

    expect(screen.queryByRole('button', { name: 'Passive' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Disabled' })).toBeDisabled()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Active' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onClick).toHaveBeenCalledOnce()
    expect(onDisabledClick).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
