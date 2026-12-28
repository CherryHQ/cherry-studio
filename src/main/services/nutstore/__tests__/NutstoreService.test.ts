import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import { getDirectoryContents } from '../NutstoreService'

function buildPropfindXml(
  directoryHref: string,
  entries: Array<{ href: string; name: string; isDir: boolean; contentLength?: number; contentType?: string }>
): string {
  const responseXml = [
    `<D:response>
      <D:href>${directoryHref}</D:href>
      <D:propstat>
        <D:prop>
          <D:displayname/>
          <D:resourcetype><D:collection/></D:resourcetype>
        </D:prop>
        <D:status>HTTP/1.1 200 OK</D:status>
      </D:propstat>
    </D:response>`,
    ...entries.map(
      (entry) => `<D:response>
      <D:href>${entry.href}</D:href>
      <D:propstat>
        <D:prop>
          <D:displayname>${entry.name}</D:displayname>
          <D:resourcetype>${entry.isDir ? '<D:collection/>' : ''}</D:resourcetype>
          ${entry.contentLength !== undefined ? `<D:getcontentlength>${entry.contentLength}</D:getcontentlength>` : ''}
          ${entry.contentType ? `<D:getcontenttype>${entry.contentType}</D:getcontenttype>` : ''}
        </D:prop>
        <D:status>HTTP/1.1 200 OK</D:status>
      </D:propstat>
    </D:response>`
    )
  ].join('\n')

  return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${responseXml}
</D:multistatus>`
}

describe('getDirectoryContents', () => {
  beforeEach(() => {
    vi.mocked(net.fetch).mockReset()
  })

  it.each([
    ['/Courses/C# notes', '/Courses/C%23%20notes', '/Courses/C# notes'],
    ['资料/Release%20Notes', '/%E8%B5%84%E6%96%99/Release%2520Notes', '/资料/Release%20Notes']
  ])('lists a folder with a literal name %s', async (target, encodedPath, decodedPath) => {
    const xml = buildPropfindXml(`/dav${encodedPath}/`, [
      { href: `/dav${encodedPath}/child/`, name: 'child', isDir: true }
    ])
    vi.mocked(net.fetch).mockResolvedValueOnce(new Response(xml, { status: 207 }))

    const entries = await getDirectoryContents('token', target)

    expect(net.fetch).toHaveBeenCalledWith(
      `${NUTSTORE_HOST}${encodedPath}`,
      expect.objectContaining({ method: 'PROPFIND' })
    )
    expect(entries).toEqual([
      expect.objectContaining({ filename: `${decodedPath}/child`, basename: 'child', type: 'directory' })
    ])
  })

  it('follows Link rel="next" pagination across pages when using a Fetch Response', async () => {
    const page1Xml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/folder-a/', name: 'folder-a', isDir: true }
    ])
    const page2Xml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/folder-b/', name: 'folder-b', isDir: true }
    ])

    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(page1Xml, {
          status: 207,
          headers: { Link: '<https://dav.jianguoyun.com/dav/backups?page=2>; rel="next"' }
        })
      )
      .mockResolvedValueOnce(new Response(page2Xml, { status: 207 }))

    const entries = await getDirectoryContents('token-123', '/backups')

    expect(net.fetch).toHaveBeenCalledTimes(2)
    expect(net.fetch).toHaveBeenNthCalledWith(
      1,
      `${NUTSTORE_HOST}/backups`,
      expect.objectContaining({ method: 'PROPFIND' })
    )
    expect(net.fetch).toHaveBeenNthCalledWith(
      2,
      'https://dav.jianguoyun.com/dav/backups?page=2',
      expect.objectContaining({ method: 'PROPFIND' })
    )
    expect(entries).toEqual([
      expect.objectContaining({ filename: '/backups/folder-a', basename: 'folder-a', type: 'directory' }),
      expect.objectContaining({ filename: '/backups/folder-b', basename: 'folder-b', type: 'directory' })
    ])
  })

  it('reads lowercase link headers with multiple relations and stops when rel="next" is absent', async () => {
    const page1Xml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/folder-a/', name: 'folder-a', isDir: true }
    ])
    const page2Xml = buildPropfindXml('/dav/backups/', [
      {
        href: '/dav/backups/backup.zip',
        name: 'backup.zip',
        isDir: false,
        contentLength: 512,
        contentType: 'application/zip'
      }
    ])

    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(page1Xml, {
          status: 207,
          headers: {
            link: '<https://dav.jianguoyun.com/dav/backups?page=1>; rel="prev", <https://dav.jianguoyun.com/dav/backups?page=2>; rel="next"'
          }
        })
      )
      .mockResolvedValueOnce(
        new Response(page2Xml, {
          status: 207,
          headers: { link: '<https://dav.jianguoyun.com/dav/backups?page=1>; rel="prev"' }
        })
      )

    const entries = await getDirectoryContents('token-123', 'backups')

    expect(net.fetch).toHaveBeenCalledTimes(2)
    expect(entries).toEqual([
      expect.objectContaining({ filename: '/backups/folder-a', basename: 'folder-a', type: 'directory' }),
      expect.objectContaining({
        filename: '/backups/backup.zip',
        basename: 'backup.zip',
        type: 'file',
        size: 512,
        mime: 'application/zip'
      })
    ])
  })

  it('returns entries from a single page when no Link header is present', async () => {
    const singlePageXml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/only-folder/', name: 'only-folder', isDir: true }
    ])

    vi.mocked(net.fetch).mockResolvedValueOnce(new Response(singlePageXml, { status: 207 }))

    const entries = await getDirectoryContents('token-123', '/backups')

    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(entries).toEqual([
      expect.objectContaining({ filename: '/backups/only-folder', basename: 'only-folder', type: 'directory' })
    ])
  })

  it('throws an explicit HTTP error on non-OK PROPFIND responses instead of crashing in XML parsing', async () => {
    vi.mocked(net.fetch).mockResolvedValueOnce(new Response('<html>Unauthorized</html>', { status: 401 }))

    await expect(getDirectoryContents('token-123', '/backups')).rejects.toThrow(/401/)
  })

  it('rejects a login page even with HTTP 200', async () => {
    vi.mocked(net.fetch).mockResolvedValueOnce(new Response('<html>Sign in</html>'))
    await expect(getDirectoryContents('token', '/')).rejects.toThrow(/multistatus/)
  })

  it('rejects the entire listing when a later page lacks the WebDAV root', async () => {
    const first = buildPropfindXml('/dav/', [{ href: '/dav/photos/', name: 'photos', isDir: true }])
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(new Response(first, { status: 207, headers: { Link: '<?page=2>; rel="next"' } }))
      .mockResolvedValueOnce(new Response('<error/>', { status: 207 }))

    await expect(getDirectoryContents('token', '/')).rejects.toThrow(/multistatus/)
  })

  it('refuses cross-origin Link rel="next" URLs without forwarding Basic credentials', async () => {
    const page1Xml = buildPropfindXml('/dav/backups/', [
      { href: '/dav/backups/folder-a/', name: 'folder-a', isDir: true }
    ])

    vi.mocked(net.fetch).mockResolvedValueOnce(
      new Response(page1Xml, {
        status: 207,
        headers: { Link: '<https://attacker.example/steal?page=2>; rel="next"' }
      })
    )

    await expect(getDirectoryContents('secret-token', '/backups')).rejects.toThrow(/cross-origin|origin|pagination/i)
    expect(net.fetch).toHaveBeenCalledTimes(1)
  })

  it('resolves relative percent-encoded Link rel="next" URLs and stops on cyclic pagination links', async () => {
    const page1Xml = buildPropfindXml('/dav/my%20backups/', [
      { href: '/dav/my%20backups/folder-a/', name: 'folder-a', isDir: true }
    ])
    const page2Xml = buildPropfindXml('/dav/my%20backups/', [
      { href: '/dav/my%20backups/folder-b/', name: 'folder-b', isDir: true }
    ])

    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(page1Xml, {
          status: 207,
          headers: { Link: '</dav/my%20backups?marker=a%26b>; rel="next"' }
        })
      )
      .mockResolvedValueOnce(
        new Response(page2Xml, {
          status: 207,
          // Cyclic link pointing back to page 2 must terminate instead of looping forever.
          headers: { Link: '</dav/my%20backups?marker=a%26b>; rel="next"' }
        })
      )

    const entries = await getDirectoryContents('token-123', '/my backups')

    expect(net.fetch).toHaveBeenCalledTimes(2)
    expect(net.fetch).toHaveBeenNthCalledWith(
      2,
      'https://dav.jianguoyun.com/dav/my%20backups?marker=a%26b',
      expect.objectContaining({ method: 'PROPFIND' })
    )
    expect(entries).toEqual([
      expect.objectContaining({ filename: '/my backups/folder-a', basename: 'folder-a', type: 'directory' }),
      expect.objectContaining({ filename: '/my backups/folder-b', basename: 'folder-b', type: 'directory' })
    ])
  })

  it('merges successful propstats, ignores failed properties and accepts empty multistatus', async () => {
    const multiPropstatXml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/backups/</D:href>
    <D:propstat>
      <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop><D:getcontentlength/><D:getcontenttype/></D:prop>
      <D:status>HTTP/1.1 404 Not Found</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/backups/sub-dir/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>sub-dir</D:displayname>
        <D:getlastmodified>Thu, 24 Dec 2026 00:00:00 GMT</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/></D:resourcetype>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
    <D:propstat>
      <D:prop><D:getcontentlength/><D:getcontenttype/></D:prop>
      <D:status>HTTP/1.1 404 Not Found</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`

    vi.mocked(net.fetch)
      .mockResolvedValueOnce(new Response(multiPropstatXml, { status: 207 }))
      .mockResolvedValueOnce(
        new Response('<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"/>', { status: 207 })
      )

    const entries = await getDirectoryContents('token-123', '/backups')
    expect(entries).toEqual([
      expect.objectContaining({
        filename: '/backups/sub-dir',
        basename: 'sub-dir',
        type: 'directory',
        lastmod: 'Thu, 24 Dec 2026 00:00:00 GMT'
      })
    ])

    const emptyEntries = await getDirectoryContents('token-123', '/empty')
    expect(emptyEntries).toEqual([])
  })
})
