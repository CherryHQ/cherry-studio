// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { DateTimePicker } from '../index'
import * as wallClock from '../wall-clock'

vi.mock('../wall-clock', async (importOriginal) => {
  const actual = await importOriginal<typeof wallClock>()
  return { ...actual, resolveWallClockDate: vi.fn(actual.resolveWallClockDate) }
})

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

it('rejects the Chatham DST gap and aligns valid post-gap times', () => {
  // Vitest workers run in UTC. Set TZ before Node initializes the child process.
  const moduleUrl = pathToFileURL(import.meta.dirname + '/../wall-clock.ts').href
  const output = execFileSync(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      `
    import { resolveWallClockDate } from ${JSON.stringify(moduleUrl)}
    const resolve = (minutes, seconds, granularity) =>
      resolveWallClockDate({ year: 2027, month: 8, day: 26, hours: 3, minutes, seconds }, granularity)?.getTime() ?? null
    console.log(JSON.stringify({
      normalizedHour: new Date(2027, 8, 26, 3).getHours(),
      gap: resolve(0, 0, 'minute'),
      valid: resolve(51, 45, 'minute'),
      alignedHour: resolve(51, 0, 'hour'),
      lastMissingSecond: resolve(44, 59, 'second'),
      firstValidSecond: resolve(45, 0, 'second')
    }))
  `
    ],
    { env: { ...process.env, TZ: 'Pacific/Chatham' }, encoding: 'utf8' }
  )
  const result = JSON.parse(output)
  expect(result.normalizedHour).toBe(4)
  expect(result.gap).toBeNull()
  expect(result.valid).toBe(1821881160000)
  expect(result.alignedHour).toBeNull()
  expect(result.lastMissingSecond).toBeNull()
  expect(result.firstValidSecond).toBe(1821880800000)
})

describe('DateTimePicker during a daylight saving gap', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2027, 8, 26, 0, 50, 45, 550))
    const actual = await vi.importActual<typeof wallClock>('../wall-clock')
    vi.mocked(wallClock.resolveWallClockDate).mockImplementation((parts, granularity) => {
      const { year, month, day, hours, minutes } = parts
      const inGap = (hours === 2 && minutes >= 45) || (hours === 3 && minutes < 45)
      if (year === 2027 && month === 8 && day === 26 && inGap) return null
      return actual.resolveWallClockDate(parts, granularity)
    })
  })

  afterEach(() => {
    vi.mocked(wallClock.resolveWallClockDate).mockReset()
  })

  it.each(['direct', 'reverse', 'calendar'])('commits 03:51 with %s entry', async (order) => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<DateTimePicker granularity="minute" defaultOpen onChange={onChange} />)

    if (order === 'calendar') await user.click(screen.getByText('26'))
    if (order === 'reverse') await user.type(screen.getByLabelText('Minute'), '51')
    onChange.mockClear()
    const hour = screen.getByLabelText('Hour')
    await user.type(hour, '3')
    expect(hour).toHaveValue(3)
    if (order !== 'reverse') {
      expect(onChange).not.toHaveBeenCalled()
      await user.type(screen.getByLabelText('Minute'), '51')
    }
    expect(onChange).toHaveBeenLastCalledWith(new Date(2027, 8, 26, 3, 51))
    expect(screen.getByRole('button', { name: '2027-09-26 03:51' })).toBeInTheDocument()
  })

  it('discards an uncommitted hour when the popover closes', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<DateTimePicker granularity="minute" defaultOpen onChange={onChange} />)

    await user.type(screen.getByLabelText('Hour'), '3')
    await user.keyboard('{Escape}')
    expect(onChange).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Pick a date' }))
    expect(screen.getByLabelText('Hour')).toHaveValue(0)
    await user.type(screen.getByLabelText('Minute'), '51')
    expect(onChange).toHaveBeenLastCalledWith(new Date(2027, 8, 26, 0, 51))
  })

  it('commits the pending hour on a day without the gap', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<DateTimePicker granularity="minute" defaultOpen onChange={onChange} />)

    await user.type(screen.getByLabelText('Hour'), '3')
    await user.click(screen.getByText('27'))
    expect(onChange).toHaveBeenCalledExactlyOnceWith(new Date(2027, 8, 27, 3))
  })

  it('keeps the draft across equal controlled dates until the timestamp changes', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    function Controlled({ timestamp }: { timestamp: number }) {
      return <DateTimePicker value={new Date(timestamp)} granularity="minute" defaultOpen onChange={onChange} />
    }
    const timestamp = new Date(2027, 8, 26).getTime()
    const { rerender } = render(<Controlled timestamp={timestamp} />)
    await user.type(screen.getByLabelText('Hour'), '3')
    rerender(<Controlled timestamp={timestamp} />)
    expect(screen.getByLabelText('Hour')).toHaveValue(3)
    rerender(<Controlled timestamp={new Date(2027, 8, 26, 6).getTime()} />)
    expect(screen.getByLabelText('Hour')).toHaveValue(6)
    expect(onChange).not.toHaveBeenCalled()
  })
})
