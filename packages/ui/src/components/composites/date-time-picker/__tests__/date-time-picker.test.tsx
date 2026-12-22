// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { DateTimePicker } from '../index'

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('DateTimePicker', () => {
  it('formats the selected value in the trigger', () => {
    render(
      <DateTimePicker
        defaultValue={new Date(2026, 3, 29, 14, 5, 9)}
        format="yyyy-MM-dd HH:mm:ss"
        placeholder="Pick date"
      />
    )

    expect(screen.getByRole('button')).toHaveTextContent('2026-04-29 14:05:09')
  })

  it.each(['hour first', 'minute first', 'calendar first'])('emits the same local minute with %s', async (order) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 22, 12, 48, 45, 550))
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<DateTimePicker value={undefined} granularity="minute" defaultOpen onChange={onChange} />)

    expect(screen.queryByLabelText('Second')).not.toBeInTheDocument()
    if (order === 'calendar first') await user.click(screen.getByText('22'))
    const minuteFirst = order === 'minute first'
    await user.type(screen.getByLabelText(minuteFirst ? 'Minute' : 'Hour'), minuteFirst ? '49' : '12')
    expect
      .soft(onChange)
      .toHaveBeenLastCalledWith(minuteFirst ? new Date(2026, 11, 22, 0, 49) : new Date(2026, 11, 22, 12))
    if (minuteFirst) {
      await user.type(screen.getByLabelText('Hour'), '{Control>}a{/Control}12')
    } else {
      await user.type(screen.getByLabelText('Minute'), '{Control>}a{/Control}49')
    }

    expect(onChange).toHaveBeenLastCalledWith(new Date(2026, 11, 22, 12, 49))
    expect(screen.getByText('2026-12-22 12:49')).toBeInTheDocument()
  })

  it.each([
    ['hour', 'Hour', '13', new Date(2026, 11, 22, 13)],
    ['minute', 'Minute', '50', new Date(2026, 11, 22, 12, 50)],
    ['second', 'Second', '25', new Date(2026, 11, 22, 12, 49, 25)]
  ] as const)('drops hidden units when editing an existing %s value', async (granularity, label, input, expected) => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <DateTimePicker
        defaultValue={new Date(2026, 11, 22, 12, 49, 45, 550)}
        granularity={granularity}
        defaultOpen
        onChange={onChange}
      />
    )

    await user.type(screen.getByLabelText(label), '{Control>}a{/Control}' + input)
    expect(onChange).toHaveBeenLastCalledWith(expected)
  })

  it('keeps only the visible time when changing the calendar day', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <DateTimePicker
        defaultValue={new Date(2026, 11, 22, 12, 49, 45, 550)}
        granularity="minute"
        defaultOpen
        onChange={onChange}
      />
    )

    await user.click(screen.getByText('23'))
    expect(onChange).toHaveBeenLastCalledWith(new Date(2026, 11, 23, 12, 49))
  })

  it('accepts hours, minutes and seconds without a calendar selection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 22, 12, 48, 45, 550))
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<DateTimePicker granularity="second" defaultOpen onChange={onChange} />)

    await user.type(screen.getByLabelText('Hour'), '{Control>}a{/Control}08')
    await user.type(screen.getByLabelText('Minute'), '{Control>}a{/Control}30')
    await user.type(screen.getByLabelText('Second'), '{Control>}a{/Control}45')
    expect(onChange).toHaveBeenLastCalledWith(new Date(2026, 11, 22, 8, 30, 45))
  })

  it('hides time controls and closes after choosing a day', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(
      <DateTimePicker defaultValue={new Date(2026, 3, 29)} granularity="day" defaultOpen onOpenChange={onOpenChange} />
    )

    expect(screen.queryByLabelText('Hour')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Minute')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Second')).not.toBeInTheDocument()
    await user.click(screen.getByText('24'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
