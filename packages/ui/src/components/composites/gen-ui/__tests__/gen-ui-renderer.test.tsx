import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @vitest-environment jsdom
import comparison from '@cherrystudio/gen-ui-protocol/fixtures/comparison.json'
import dashboard from '@cherrystudio/gen-ui-protocol/fixtures/dashboard.json'
import form from '@cherrystudio/gen-ui-protocol/fixtures/form.json'

import { GenUiRenderer, type GenUiRendererProps } from '..'

// ECharts needs a canvas jsdom lacks; the chart's own tests cover drawing.
vi.mock('../../chart', () => ({
  Chart: ({ ariaLabel }: { ariaLabel: string }) => <div role="img" aria-label={ariaLabel} />
}))

afterEach(cleanup)

function renderUi(input: unknown, props: Partial<GenUiRendererProps> = {}) {
  const onSend = vi.fn()
  render(<GenUiRenderer input={input} interactive onSend={onSend} {...props} />)
  return onSend
}

const askCity = {
  elements: [
    { id: 'card', type: 'Card', props: { title: 'Trip' }, children: ['city', 'picks', 'go'] },
    { id: 'city', type: 'Input', props: { name: 'city', label: 'City', required: true } },
    { id: 'picks', type: 'CheckboxGroup', props: { name: 'picks', label: 'Picks', options: ['Food', 'Art'] } },
    { id: 'go', type: 'Button', props: { label: 'Plan', message: 'Plan {city} with {picks}.' } }
  ]
}

describe('GenUiRenderer', () => {
  it('renders the stored fixtures with Cherry Studio components', () => {
    renderUi(comparison)
    expect(screen.getByText('Three thin-and-light laptops compared')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Pros and cons' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Model B' })).toBeTruthy()
    expect(screen.getByText('Education pricing saves another $100.')).toBeTruthy()
    cleanup()

    renderUi(dashboard)
    expect(screen.getByText('$184,000')).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Revenue by channel ($k)' })).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'Quarterly target' })).toBeTruthy()
    cleanup()

    renderUi(form)
    expect(screen.getByRole('textbox', { name: 'Destination' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'Moderate' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Plan my trip' })).toBeTruthy()
  })

  it('selects the last of 12 tabs by mouse and keyboard', async () => {
    const user = userEvent.setup()
    const tabNumbers = Array.from({ length: 12 }, (_, index) => index + 1)
    renderUi({
      elements: [
        { id: 'tabs', type: 'Tabs', props: {}, children: tabNumbers.map((number) => `tab-${number}`) },
        ...tabNumbers.flatMap((number) => [
          { id: `tab-${number}`, type: 'Tab', props: { label: `Tab ${number}` }, children: [`panel-${number}`] },
          { id: `panel-${number}`, type: 'Text', props: { text: `Panel ${number}` } }
        ])
      ]
    })

    const firstTab = screen.getByRole('tab', { name: 'Tab 1', selected: true })
    const lastTab = screen.getByRole('tab', { name: 'Tab 12' })
    expect(screen.getByRole('tabpanel', { name: 'Tab 1' }).textContent).toBe('Panel 1')

    await user.click(lastTab)
    expect(lastTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel', { name: 'Tab 12' }).textContent).toBe('Panel 12')

    await user.click(firstTab)
    expect(firstTab.getAttribute('aria-selected')).toBe('true')
    for (let step = 0; step < 11; step++) {
      await user.keyboard('{ArrowRight}')
    }
    expect(await screen.findByRole('tab', { name: 'Tab 12', selected: true })).toBe(lastTab)
    expect(screen.getByRole('tabpanel', { name: 'Tab 12' }).textContent).toBe('Panel 12')
  })

  it('shows the fallback until an element can render', () => {
    renderUi({ elements: [{ id: 'a', type: 'Te' }] }, { fallback: <p>Loading</p> })
    expect(screen.getByText('Loading')).toBeTruthy()
  })

  it('degrades only the elements it cannot read', () => {
    renderUi({
      elements: [
        { id: 'future', type: 'Carousel', props: {}, children: ['kept'] },
        { id: 'kept', type: 'Text', props: { text: 'Inside an unknown container', glow: true } },
        { id: 'video', type: 'Video', props: { src: 'clip.mp4' } },
        { id: 'badge', type: 'Badge', props: { label: 'Odd tone', tone: 'purple' } },
        { id: 'open', type: 'Button', props: { label: 'Open link', action: { url: 'x' } } }
      ]
    })
    expect(screen.getByText('Inside an unknown container')).toBeTruthy()
    expect(screen.getByText('Odd tone')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Open link' }).disabled).toBe(true)
  })

  it('sends the filled message once required fields have values', async () => {
    const user = userEvent.setup()
    const onSend = renderUi(askCity)
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Plan' })
    expect(button.disabled).toBe(true)

    await user.type(screen.getByRole('textbox', { name: 'City' }), 'Kyoto')
    await user.click(screen.getByRole('checkbox', { name: 'Art' }))
    await user.click(screen.getByRole('checkbox', { name: 'Food' }))
    await user.click(button)
    await user.click(button)
    expect(onSend.mock.calls).toEqual([['Plan Kyoto with Food, Art.'], ['Plan Kyoto with Food, Art.']])
  })

  it('disables every control when not interactive', () => {
    renderUi(askCity, { interactive: false, initialValues: { city: 'Kyoto' } })
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'City' }).disabled).toBe(true)
    expect(screen.getByRole('checkbox', { name: 'Food' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Plan' }).disabled).toBe(true)
  })

  it('restores a draft and reports every change', async () => {
    const user = userEvent.setup()
    const onValuesChange = vi.fn()
    renderUi(askCity, { initialValues: { city: 'Kyo', picks: ['Art'] }, onValuesChange })
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'City' }).value).toBe('Kyo')
    await user.type(screen.getByRole('textbox', { name: 'City' }), 'to')
    expect(onValuesChange).toHaveBeenLastCalledWith({ city: 'Kyoto', picks: ['Art'] })
  })

  it.each([
    ['up', undefined, 'text-success'],
    ['down', undefined, 'text-error'],
    ['up', 'error', 'text-error']
  ])('colors a Metric trending %s with tone %s as %s', (trend, tone, className) => {
    renderUi({
      elements: [{ id: 'm', type: 'Metric', props: { label: 'Cost', value: '$9', delta: '+3%', trend, tone } }]
    })
    expect(screen.getByText('+3%').className).toContain(className)
  })

  it('draws an Icon in its tone and hides it from assistive technology', () => {
    renderUi({ elements: [{ id: 'pin', type: 'Icon', props: { name: 'location', tone: 'success' } }] })
    expect(screen.queryByRole('img')).toBeNull()
    expect(document.querySelector('[data-slot="gen-ui"] svg')?.getAttribute('class')).toContain('text-success')
  })
})
