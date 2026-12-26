import JSZip from 'jszip'
import { expect, it } from 'vitest'

import { EpubReader } from '../EpubReader'

it.each(['META-INF/container.xml', 'book.opf'])('reads chapters with a schema hint in %s', async (file) => {
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip')
  const container =
    '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles>' +
    '<rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
  const book =
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>' +
    '<item id="ch1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>' +
    '<spine><itemref idref="ch1"/></spine></package>'
  const hint = '<?xml-model href="schema.rng"?>'
  zip.file('META-INF/container.xml', (file === 'META-INF/container.xml' ? hint : '') + container)
  zip.file('book.opf', (file === 'book.opf' ? hint : '') + book)
  zip.file('chapter.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Opening chapter</p></body></html>')

  const documents = await new EpubReader().loadDataAsContent(await zip.generateAsync({ type: 'uint8array' }))
  expect(documents.map((doc) => doc.text)).toEqual(['Opening chapter'])
})

it('preserves text after a self-closing script tag through real epub extraction', async () => {
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip')
  const container =
    '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles>' +
    '<rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
  const book =
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>' +
    '<item id="ch1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>' +
    '<spine><itemref idref="ch1"/></spine></package>'
  zip.file('META-INF/container.xml', container)
  zip.file('book.opf', book)
  zip.file(
    'chapter.xhtml',
    '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Kept</p><script src="chapter.js"/><p>Lost paragraph</p></body></html>'
  )

  const documents = await new EpubReader().loadDataAsContent(await zip.generateAsync({ type: 'uint8array' }))
  expect(documents.map((doc) => doc.text)).toEqual(['Kept\n\nLost paragraph'])
})
