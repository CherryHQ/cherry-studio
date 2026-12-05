// Shared verbatim with the Cherry Studio desktop client; keep both copies identical.
import { describe, expect, it } from 'vitest'

import {
  type AnnouncementCreateElement,
  type AnnouncementRenderOptions,
  announcementLinkHref,
  announcementPlainText,
  renderAnnouncementMarkdown
} from '../announcementMarkdown'

const escape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

type Html = { html: string }

const toHtml: AnnouncementCreateElement<Html> = (type, props, ...children) => {
  const attributes = Object.entries(props ?? {})
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .map(([key, value]) => ` ${key}="${escape(String(value))}"`)
    .join('')
  if (type === 'br' || type === 'hr') return { html: `<${type}${attributes}>` }
  const inner = children.map((child) => (typeof child === 'string' ? escape(child) : child.html)).join('')
  return { html: `<${type}${attributes}>${inner}</${type}>` }
}

const html = (content: string, options: Omit<AnnouncementRenderOptions<Html>, 'createElement'> = {}) =>
  renderAnnouncementMarkdown<Html>(content, { createElement: toHtml, ...options }).html

describe('renderAnnouncementMarkdown', () => {
  it('keeps plain-text announcements line by line', () => {
    expect(html('今晚进行维护。\n请提前保存工作。\n\n谢谢。')).toBe(
      '<div><p>今晚进行维护。<br>请提前保存工作。</p><p>谢谢。</p></div>'
    )
  })

  it('renders inline formatting', () => {
    expect(html('**加粗**、*斜体*、~~删除~~、`code`')).toBe(
      '<div><p><strong>加粗</strong>、<em>斜体</em>、<del>删除</del>、<code>code</code></p></div>'
    )
  })

  it('maps headings below the surrounding page heading', () => {
    expect(html('# 一\n## 二\n### 三\n###### 六')).toBe('<div><h3>一</h3><h4>二</h4><h5>三</h5><h5>六</h5></div>')
  })

  it('renders tight and loose lists, quotes, code and breaks', () => {
    expect(html('- a\n- [b](https://b.example)\n\n3. x\n4. y')).toBe(
      '<div><ul><li>a</li><li><a href="https://b.example/" target="_blank" rel="noopener noreferrer">b</a></li></ul><ol start="3"><li>x</li><li>y</li></ol></div>'
    )
    expect(html('- a\n\n- b')).toBe('<div><ul><li><p>a</p></li><li><p>b</p></li></ul></div>')
    expect(html('> 引用\n\n```\n<b>x</b>\n```\n\n---')).toBe(
      '<div><blockquote><p>引用</p></blockquote><pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre><hr></div>'
    )
  })

  it('links markdown, reference, bare and email URLs', () => {
    expect(
      html('[日志](https://example.com/a "标题") https://cherry-ai.com/download [ref]\n\n[ref]: https://r.example')
    ).toBe(
      '<div><p><a href="https://example.com/a" target="_blank" rel="noopener noreferrer" title="标题">日志</a> <a href="https://cherry-ai.com/download" target="_blank" rel="noopener noreferrer">https://cherry-ai.com/download</a> <a href="https://r.example/" target="_blank" rel="noopener noreferrer">ref</a></p></div>'
    )
    expect(html('support@cherry-ai.com')).toBe(
      '<div><p><a href="mailto:support@cherry-ai.com" target="_blank" rel="noopener noreferrer">support@cherry-ai.com</a></p></div>'
    )
  })

  it('does not link unsafe or relative URLs', () => {
    expect(html('[x](javascript:alert(1)) [y](file:///etc/passwd) [z](/relative)')).toBe('<div><p>x y z</p></div>')
  })

  it('shows raw HTML as text and images as links', () => {
    expect(html('<a href="https://e.example">HTML</a>')).toBe(
      '<div><p>&lt;a href=&quot;https://e.example&quot;&gt;HTML&lt;/a&gt;</p></div>'
    )
    expect(html('![截图](https://i.example/a.png)')).toBe(
      '<div><p><a href="https://i.example/a.png" target="_blank" rel="noopener noreferrer">截图</a></p></div>'
    )
  })

  it('passes root and link props through', () => {
    const output = html('[a](https://a.example)', {
      rootProps: { class: 'md' },
      linkProps: (href) => ({ 'data-href': href })
    })
    expect(output).toBe(
      '<div class="md"><p><a href="https://a.example/" target="_blank" rel="noopener noreferrer" data-href="https://a.example/">a</a></p></div>'
    )
  })
})

describe('announcementPlainText', () => {
  it('strips syntax and keeps block boundaries', () => {
    expect(
      announcementPlainText(
        '## 新版本\n- **加粗** [日志](https://e.example)\n- ![图](https://i.example)\n\n> 引用\n\n---\n\n[r]: https://r.example'
      )
    ).toBe('新版本\n加粗 日志\n图\n引用')
  })
})

describe('announcementLinkHref', () => {
  it('allows only http, https and mailto', () => {
    expect(announcementLinkHref('https://a.example')).toBe('https://a.example/')
    expect(announcementLinkHref('http://a.example/x')).toBe('http://a.example/x')
    expect(announcementLinkHref('mailto:a@b.example')).toBe('mailto:a@b.example')
    expect(announcementLinkHref('javascript:alert(1)')).toBeNull()
    expect(announcementLinkHref('data:text/html,x')).toBeNull()
    expect(announcementLinkHref('/relative')).toBeNull()
  })
})
