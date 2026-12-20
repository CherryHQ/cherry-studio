import { expect, it } from 'vitest'

import { decodeRemoteText } from '../decodeRemoteText'

const xmlDeclaration = '<?xml version="1.0" encoding="windows-1252"?>'
// The real declaration sits behind a comment that pushes it past the HTML prescan window.
const lateMeta = '<!--' + ' '.repeat(1100) + '--><meta charset="utf-8">'
const utf8Title = '<title>WorkBuddy\u00a0Code Remote Control</title>'

it('ignores a leading XML encoding declaration in HTML', () => {
  const html = Buffer.from(xmlDeclaration + lateMeta + utf8Title, 'utf8')
  expect(decodeRemoteText(html, 'text/html')).toContain(utf8Title)
})

it('falls back to the XML declaration when HTML declares no encoding', () => {
  const html = Buffer.from(xmlDeclaration + '<title>WorkBuddy\xa0Code Remote Control</title>', 'latin1')
  const decoded = decodeRemoteText(html, 'text/html')
  expect(decoded).toContain('<title>WorkBuddy\u00a0Code Remote Control</title>')
  expect(decoded).not.toContain('\ufffd')
})

it('keeps the transport charset over the XML declaration in HTML', () => {
  const html = Buffer.from(xmlDeclaration + '<title>WorkBuddy\xa0Code Remote Control</title>', 'latin1')
  expect(decodeRemoteText(html, 'text/html; charset=utf-8')).not.toContain('\u00a0')
})

it.each(['application/xml', 'text/xml', 'application/xhtml+xml'])(
  'keeps the XML encoding declaration for %s',
  (contentType) => {
    const xml = Buffer.from(xmlDeclaration + '<title>caf\xe9</title>', 'latin1')
    expect(decodeRemoteText(xml, contentType)).toContain('<title>café</title>')
  }
)
