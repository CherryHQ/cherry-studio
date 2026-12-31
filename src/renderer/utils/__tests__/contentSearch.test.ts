import { expect, it } from 'vitest'

import { findRangesInScope } from '../contentSearch'

it.each([
  '<p>Ready</p><p>Ready</p>',
  '<ul><li>Ready</li><li>Ready</li></ul>',
  '<table><tr><td>Ready</td><td>Ready</td></tr></table>',
  '<p>Ready<br>Ready</p>'
])('keeps visible word boundaries in %s', (html) => {
  const root = document.createElement('div')
  root.innerHTML = html
  const find = (query: string, wholeWord: boolean) =>
    findRangesInScope(root, query, { wholeWord, caseSensitive: true }, () => NodeFilter.FILTER_ACCEPT)

  expect(find('Ready', true).map((range) => range.toString())).toEqual(['Ready', 'Ready'])
  expect(find('ReadyReady', false)).toHaveLength(0)
})

it('keeps a word together across inline formatting', () => {
  const root = document.createElement('p')
  root.innerHTML = 'Already <em>Re</em><strong>ady</strong>.'
  const ranges = findRangesInScope(
    root,
    'ready',
    { wholeWord: true, caseSensitive: false },
    () => NodeFilter.FILTER_ACCEPT
  )
  expect(ranges.map((range) => range.toString())).toEqual(['Ready'])
})
