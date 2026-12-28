import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { t } from 'i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fromTimeOfDay, TimeOfDayInput, toTimeOfDay } from '../TimeOfDayInput'

afterEach(cleanup)

describe('TimeOfDayInput', () => {
  it('converts minutes after midnight to and from HH:MM strings', () => {
    expect(toTimeOfDay(null)).toBe('')
    expect(toTimeOfDay(0)).toBe('00:00')
    expect(toTimeOfDay(7 * 60 + 5)).toBe('07:05')
    expect(toTimeOfDay(23 * 60 + 59)).toBe('23:59')

    expect(fromTimeOfDay('')).toBeNull()
    expect(fromTimeOfDay('07:05')).toBe(425)
    expect(fromTimeOfDay('24:00')).toBeNull()
    expect(fromTimeOfDay('12:60')).toBeNull()
  })

  it('commits arbitrary minute values without restricting step', () => {
    const onChange = vi.fn()
    render(<TimeOfDayInput aria-label="Start time" value={null} onChange={onChange} />)

    const input = screen.getByLabelText<HTMLInputElement>('Start time')
    expect(input).not.toHaveAttribute('step')

    fireEvent.change(input, { target: { value: '07:05' } })
    expect(onChange).toHaveBeenCalledWith(425)
  })

  it('preserves the stored time and restores DOM value when blurring an incomplete segment edit', () => {
    const onChange = vi.fn()
    render(<TimeOfDayInput aria-label="Start time" value={18 * 60 + 30} onChange={onChange} />)

    const input = screen.getByLabelText<HTMLInputElement>('Start time')
    expect(input.value).toBe('18:30')

    // Native time inputs report value === '' with validity.badInput === true when only one segment is deleted.
    fireEvent.change(input, { target: { value: '' } })
    Object.defineProperty(input, 'validity', { configurable: true, value: { badInput: true } })
    fireEvent.blur(input)

    expect(onChange).not.toHaveBeenCalled()
    expect(input.value).toBe('18:30')
  })

  it('clears the stored value on genuine empty blur and via the explicit clear button', () => {
    const onChange = vi.fn()
    const { rerender } = render(<TimeOfDayInput aria-label="Start time" value={18 * 60} onChange={onChange} />)

    const clearButton = screen.getByRole('button', { name: t('common.clear') })
    fireEvent.click(clearButton)
    expect(onChange).toHaveBeenCalledWith(null)

    onChange.mockClear()
    rerender(<TimeOfDayInput aria-label="Start time" value={9 * 60} onChange={onChange} />)
    const input = screen.getByLabelText<HTMLInputElement>('Start time')
    fireEvent.change(input, { target: { value: '' } })
    Object.defineProperty(input, 'validity', { configurable: true, value: { badInput: false } })
    fireEvent.blur(input)

    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('hides the clear button when disabled or empty', () => {
    const { rerender } = render(<TimeOfDayInput aria-label="Start time" value={null} onChange={vi.fn()} />)
    expect(screen.queryByRole('button', { name: t('common.clear') })).not.toBeInTheDocument()

    rerender(<TimeOfDayInput aria-label="Start time" value={600} onChange={vi.fn()} disabled />)
    expect(screen.queryByRole('button', { name: t('common.clear') })).not.toBeInTheDocument()
  })
})
