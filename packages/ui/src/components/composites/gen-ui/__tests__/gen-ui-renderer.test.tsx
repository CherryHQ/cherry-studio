import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// @vitest-environment jsdom
import { readGenUi } from '@cherrystudio/gen-ui-protocol'
import comparison from '@cherrystudio/gen-ui-protocol/fixtures/comparison.json'
import dashboard from '@cherrystudio/gen-ui-protocol/fixtures/dashboard.json'
import form from '@cherrystudio/gen-ui-protocol/fixtures/form.json'

import { GenUiRenderer, type GenUiRendererProps } from '..'
import { toRenderSpec } from '../registry'

// ECharts needs a canvas jsdom lacks; the chart's own tests cover drawing.
vi.mock('../../chart', () => ({
  Chart: ({ ariaLabel, className }: { ariaLabel: string; className?: string }) => {
    if (ariaLabel === 'Broken chart') throw new Error('Chart failed to draw')
    return <div role="img" aria-label={ariaLabel} className={className} />
  }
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

function pieInput(values: number[]) {
  return {
    elements: [
      { id: 'card', type: 'Card', props: {}, children: ['chart'] },
      {
        id: 'chart',
        type: 'Chart',
        props: {
          type: 'pie',
          title: 'Sales by region',
          categories: ['East', 'West'],
          series: [{ name: 'Sales', values }]
        }
      }
    ]
  }
}

function expectZeroValues() {
  expect(screen.getAllByRole('term').map((term) => [term.textContent, term.nextElementSibling?.textContent])).toEqual([
    ['East', '0'],
    ['West', '0']
  ])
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

  it('shows each zero value in a pie chart with complete all-zero data', () => {
    renderUi(pieInput([0, 0]))

    expect(screen.getByText('Sales by region').tagName).toBe('FIGCAPTION')
    expectZeroValues()
    expect(screen.queryByRole('img', { name: 'Sales by region' })).toBeNull()
  })

  it('renders the pie chart for mixed zero and positive values', () => {
    renderUi(pieInput([2, 0]))

    expect(screen.getByRole('img', { name: 'Sales by region' })).toBeTruthy()
    expect(screen.queryByRole('term')).toBeNull()
  })

  it('updates the pie chart as streamed values become complete and then positive', () => {
    const onSend = vi.fn()
    const { rerender } = render(<GenUiRenderer input={pieInput([0])} interactive={false} onSend={onSend} />)

    expect(screen.getByRole('img', { name: 'Sales by region' })).toBeTruthy()
    expect(screen.queryByRole('term')).toBeNull()

    rerender(<GenUiRenderer input={pieInput([0, 0])} interactive={false} onSend={onSend} />)

    expectZeroValues()
    expect(screen.queryByRole('img', { name: 'Sales by region' })).toBeNull()

    rerender(<GenUiRenderer input={pieInput([0, 0.5])} interactive={false} onSend={onSend} />)

    expect(screen.getByRole('img', { name: 'Sales by region' })).toBeTruthy()
    expect(screen.queryByRole('term')).toBeNull()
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
    expect(screen.queryByText(/a field this button needs is missing/i)).toBeNull()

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

  it.each([
    { streaming: true, showHint: false },
    { streaming: false, showHint: true }
  ])(
    'shows a missing-field hint only after input completes (interactive=false, streaming=$streaming)',
    ({ streaming, showHint }) => {
      renderUi(
        {
          elements: [
            { id: 'visit', type: 'Button', props: { label: 'Visit', message: 'Visit {city}' } },
            { id: 'end', type: 'Divider', props: {} }
          ]
        },
        { interactive: false, streaming }
      )

      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Visit' }).disabled).toBe(true)
      expect(screen.queryByText(/a field this button needs is missing/i) !== null).toBe(showHint)
    }
  )

  it.each([
    { wrap: undefined, sibling: 'Button', expected: true },
    { wrap: false, sibling: 'Button', expected: false },
    { wrap: undefined, sibling: 'Text', expected: undefined }
  ])(
    'allows horizontal actions to wrap without overriding layout choices ($sibling, wrap=$wrap)',
    ({ wrap, sibling, expected }) => {
      const ui = readGenUi({
        elements: [
          { id: 'row', type: 'Stack', props: { direction: 'horizontal', wrap }, children: ['reserve', 'other'] },
          { id: 'reserve', type: 'Button', props: { label: 'Reservieren', message: 'Reserve {city}' } },
          sibling === 'Button'
            ? { id: 'other', type: 'Button', props: { label: 'Abbrechen', message: 'Cancel' } }
            : { id: 'other', type: 'Text', props: { text: 'Details' } }
        ]
      })!
      expect(toRenderSpec(ui).elements.row.props.wrap).toBe(expected)
    }
  )

  it('keeps a missing-field button wrapper at min-content width alongside enabled horizontal actions', async () => {
    const user = userEvent.setup()
    const onSend = renderUi({
      elements: [
        { id: 'card', type: 'Card', props: {}, children: ['actions'] },
        {
          id: 'actions',
          type: 'Stack',
          props: { direction: 'horizontal', gap: 'sm' },
          children: ['reserve', 'preferences', 'itinerary', 'cancel']
        },
        { id: 'reserve', type: 'Button', props: { label: 'Reserve', message: 'Reserve {city}' } },
        { id: 'preferences', type: 'Button', props: { label: 'Preferences', message: 'Preferences' } },
        { id: 'itinerary', type: 'Button', props: { label: 'Itinerary', message: 'Itinerary' } },
        { id: 'cancel', type: 'Button', props: { label: 'Cancel', message: 'Cancel' } }
      ]
    })

    const reserve = screen.getByRole<HTMLButtonElement>('button', { name: 'Reserve' })
    const hint = screen.getByText(/a field this button needs is missing/i, { selector: 'p' })
    expect(reserve.disabled).toBe(true)
    expect(reserve.getAttribute('aria-describedby')).toBe(hint.id)
    fireEvent.click(reserve)
    expect(onSend).not.toHaveBeenCalled()

    const preferences = screen.getByRole<HTMLButtonElement>('button', { name: 'Preferences' })
    expect(preferences.disabled).toBe(false)
    expect(preferences.getAttribute('aria-describedby')).toBeNull()
    await user.click(preferences)
    expect(onSend.mock.calls).toEqual([['Preferences']])

    // #27682: Keep Reserve from overlapping Preferences while allowing long hint words to wrap.
    const wrapper = reserve.closest('div')
    expect(wrapper).toBe(hint.parentElement)
    expect.soft(wrapper?.classList).toContain('min-w-min')
    expect.soft(wrapper?.classList).not.toContain('min-w-0')
    expect.soft(hint.classList).toContain('wrap-anywhere')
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

  describe('Image', () => {
    const resizeCallbacks = new Set<() => void>()
    beforeEach(() => {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private callback: () => void) {}
          observe() {
            resizeCallbacks.add(this.callback)
          }
          unobserve() {
            resizeCallbacks.delete(this.callback)
          }
          disconnect() {
            this.unobserve()
          }
        }
      )
    })

    afterEach(() => {
      resizeCallbacks.clear()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    })

    function measureViewport(viewport: HTMLElement, offsetHeight: number, scrollHeight: number) {
      Object.defineProperties(viewport, {
        offsetHeight: { value: offsetHeight },
        scrollHeight: { value: scrollHeight }
      })
      vi.useFakeTimers()
      act(() => {
        for (const resize of resizeCallbacks) resize()
        vi.runAllTimers()
      })
    }

    const image = (id: string, src: string, alt: string) => ({ id, type: 'Image', props: { src, alt } })
    const sourceOf = (name: string) => screen.getByRole('img', { name }).getAttribute('src')

    it('loads URLs as written and file paths through the host', () => {
      renderUi(
        { elements: [image('web', 'https://example.com/a.png', 'Web'), image('file', 'out/b.png', 'File')] },
        { resolveImagePath: (path) => `file:///workspace/${path}` }
      )
      expect(sourceOf('Web')).toBe('https://example.com/a.png')
      expect(sourceOf('File')).toBe('file:///workspace/out/b.png')
    })

    it('shows alt text in failed thumbnails and keeps other thumbnails loaded', () => {
      const thumbnail = (id: string, src: string, alt: string) => ({
        id,
        type: 'Image',
        props: { src, alt, size: 'thumbnail', aspect: 'square' }
      })
      const expectImage = (alt: string, src: string) => {
        const img = screen.getByRole('img', { name: alt })
        expect(img.tagName).toBe('IMG')
        expect(img.getAttribute('src')).toBe(src)
        expect(img.getAttribute('alt')).toBe(alt)
        return img
      }
      renderUi({
        elements: [
          thumbnail('garden', 'https://example.com/garden.png', 'Garden path'),
          thumbnail('cafe', 'https://example.com/cafe.png', 'Cafe'),
          thumbnail('lake', 'ftp://example.com/lake.png', 'Lake')
        ]
      })

      const garden = expectImage('Garden path', 'https://example.com/garden.png')
      expectImage('Cafe', 'https://example.com/cafe.png')
      fireEvent.error(garden)

      for (const alt of ['Garden path', 'Lake']) {
        const placeholder = screen.getByRole('img', { name: alt })
        expect(placeholder.tagName).not.toBe('IMG')
        expect(placeholder.textContent).toBe(alt)
        expect(placeholder.getAttribute('aria-label')).toBe(alt)
        expect(placeholder.getAttribute('title')).toBe(alt)
      }
      expectImage('Cafe', 'https://example.com/cafe.png')
    })

    // Catches a stored source reaching an img the write checks would have refused, such as a UNC path.
    it('shows the alt text for a source it may not or cannot load', () => {
      const resolveImagePath = vi.fn((path: string) => path)
      renderUi(
        {
          elements: [
            image('unc', '\\\\host\\share\\a.png', 'Network share'),
            image('data', 'data:image/png;base64,AAAA', 'Inline data'),
            image('gone', 'https://example.com/gone.png', 'Gone')
          ]
        },
        { resolveImagePath }
      )
      fireEvent.error(screen.getByRole('img', { name: 'Gone' }))

      expect(screen.getAllByRole('img').map((node) => node.textContent)).toEqual([
        'Network share',
        'Inline data',
        'Gone'
      ])
      expect(document.querySelector('img')).toBeNull()
      expect(resolveImagePath).not.toHaveBeenCalled()
    })

    it.each([true, false])(
      'shows a scrollbar for a failed full image with overflowing alt text (interactive=%s)',
      (interactive) => {
        const alt = 'The trail winds uphill through the forest and crosses a river. '.repeat(12) + 'END-27820'
        renderUi({ elements: [image('gone', 'https://example.com/gone.png', alt)] }, { interactive })
        fireEvent.error(screen.getByRole('img', { name: alt }))

        const viewport = screen.getByRole('img', { name: alt })
        expect(viewport.getAttribute('aria-label')).toBe(alt)
        expect(viewport.textContent).toBe(alt)
        // The three-line clamp hid the ending even though the DOM contained the complete description.
        expect.soft(screen.getByText(alt).closest('.line-clamp-3')).toBeNull()
        expect(viewport.getAttribute('data-slot')).toBe('scroll-area-viewport')
        measureViewport(viewport, 122, 160)
        expect(document.querySelector('[data-slot="scroll-area-scrollbar"][data-state="visible"]')).not.toBeNull()
      }
    )

    it('shows fitting alt text without a scrollbar after a full image fails', () => {
      renderUi({ elements: [image('gone', 'https://example.com/gone.png', 'Trail')] })
      fireEvent.error(screen.getByRole('img', { name: 'Trail' }))

      const viewport = screen.getByRole('img', { name: 'Trail' })
      expect(viewport.textContent).toBe('Trail')
      expect(viewport.getAttribute('data-slot')).toBe('scroll-area-viewport')
      measureViewport(viewport, 16, 16)
      expect(document.querySelector('[data-slot="scroll-area-scrollbar"]')).toBeNull()
    })

    it('shows alt text in a failed thumbnail without a scroll area', () => {
      const thumbnail = image('thumb', 'https://example.com/thumb.png', 'Trail')
      renderUi({ elements: [{ ...thumbnail, props: { ...thumbnail.props, size: 'thumbnail' } }] })
      fireEvent.error(screen.getByRole('img', { name: 'Trail' }))

      const placeholder = screen.getByRole('img', { name: 'Trail' })
      expect(placeholder.getAttribute('aria-label')).toBe('Trail')
      expect(placeholder.title).toBe('Trail')
      expect(placeholder.textContent).toBe('Trail')
      expect(document.querySelector('[data-slot="scroll-area"]')).toBeNull()
    })

    it.each([true, false])(
      'reveals the full failed thumbnail description on Tab (interactive=%s)',
      async (interactive) => {
        const user = userEvent.setup()
        const alt = `Garden path past the lake, trail reference ${'abc123'.repeat(30)} near the north gate.`
        const props = { src: 'https://example.com/trail.png', alt, size: 'thumbnail', aspect: 'square' }
        renderUi({ elements: [{ id: 'trail', type: 'Image', props }] }, { interactive })
        fireEvent.error(screen.getByRole('img', { name: alt }))

        const placeholder = screen.getByRole('img', { name: alt })
        expect(placeholder.tabIndex).toBe(0)
        expect(placeholder.getAttribute('aria-label')).toBe(alt)
        expect(placeholder.title).toBe(alt)
        expect(placeholder.classList.contains('focus-visible:border-ring')).toBe(true)
        expect(document.querySelector('[data-slot="scroll-area"]')).toBeNull()

        await user.tab()
        expect(document.activeElement).toBe(placeholder)
        const tooltip = await screen.findByRole('tooltip')
        expect(tooltip.textContent).toBe(alt)
        expect(placeholder.getAttribute('aria-describedby')).toBe(tooltip.id)
        expect(placeholder.hasAttribute('title')).toBe(false)
        const content = document.querySelector('[data-slot="tooltip-content"]')
        expect(content?.classList.contains('wrap-anywhere')).toBe(true)
        expect(content?.classList.contains('line-clamp-2')).toBe(false)

        await user.keyboard('{Escape}')
        await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
        expect(document.activeElement).toBe(placeholder)
        expect(placeholder.title).toBe(alt)
        await user.tab()
        expect(document.activeElement).not.toBe(placeholder)
      }
    )

    it.each(['', '   '])('skips a failed thumbnail with blank alt %j when tabbing', async (alt) => {
      const user = userEvent.setup()
      const props = { src: 'ftp://example.com/trail.png', alt, size: 'thumbnail' }
      renderUi({ elements: [{ id: 'trail', type: 'Image', props }] })

      const placeholder = screen.getByRole('img')
      expect(placeholder.tabIndex).toBe(-1)
      await user.tab()
      expect(document.activeElement).not.toBe(placeholder)
      expect(screen.queryByRole('tooltip')).toBeNull()
    })

    it('shows the alt text for a file path when the host has no files', () => {
      renderUi({ elements: [image('file', 'out/b.png', 'File')] })
      expect(screen.getByRole('img', { name: 'File' }).textContent).toBe('File')
    })

    // Catches a request for every prefix of an address while the model is still writing it.
    it('requests a streaming picture only once its address is complete', () => {
      const first = image('a', 'https://example.com/a.png', 'First')
      const draw = (elements: unknown[], streaming: boolean) => (
        <GenUiRenderer input={{ elements }} interactive={false} streaming={streaming} onSend={vi.fn()} />
      )
      const { rerender } = render(draw([first, image('b', 'https://exam', 'Second')], true))
      expect(sourceOf('First')).toBe('https://example.com/a.png')
      expect(document.querySelectorAll('img')).toHaveLength(1)

      rerender(draw([first, image('b', 'https://example.com/b.png', 'Second')], false))
      expect(sourceOf('Second')).toBe('https://example.com/b.png')
    })
  })

  describe('while the input streams', () => {
    const cell = (id: string) => ({ id, type: 'Text', props: { text: id } })
    const grid = { id: 'grid', type: 'Grid', props: { columns: 3 }, children: ['a', 'b', 'c', 'd', 'e'] }
    const placeholders = () => document.querySelectorAll('[data-slot="skeleton"]').length

    it.each([
      { arrived: [], expected: 3 },
      { arrived: ['a'], expected: 2 },
      { arrived: ['a', 'b', 'c'], expected: 0 },
      { arrived: ['a', 'b', 'c', 'd'], expected: 1 }
    ])('fills the row being written, and no later one, after $arrived.length of 5 cells', ({ arrived, expected }) => {
      renderUi({ elements: [grid, ...arrived.map(cell)] }, { interactive: false, streaming: true })
      expect(placeholders()).toBe(expected)
    })

    it('leaves no placeholder behind when the finished UI lacks a child', () => {
      renderUi({ elements: [grid, cell('a')] })
      expect(placeholders()).toBe(0)
    })

    it('reserves the titled Chart height before categories and values arrive', () => {
      const draw = (data: object, streaming = true) => (
        <GenUiRenderer
          input={{
            elements: [{ id: 'c', type: 'Chart', props: { type: 'bar', height: 'lg', title: 'Revenue', ...data } }]
          }}
          interactive={false}
          streaming={streaming}
          onSend={vi.fn()}
          fallback="Loading"
        />
      )
      const categories = ['Q1']
      const complete = { categories, series: [{ name: 'Sales', values: [42] }] }
      const { container, rerender } = render(draw({}))
      const checkHeight = () => {
        expect(screen.queryByText('Loading')).toBeNull()
        expect(container.querySelector('figcaption')?.textContent).toBe('Revenue')
        expect(container.querySelector('[data-slot="skeleton"]')?.classList).toContain('h-80')
      }
      checkHeight()
      rerender(draw({ categories }))
      checkHeight()
      rerender(draw(complete))
      checkHeight()
      rerender(draw(complete, false))
      expect(screen.getByRole('img', { name: 'Revenue' }).classList).toContain('h-80')
      expect(placeholders()).toBe(0)
    })

    it.each([
      ['thumbnail', 'square', 'size-16'],
      ['full', 'landscape', 'aspect-[4/3]']
    ])('holds the %s Image shape before requesting its source', (size, aspect, shape) => {
      const draw = (data: object, streaming = true) => (
        <GenUiRenderer
          input={{ elements: [{ id: 'p', type: 'Image', props: { aspect, size, ...data } }] }}
          interactive={false}
          streaming={streaming}
          onSend={vi.fn()}
        />
      )
      const src = 'https://example.org/map.png'
      const complete = { src, alt: 'Map' }
      const { container, rerender } = render(draw({}))
      const checkShape = () => {
        expect(container.querySelector('[data-slot="skeleton"]')?.className.split(' ') ?? []).toContain(shape)
        expect(container.querySelector('img')).toBeNull()
      }
      checkShape()
      rerender(draw({ src }))
      checkShape()
      rerender(draw(complete))
      checkShape()
      rerender(draw(complete, false))
      expect(screen.getByRole('img', { name: 'Map' }).classList).toContain(shape)
      expect(placeholders()).toBe(0)
    })

    // Catches a chart that replays its entrance for every value that arrives.
    it('draws a Chart once, when it is complete', () => {
      const chart = (values: number[]) => ({
        id: 'chart',
        type: 'Chart',
        props: { type: 'line', title: 'Weight', categories: ['1', '2'], series: [{ name: 'kg', values }] }
      })
      const draw = (elements: unknown[], streaming: boolean) => (
        <GenUiRenderer input={{ elements }} interactive={false} streaming={streaming} onSend={vi.fn()} />
      )
      const { rerender } = render(draw([chart([7])], true))
      expect(screen.getByText('Weight')).toBeTruthy()
      expect(screen.queryByRole('img', { name: 'Weight' })).toBeNull()

      rerender(draw([chart([78, 75]), {}], true))
      expect(screen.getByRole('img', { name: 'Weight' })).toBeTruthy()
      expect(placeholders()).toBe(0)
    })
  })

  it('draws an Icon in its tone and hides it from assistive technology', () => {
    renderUi({ elements: [{ id: 'pin', type: 'Icon', props: { name: 'location', tone: 'success' } }] })
    expect(screen.queryByRole('img')).toBeNull()
    expect(document.querySelector('[data-slot="gen-ui"] svg')?.getAttribute('class')).toContain('text-success')
  })

  // #26800: Long unbroken strings overflow GenUI cards unless they can wrap within the available width.
  describe('long unbroken content', () => {
    const longToken = '0123456789abcdef'.repeat(12)

    function getExactText(text: string) {
      const element = screen.getByText(text, { normalizer: (value) => value })
      expect(element.textContent).toBe(text)
      return element
    }

    it('preserves card and Text content, including explicit whitespace', () => {
      const title = `CardTitle${longToken}`
      const description = `CardDescription${longToken}`
      const text = `Text  title\n${longToken}`
      const code = `code_${longToken}`
      renderUi({
        elements: [
          { id: 'card', type: 'Card', props: { title, description }, children: ['row'] },
          { id: 'row', type: 'Stack', props: { direction: 'horizontal' }, children: ['title', 'code'] },
          { id: 'title', type: 'Text', props: { variant: 'title', text } },
          { id: 'code', type: 'Text', props: { variant: 'code', text: code } }
        ]
      })

      const heading = screen.getByRole('heading', { name: title })
      expect(heading.textContent).toBe(title)
      const header = heading.closest('header')
      expect(getExactText(description).closest('header')).toBe(header)
      expect(header?.classList.contains('wrap-anywhere')).toBe(true)

      const codeText = getExactText(code)
      for (const paragraph of [getExactText(text), codeText]) {
        expect(paragraph.tagName).toBe('P')
        expect([...paragraph.classList]).toEqual(
          expect.arrayContaining(['min-w-0', 'wrap-anywhere', 'whitespace-pre-wrap'])
        )
      }
      expect(codeText.classList.contains('w-fit')).toBe(true)
    })

    it('keeps Metric text on its colored node and reserves space for the trend icon and percentage', () => {
      const metricLabel = `Metric${longToken}`
      const value = '123456789012'.repeat(4)
      const delta = `+${longToken}%`
      const progressLabel = `Progress${longToken}`
      renderUi({
        elements: [
          { id: 'metric', type: 'Metric', props: { label: metricLabel, value, delta, trend: 'up' } },
          { id: 'progress', type: 'Progress', props: { label: progressLabel, value: 73 } }
        ]
      })

      const deltaText = screen.getByText(delta)
      expect(deltaText.textContent).toBe(delta)
      expect(deltaText.tagName).toBe('SPAN')
      expect(deltaText.classList.contains('text-success')).toBe(true)
      expect(deltaText.querySelector('svg')?.classList.contains('shrink-0')).toBe(true)
      const metric = deltaText.parentElement
      expect(getExactText(metricLabel).parentElement).toBe(metric)
      expect(getExactText(value).parentElement).toBe(metric)
      expect(metric?.classList.contains('min-w-0')).toBe(true)
      expect(metric?.classList.contains('wrap-anywhere')).toBe(true)

      const label = getExactText(progressLabel)
      const percentage = getExactText('73%')
      expect(label.tagName).toBe('SPAN')
      expect(label.classList.contains('min-w-0')).toBe(true)
      expect(label.classList.contains('wrap-anywhere')).toBe(true)
      expect(percentage.classList.contains('shrink-0')).toBe(true)
      expect(label.parentElement).toBe(percentage.parentElement)
    })

    it('preserves both Alert text mappings, list items and chart captions', () => {
      const message = `AlertMessage${longToken}`
      const title = `AlertTitle${longToken}`
      const description = `AlertDescription${longToken}`
      const item = `ListItem${longToken}`
      const chartTitle = `ChartTitle${longToken}`
      renderUi({
        elements: [
          { id: 'message', type: 'Alert', props: { text: message } },
          { id: 'details', type: 'Alert', props: { title, text: description } },
          { id: 'list', type: 'List', props: { items: [item] } },
          {
            id: 'chart',
            type: 'Chart',
            props: { type: 'bar', title: chartTitle, categories: ['A'], series: [{ name: 'Count', values: [1] }] }
          }
        ]
      })

      const messageNode = getExactText(message)
      const titleNode = getExactText(title)
      const descriptionNode = getExactText(description)
      expect(messageNode.getAttribute('data-slot')).toBe('alert-message')
      expect(titleNode.getAttribute('data-slot')).toBe('alert-message')
      expect(descriptionNode.getAttribute('data-slot')).toBe('alert-description')
      const detailsAlert = titleNode.closest('[data-slot="alert"]')
      expect(descriptionNode.closest('[data-slot="alert"]')).toBe(detailsAlert)
      for (const alert of [messageNode.closest('[data-slot="alert"]'), detailsAlert]) {
        expect(alert?.classList.contains('min-w-0')).toBe(true)
        expect(alert?.classList.contains('wrap-anywhere')).toBe(true)
      }

      expect(screen.getByRole('listitem').textContent).toBe(item)
      expect(screen.getByRole('list').classList.contains('wrap-anywhere')).toBe(true)
      const caption = getExactText(chartTitle)
      expect(caption.tagName).toBe('FIGCAPTION')
      expect(caption.classList.contains('wrap-anywhere')).toBe(true)
    })

    it('preserves field titles and horizontal radio and checkbox option labels', () => {
      const inputLabel = `Input${longToken}`
      const selectLabel = `Select${longToken}`
      const radioLabel = `RadioGroup${longToken}`
      const checkboxLabel = `CheckboxGroup${longToken}`
      const radioOption = `RadioOption${longToken}`
      const checkboxOption = `CheckboxOption${longToken}`
      renderUi({
        elements: [
          { id: 'input', type: 'Input', props: { name: 'input', label: inputLabel } },
          { id: 'select', type: 'Select', props: { name: 'select', label: selectLabel, options: ['A'] } },
          {
            id: 'radio',
            type: 'RadioGroup',
            props: { name: 'radio', label: radioLabel, direction: 'horizontal', options: [radioOption] }
          },
          {
            id: 'checkbox',
            type: 'CheckboxGroup',
            props: { name: 'checkbox', label: checkboxLabel, options: [checkboxOption] }
          }
        ]
      })

      for (const text of [inputLabel, selectLabel, radioLabel, checkboxLabel, radioOption, checkboxOption]) {
        const label = getExactText(text)
        expect(label.tagName).toBe('LABEL')
        expect(label.classList.contains('wrap-anywhere')).toBe(true)
      }
      for (const option of [radioOption, checkboxOption]) {
        expect(screen.getByText(option).classList.contains('font-normal')).toBe(true)
      }
    })
  })

  it('treats missing Object.prototype table column keys as empty and preserves own values', () => {
    const input = {
      elements: [
        {
          id: 'table',
          type: 'Table',
          props: {
            columns: [
              { key: 'name', label: 'Name' },
              { key: '__proto__', label: '__proto__' },
              { key: 'constructor', label: 'constructor' },
              { key: 'toString', label: 'toString' },
              { key: 'valueOf', label: 'valueOf' },
              { key: 'hasOwnProperty', label: 'hasOwnProperty' }
            ],
            rows: [{ name: 'Sparse' }, { name: 'Own', constructor: 'Custom', toString: 'own()' }] as Record<
              string,
              string
            >[]
          }
        }
      ]
    }

    renderUi(input)
    const rows = screen.getAllByRole('row')
    expect(rows).toHaveLength(3)
    expect(Array.from(rows[1].querySelectorAll('td'), (cell) => cell.textContent)).toEqual([
      'Sparse',
      '',
      '',
      '',
      '',
      ''
    ])
    expect(Array.from(rows[2].querySelectorAll('td'), (cell) => cell.textContent)).toEqual([
      'Own',
      '',
      'Custom',
      'own()',
      '',
      ''
    ])

    const spec = toRenderSpec(readGenUi(input)!)
    expect(spec.elements.table.props.cells).toEqual([
      ['Sparse', null, null, null, null, null],
      ['Own', null, 'Custom', 'own()', null, null]
    ])
  })

  it('preserves an element with id "__proto__" as an own spec entry', () => {
    const input = { elements: [{ id: '__proto__', type: 'Text', props: { text: 'Prototype key' } }] }
    renderUi(input)
    expect(screen.getByText('Prototype key')).toBeTruthy()

    const spec = toRenderSpec(readGenUi(input)!)
    expect(Object.hasOwn(spec.elements, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(spec.elements)).toBe(Object.prototype)
  })

  // Catches one component that throws taking the whole UI, or the message around it, down.
  it('blanks only an element that throws while rendering', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderUi({
      elements: [
        { id: 'title', type: 'Text', props: { text: 'Before the chart' } },
        { id: 'chart', type: 'Chart', props: { type: 'bar', categories: ['A'], series: [{ name: 'S', values: [1] }] } },
        {
          id: 'broken',
          type: 'Chart',
          props: { type: 'bar', title: 'Broken chart', categories: ['A'], series: [{ name: 'S', values: [1] }] }
        },
        { id: 'after', type: 'Text', props: { text: 'After the chart' } }
      ]
    })
    expect(screen.getByText('Before the chart')).toBeTruthy()
    expect(screen.getByRole('img', { name: 'bar' })).toBeTruthy()
    expect(screen.queryByText('Broken chart')).toBeNull()
    expect(screen.getByText('After the chart')).toBeTruthy()
  })

  it('reads streaming tool arguments as far as they have arrived', () => {
    const text = JSON.stringify({ elements: [{ id: 't', type: 'Text', props: { text: 'From a stream' } }] })
    const { rerender } = render(
      <GenUiRenderer input={text.slice(0, text.indexOf('stream') + 3)} interactive={false} streaming onSend={vi.fn()} />
    )
    expect(screen.getByText('From a str')).toBeTruthy()
    rerender(<GenUiRenderer input={text} interactive={false} onSend={vi.fn()} />)
    expect(screen.getByText('From a stream')).toBeTruthy()
  })

  // Catches a Skip button that stays disabled until the user answers the question it skips.
  it('enables a Button that references no required field while one is empty', async () => {
    const user = userEvent.setup()
    const onSend = renderUi({
      elements: [
        { id: 'card', type: 'Card', props: {}, children: ['city', 'go', 'skip'] },
        { id: 'city', type: 'Input', props: { name: 'city', label: 'City', required: true } },
        { id: 'go', type: 'Button', props: { label: 'Go', message: 'Go to {city}' } },
        { id: 'skip', type: 'Button', props: { label: 'Skip', message: 'Skip this, pick for me.' } }
      ]
    })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Go' }).disabled).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(onSend).toHaveBeenCalledWith('Skip this, pick for me.')
  })
})
