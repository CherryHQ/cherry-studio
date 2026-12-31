import { loggerService } from '@logger'

const logger = loggerService.withContext('Utils:download')

export const download = (url: string, filename?: string) => {
  // 处理可直接通过 <a> 标签下载的 URL:
  // - 本地文件 ( file:// )
  // - 对象 URL ( blob: )
  // - 内联数据 ( data:image/png, data:image/jpeg, data:image/svg+xml )
  //   (注: data:text/html 等有安全风险的类型不在此处理；
  //    data:image/svg+xml 之前因 CSP connect-src 不含 data: 导致 fetch 失败，故加入直接下载)
  const SUPPORTED_PREFIXES = ['file://', 'blob:', 'data:image/png', 'data:image/jpeg', 'data:image/svg+xml']
  if (SUPPORTED_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    const link = document.createElement('a')
    link.href = url

    let resolvedFilename = filename
    if (!resolvedFilename) {
      if (url.startsWith('file://')) {
        let rawFilename: string
        try {
          const pathname = new URL(url).pathname
          rawFilename = pathname.substring(pathname.lastIndexOf('/') + 1)
        } catch {
          rawFilename = url.substring(url.lastIndexOf('/') + 1).split('?')[0]
        }
        try {
          resolvedFilename = decodeURIComponent(rawFilename)
        } catch {
          resolvedFilename = rawFilename
        }
      } else if (url.startsWith('blob:')) {
        resolvedFilename = `${Date.now()}_diagram.svg`
      } else if (url.startsWith('data:')) {
        const mimeMatch = url.match(/^data:([^;,]+)[;,]/)
        const mimeType = mimeMatch && mimeMatch[1]
        const extension = getExtensionFromMimeType(mimeType)
        resolvedFilename = `${Date.now()}_download${extension}`
      } else resolvedFilename = 'download'
    }
    link.download = resolvedFilename

    document.body.appendChild(link)
    link.click()
    link.remove()
    return
  }

  // 处理普通 URL
  return fetch(url)
    .then((response) => {
      // Without this, a 404 or 500 body is saved as if it were the file.
      if (!response.ok) {
        throw new Error(`Download failed: HTTP ${response.status} for ${url}`)
      }
      let finalFilename = filename || 'download'

      if (!filename) {
        // 尝试从Content-Disposition头获取文件名
        const contentDisposition = response.headers.get('Content-Disposition')
        if (contentDisposition) {
          // A quoted filename may hold escaped quotes (\"), so capture up to the
          // first *unescaped* delimiter and unescape afterwards.
          const quotedName = contentDisposition.match(/filename="((?:[^"\\]|\\.)*)"/i)
          const bareName = contentDisposition.match(/filename=([^";\r\n]+)/i)
          const parsedName = quotedName ? quotedName[1] : bareName?.[1]
          if (parsedName) {
            finalFilename = parsedName.replace(/\\(.)/g, '$1')
          }
        }

        // 如果URL中有文件名，使用URL中的文件名
        // Use the pathname: splitting the raw URL keeps a query string in the name.
        let urlFilename: string | undefined
        try {
          urlFilename = decodeURIComponent(new URL(url, window.location.href).pathname.split('/').pop() ?? '')
        } catch {
          urlFilename = url.split('/').pop()?.split('?')[0]
        }
        if (urlFilename && urlFilename.includes('.')) {
          finalFilename = urlFilename
        }

        // 如果文件名没有后缀，根据Content-Type添加后缀
        if (!finalFilename.includes('.')) {
          const contentType = response.headers.get('Content-Type')?.split(';')[0]?.trim() ?? null
          const extension = getExtensionFromMimeType(contentType)
          finalFilename += extension
        }

        // 添加时间戳以确保文件名唯一
        finalFilename = `${Date.now()}_${finalFilename}`
      }

      return response.blob().then((blob) => ({ blob, finalFilename }))
    })
    .then(({ blob, finalFilename }) => {
      const blobUrl = URL.createObjectURL(new Blob([blob]))
      const link = document.createElement('a')
      link.href = blobUrl
      link.download = finalFilename
      document.body.appendChild(link)
      link.click()
      URL.revokeObjectURL(blobUrl)
      link.remove()
    })
    .catch((error) => {
      logger.error('Download failed:', error)
      // Re-throw so the caller can surface the failure (utils must not toast — it
      // would import the renderer services layer). useImageTools awaits this and
      // toasts from the component side.
      throw error
    })
}

// 辅助函数：根据MIME类型获取文件扩展名
function getExtensionFromMimeType(mimeType: string | null): string {
  if (!mimeType) return '.bin' // 默认二进制文件扩展名

  const mimeToExtension: { [key: string]: string } = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx'
  }

  return mimeToExtension[mimeType] || '.bin'
}
