import { renderAsync } from 'docx-preview'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'

function parseFontFamilies(value: string): string[] {
  return value.trim() ? value.split(',').map((name) => name.trim().replace(/^(['"])(.*)\1$/, '$2')) : []
}

async function renderFont(attributes: string) {
  const zip = new JSZip()
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const rel = 'http://schemas.openxmlformats.org/package/2006/relationships'
  const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const fonts = `<w:rFonts ${attributes}/>`
  zip.file(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
    </Types>`
  )
  zip.file(
    '_rels/.rels',
    `<Relationships xmlns="${rel}"><Relationship Id="rId1" Type="${officeRel}/officeDocument" Target="word/document.xml"/></Relationships>`
  )
  zip.file(
    'word/_rels/document.xml.rels',
    `<Relationships xmlns="${rel}"><Relationship Id="rId1" Type="${officeRel}/styles" Target="styles.xml"/></Relationships>`
  )
  zip.file(
    'word/styles.xml',
    `<w:styles xmlns:w="${ns}"><w:docDefaults><w:rPrDefault><w:rPr>${fonts}</w:rPr></w:rPrDefault></w:docDefaults></w:styles>`
  )
  zip.file(
    'word/document.xml',
    `<w:document xmlns:w="${ns}"><w:body>
      <w:p><w:r><w:rPr>${fonts}</w:rPr><w:t>正文</w:t></w:r></w:p>
      <w:p><w:r><w:t>默认</w:t></w:r></w:p>
    </w:body></w:document>`
  )
  const body = document.createElement('div')
  const styles = document.createElement('div')
  await renderAsync(await zip.generateAsync({ type: 'uint8array' }), body, styles)

  const [run, defaultRun] = [...body.querySelectorAll<HTMLElement>('p span')]
  return { body, styles, run, defaultRun }
}

describe('DOCX font fallbacks', () => {
  it.each([
    ['Chinese legacy KaiTi', 'w:eastAsia="楷体_GB2312"', ['楷体_GB2312', 'KaiTi', 'Kaiti SC', 'STKaiti']],
    ['Latin legacy KaiTi', 'w:ascii="KaiTi_GB2312"', ['KaiTi_GB2312', 'KaiTi', 'Kaiti SC', 'STKaiti']]
  ])('appends system fallbacks to %s in runs and document styles', async (_, attributes, expected) => {
    const { body, styles, run, defaultRun } = await renderFont(attributes)
    document.body.append(styles, body)
    try {
      expect.soft(parseFontFamilies(run.style.fontFamily)).toEqual(expected)
      expect.soft(defaultRun.style.fontFamily).toBe('')
      expect(parseFontFamilies(getComputedStyle(defaultRun).fontFamily)).toEqual(expected)
    } finally {
      body.remove()
      styles.remove()
    }
  })

  it.each([
    [
      'legacy KaiTi with declared KaiTi',
      'w:ascii="KaiTi_GB2312" w:eastAsia="KaiTi"',
      ['KaiTi_GB2312', 'KaiTi', 'Kaiti SC', 'STKaiti']
    ],
    [
      'legacy KaiTi with declared Kaiti SC',
      'w:ascii="KaiTi_GB2312" w:eastAsia="Kaiti SC"',
      ['KaiTi_GB2312', 'Kaiti SC', 'KaiTi', 'STKaiti']
    ],
    [
      'legacy KaiTi with legacy FangSong',
      'w:ascii="KaiTi_GB2312" w:eastAsia="仿宋_GB2312"',
      ['KaiTi_GB2312', '仿宋_GB2312', 'KaiTi', 'FangSong', 'Kaiti SC', 'STKaiti']
    ],
    ['declared Kaiti SC', 'w:eastAsia="Kaiti SC"', ['Kaiti SC']],
    ['declared STKaiti', 'w:eastAsia="STKaiti"', ['STKaiti']],
    ['declared KaiTi', 'w:eastAsia="KaiTi"', ['KaiTi']],
    ['declared Arial', 'w:ascii="Arial"', ['Arial']],
    ['Arial with legacy FangSong', 'w:ascii="Arial" w:eastAsia="仿宋_GB2312"', ['Arial', '仿宋_GB2312', 'FangSong']],
    ['Latin legacy FangSong', 'w:ascii="FangSong_GB2312"', ['FangSong_GB2312', 'FangSong']]
  ])('preserves the expected inline font order for %s', async (_, attributes, expected) => {
    const { run } = await renderFont(attributes)

    expect(parseFontFamilies(run.style.fontFamily)).toEqual(expected)
  })

  it('preserves directly declared 楷体 in document styles', async () => {
    const { styles } = await renderFont('w:eastAsia="楷体"')

    expect(styles.textContent).toContain('font-family: 楷体;')
  })

  it('keeps the original font order and adds system candidates across multiple runs in one paragraph', async () => {
    const zip = new JSZip()
    zip.file(
      '[Content_Types].xml',
      `<Types xmlns="http://schemas.openxmlformats.org/package/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      </Types>`
    )
    zip.file(
      '_rels/.rels',
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    )
    zip.file(
      'word/document.xml',
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>
        <w:r><w:rPr><w:rFonts w:ascii="Arial" w:eastAsia="仿宋_GB2312"/></w:rPr><w:t>仿宋正文</w:t></w:r>
        <w:r><w:rPr><w:rFonts w:eastAsia="楷体_GB2312"/></w:rPr><w:t>楷体正文</w:t></w:r>
        <w:r><w:rPr><w:rFonts w:ascii="KaiTi_GB2312" w:eastAsia="KaiTi"/></w:rPr><w:t>原有候选</w:t></w:r>
        <w:r><w:rPr><w:rFonts w:ascii="Arial"/></w:rPr><w:t>Latin text</w:t></w:r>
      </w:p></w:body></w:document>`
    )
    const body = document.createElement('div')
    await renderAsync(await zip.generateAsync({ type: 'uint8array' }), body)

    const runs = [...body.querySelector('p')!.querySelectorAll<HTMLElement>('span')]
    expect(runs.map((run) => [run.textContent, parseFontFamilies(run.style.fontFamily)])).toEqual([
      ['仿宋正文', ['Arial', '仿宋_GB2312', 'FangSong']],
      ['楷体正文', ['楷体_GB2312', 'KaiTi', 'Kaiti SC', 'STKaiti']],
      ['原有候选', ['KaiTi_GB2312', 'KaiTi', 'Kaiti SC', 'STKaiti']],
      ['Latin text', ['Arial']]
    ])
  })
})
