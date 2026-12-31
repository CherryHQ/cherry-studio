import { describe, expect, it } from 'vitest'

import { cleanMarkdownContent, extractHtmlTitle, getFileNameFromHtmlTitle, removeSvgEmptyLines } from '../formats'

describe('formats', () => {
  describe('cleanMarkdownContent', () => {
    it('should preserve dots in version numbers', () => {
      expect(cleanMarkdownContent('v2.1.312 released')).toBe('v2.1.312 released')
    })

    it('should preserve dots in names', () => {
      expect(cleanMarkdownContent('node.js')).toBe('node.js')
    })

    it('should preserve dots in Chinese release notes', () => {
      expect(cleanMarkdownContent('2.1.7 版本新增了知识库引用来源预览和 PDF 附件上传功能。')).toBe(
        '2.1.7 版本新增了知识库引用来源预览和 PDF 附件上传功能。'
      )
    })

    it('should still strip other special characters', () => {
      expect(cleanMarkdownContent('a_b*c~d`e[f]g|h/i(j)')).toBe('abcdefghij')
    })

    it('should remove images and URLs while preserving link text', () => {
      expect(cleanMarkdownContent('see ![img](http://a/b.png) and [link](http://x) and https://y/z')).toBe(
        'see and link and'
      )
    })

    it('should preserve dots in numbers, hostnames, and sentence endings', () => {
      expect(cleanMarkdownContent('Upgraded to 1.2.3 from example.com.')).toBe('Upgraded to 1.2.3 from example.com.')
    })
  })

  describe('extractHtmlTitle', () => {
    it('should extract title from HTML string', () => {
      const html = '<html><head><title>Page Title</title></head><body>Content</body></html>'
      expect(extractHtmlTitle(html)).toBe('Page Title')
    })

    it('should extract title with case insensitivity', () => {
      const html = '<html><head><TITLE>Page Title</TITLE></head><body>Content</body></html>'
      expect(extractHtmlTitle(html)).toBe('Page Title')
    })

    it('should extract a title split across lines', () => {
      const html = '<html><head><title>\n  Quarterly\nReport\n</title></head><body>Content</body></html>'
      expect(extractHtmlTitle(html)).toBe('Quarterly\nReport')
      expect(getFileNameFromHtmlTitle(extractHtmlTitle(html))).toBe('Quarterly-Report')
    })

    it.each(['<title>\n  Partial Report', '<title>\n  Partial Report\n<head>'])(
      'should extract an unclosed multiline title from %s',
      (html) => {
        expect(extractHtmlTitle(html)).toBe('Partial Report')
      }
    )

    it.each([
      ['<title>Q&amp;A Dashboard</title>', 'Q&A Dashboard', 'QA-Dashboard'],
      ['<title>Tom &amp; Jerry&#39;s Caf&eacute;</title>', "Tom & Jerry's Café", 'Tom-Jerrys-Café'],
      ['<title>Using the &lt;b&gt; tag</title>', 'Using the <b> tag', 'Using-the-b-tag'],
      ['<title>\n  R&amp;D Report\n<head>', 'R&D Report', 'RD-Report']
    ])('should decode character references in %s', (html, title, fileName) => {
      expect(extractHtmlTitle(html)).toBe(title)
      expect(getFileNameFromHtmlTitle(title)).toBe(fileName)
    })

    it('should handle HTML without title tag', () => {
      const html = '<html><head></head><body>Content</body></html>'
      expect(extractHtmlTitle(html)).toBe('')
    })

    it('should handle empty title tag', () => {
      const html = '<html><head><title></title></head><body>Content</body></html>'
      expect(extractHtmlTitle(html)).toBe('')
    })

    it('should handle malformed HTML', () => {
      const html = '<title>Partial HTML'
      expect(extractHtmlTitle(html)).toBe('Partial HTML')
    })

    it('should handle empty string', () => {
      expect(extractHtmlTitle('')).toBe('')
    })

    it('should handle undefined', () => {
      // @ts-ignore for testing
      expect(extractHtmlTitle(undefined)).toBe('')
    })
  })

  describe('getFileNameFromHtmlTitle', () => {
    it('should preserve Chinese characters', () => {
      expect(getFileNameFromHtmlTitle('中文标题')).toBe('中文标题')
      expect(getFileNameFromHtmlTitle('中文标题 测试')).toBe('中文标题-测试')
    })

    it('should preserve combining vowel signs and tone marks', () => {
      expect(getFileNameFromHtmlTitle('हिन्दी रिपोर्ट')).toBe('हिन्दी-रिपोर्ट')
      expect(getFileNameFromHtmlTitle('คู่มือการใช้งาน')).toBe('คู่มือการใช้งาน')
    })

    it('should remove emoji together with their variation selectors and keycaps', () => {
      expect(getFileNameFromHtmlTitle('Hello ❤️')).toBe('Hello-')
      expect(getFileNameFromHtmlTitle('1️⃣ Intro')).toBe('1-Intro')
    })

    it('should preserve alphanumeric characters', () => {
      expect(getFileNameFromHtmlTitle('Hello123')).toBe('Hello123')
      expect(getFileNameFromHtmlTitle('Hello World 123')).toBe('Hello-World-123')
    })

    it('should remove special characters and replace spaces with hyphens', () => {
      expect(getFileNameFromHtmlTitle('File@Name#Test')).toBe('FileNameTest')
      expect(getFileNameFromHtmlTitle('File Name Test')).toBe('File-Name-Test')
    })

    it('should handle empty string', () => {
      expect(getFileNameFromHtmlTitle('')).toBe('')
    })
  })

  describe('removeSvgEmptyLines', () => {
    it('should remove empty lines from within SVG tags', () => {
      const svg = '<svg>\n\n<circle></circle>\n\n<rect></rect>\n\n</svg>'
      const expected = '<svg>\n<circle></circle>\n<rect></rect>\n</svg>'
      expect(removeSvgEmptyLines(svg)).toBe(expected)
    })

    it('should handle SVG with only whitespace lines', () => {
      const svg = '<svg>\n  \n\t\n</svg>'
      const expected = '<svg>\n</svg>'
      expect(removeSvgEmptyLines(svg)).toBe(expected)
    })

    it('should handle multiple SVG tags', () => {
      const content = 'Text <svg>\n\n<circle></circle>\n\n</svg> More <svg>\n\n<rect></rect>\n\n</svg>'
      const expected = 'Text <svg>\n<circle></circle>\n</svg> More <svg>\n<rect></rect>\n</svg>'
      expect(removeSvgEmptyLines(content)).toBe(expected)
    })

    it('should not affect content outside SVG tags', () => {
      const content = 'Line 1\n\nLine 2\n\n<svg>\n<circle></circle>\n</svg>\n\nLine 3'
      expect(removeSvgEmptyLines(content)).toBe(content)
    })

    it('should handle multiline SVG with attributes', () => {
      const svg = '<svg width="100" height="100"\n\nviewBox="0 0 100 100">\n\n<circle></circle>\n\n</svg>'
      const expected = '<svg width="100" height="100"\nviewBox="0 0 100 100">\n<circle></circle>\n</svg>'
      expect(removeSvgEmptyLines(svg)).toBe(expected)
    })

    it('should handle string without SVG tags', () => {
      const content = 'Text without SVG'
      expect(removeSvgEmptyLines(content)).toBe(content)
    })
  })
})
