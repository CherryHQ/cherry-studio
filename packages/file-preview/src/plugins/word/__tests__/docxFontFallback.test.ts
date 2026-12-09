import { renderAsync } from 'docx-preview'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'

describe('DOCX font fallbacks', () => {
  it('keeps the original font order and adds system candidates for legacy Chinese families', async () => {
    const zip = new JSZip()
    zip.file(
      '[Content_Types].xml',
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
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

    const runs = [...body.querySelectorAll<HTMLElement>('p span')]
    expect(runs.map((run) => [run.textContent, run.style.fontFamily])).toEqual([
      ['仿宋正文', 'Arial, "仿宋_GB2312", FangSong'],
      ['楷体正文', '"楷体_GB2312", KaiTi'],
      ['原有候选', '"KaiTi_GB2312", KaiTi'],
      ['Latin text', 'Arial']
    ])
  })
})
