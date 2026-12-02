import { net } from 'electron'
import { expect, it, vi } from 'vitest'

import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import { getDirectoryContents } from '../NutstoreService'

it.each([
  ['/Courses/C# notes', '/Courses/C%23%20notes'],
  ['资料/Release%20Notes', '/%E8%B5%84%E6%96%99/Release%2520Notes']
])('lists the selected Nutstore folder %s', async (path, encodedPath) => {
  vi.mocked(net.fetch).mockResolvedValueOnce(
    new Response(`<multistatus><response><href>/dav${encodedPath}/</href></response></multistatus>`)
  )

  await getDirectoryContents('test', path)

  expect(net.fetch).toHaveBeenCalledWith(
    `${NUTSTORE_HOST}${encodedPath}`,
    expect.objectContaining({ method: 'PROPFIND' })
  )
})
