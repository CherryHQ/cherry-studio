// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'

import { expect, it, vi } from 'vitest'

import labels from '../src/locales/en-us.json'
import html from '../src/page.html?raw'
import { quoteReview } from '../src/server/reviewDraft'

async function openPage(route: string, data: object) {
  const page = new DOMParser().parseFromString(html, 'text/html')
  const fetch = async () => Response.json({ route, data: { labels, ...data } })
  runInNewContext(page.querySelector('script[type=module]')!.textContent, { document: page, fetch })
  await vi.waitFor(() => expect(page.querySelector('h1')).toBeTruthy())
  return page
}

it('shows failed checks outside the loaded results and distinguishes row clipping from byte truncation', async () => {
  const page = await openPage('detail', {
    baseRefOid: 'a'.repeat(40),
    headRefOid: 'b'.repeat(40),
    checks: [{ name: 'Quick check', normalizedState: 'SUCCESS' }],
    checksSummary: { state: 'FAILURE', total: 1001, truncated: true },
    files: [{ path: 'build', lines: [{ text: 'new mode 100755' }] }],
    rowLimit: 10000
  })
  expect(page.querySelector('summary')!.textContent).toContain('Failed')
  expect(page.body.textContent).toContain('Showing 1 of 1001 checks')
  expect(page.body.textContent).toContain('10000')
  expect(page.body.textContent).not.toContain('512 KiB')
  expect(page.querySelector('pre')!.textContent).toContain('new mode 100755')
  expect(page.querySelector('pre button')).toBeNull()
})

it('identifies the open pull request instead of advising another push', async () => {
  const page = await openPage('create', { ready: false, existing: 42 })
  expect(page.body.textContent).toContain('#42')
  expect(page.body.textContent).not.toContain(labels['dialog.create_pr.sync'])
  expect(page.querySelector('form')).toBeNull()
})

it.each(['left', 'right'] as const)('limits the %s selection to the exact preview the host receives', async (side) => {
  const data = {
    host: 'tenant.ghe.com',
    owner: 'demo',
    repo: 'app',
    number: 42,
    title: 'Rename',
    labels,
    checks: [],
    baseRefOid: 'a'.repeat(40),
    headRefOid: 'b'.repeat(40),
    files: [
      {
        path: 'src/new.ts',
        previous: 'old "name".ts',
        lines: [' 🐈', ' text', ' '].map((text, i) => ({ left: i + 1, right: i + 1, text }))
      }
    ]
  }
  const intent = { file: 0, side, start: 1, end: 2 }
  const previewLimit = quoteReview(data, data, intent).preview.length
  const model = { route: 'detail', data, modelId: 'model', previewLimit }
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(model))
    .mockResolvedValue(new Response(null, { status: 202 }))
  const page = new DOMParser().parseFromString(html, 'text/html')
  runInNewContext(page.querySelector('script[type=module]')!.textContent, { document: page, fetch })
  await vi.waitFor(() => expect(page.querySelector('.action')).toBeTruthy())
  const button = page.querySelector<HTMLButtonElement>('.action')!
  const select = (line: number) => {
    const label = (side === 'left' ? '−' : '+') + ' L' + line
    const control = [...page.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label)!
    control.dispatchEvent(new MouseEvent('click', { shiftKey: line !== 1 }))
  }
  select(1)
  select(3)
  expect(button.disabled).toBe(true)
  expect(page.querySelector('.toolbar')!.textContent).toContain(previewLimit + 1 + ' / ' + previewLimit)
  select(2)
  expect(button.disabled).toBe(false)
  button.click()
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ modelId: model.modelId, intent })
  select(3)
  await vi.waitFor(() => expect(button.hasAttribute('aria-busy')).toBe(false))
  expect(button.disabled).toBe(true)
})
