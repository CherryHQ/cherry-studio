// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { definePage } from '../../src/page/react'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('retains an unsent draft across a failed refresh and retry without exposing stale actions', async () => {
  const { Page } = definePage<string, null>(() => null)
  const response = (data: string) => Response.json({ data, locale: 'en', dark: false, modelId: data })
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(response('first'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response('next'))
  )

  function Draft() {
    const [value, setValue] = useState('')
    return <textarea value={value} onChange={(event) => setValue(event.target.value)} />
  }

  render(
    <Page
      pending="loading"
      failed={(retry) => (
        <button type="button" onClick={retry}>
          retry
        </button>
      )}>
      {({ data }, refresh) => (
        <>
          <Draft />
          <button type="button" onClick={() => void refresh()}>
            {data}
          </button>
        </>
      )}
    </Page>
  )
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'unsent' } })
  fireEvent.click(screen.getByRole('button', { name: 'first' }))
  const retry = await screen.findByRole('button', { name: 'retry' })
  expect(screen.queryByRole('button', { name: 'first' })).toBeNull()
  fireEvent.click(retry)
  await screen.findByRole('button', { name: 'next' })
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('unsent')
})
