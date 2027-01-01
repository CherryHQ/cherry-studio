import path from 'node:path'

import { net } from 'electron'
import { isNil } from 'es-toolkit/compat'
import { XMLParser } from 'fast-xml-parser'
import { type FileStat } from 'webdav'

import { application } from '@application'
import { loggerService } from '@logger'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import { createOAuthUrl, decryptSecret } from './sso/lib/index.mjs'

const logger = loggerService.withContext('NutstoreService')

interface OAuthResponse {
  username: string
  userid: string
  access_token: string
}

interface WebDAVProp {
  displayname?: string
  resourcetype?: { collection?: unknown }
  getlastmodified?: string
  getcontentlength?: string | number
  getcontenttype?: string
}

interface WebDAVPropstat {
  prop?: WebDAVProp
  status?: string
}

interface WebDAVEntry {
  href: string
  propstat?: WebDAVPropstat | WebDAVPropstat[]
}

interface WebDAVResponse {
  multistatus?: {
    response?: WebDAVEntry | WebDAVEntry[]
  }
}

export async function getNutstoreSSOUrl() {
  return await createOAuthUrl({
    app: 'cherrystudio'
  })
}

export async function decryptToken(token: string) {
  try {
    const decrypted = await decryptSecret({
      app: 'cherrystudio',
      s: token
    })
    return JSON.parse(decrypted) as OAuthResponse
  } catch {
    logger.error('Failed to decrypt Nutstore token')
    return null
  }
}

export async function getSavedNutstoreAccount() {
  const token = application.get('PreferenceService').get('data.backup.nutstore.token')
  return token ? decryptToken(token) : null
}

export async function listSavedNutstoreDirectory(target: string): Promise<FileStat[]> {
  const account = await getSavedNutstoreAccount()
  if (!account) throw new Error('Nutstore credentials are unavailable')
  const token = Buffer.from(`${account.username}:${account.access_token}`).toString('base64')
  return getDirectoryContents(token, target)
}

export async function getDirectoryContents(token: string, target: string): Promise<FileStat[]> {
  const contents: FileStat[] = []
  if (!target.startsWith('/')) {
    target = '/' + target
  }

  const allowedOrigin = new URL(NUTSTORE_HOST).origin
  const encodedPath = target.split('/').map(encodeURIComponent).join('/')
  let currentUrl = `${NUTSTORE_HOST}${encodedPath}`
  const visitedUrls = new Set<string>([new URL(currentUrl).toString()])

  while (true) {
    if (new URL(currentUrl).origin !== new URL(NUTSTORE_HOST).origin)
      throw new Error('Unexpected Nutstore directory origin')
    const response = await net.fetch(currentUrl, {
      method: 'PROPFIND',
      redirect: 'error',
      headers: {
        Authorization: `Basic ${token}`,
        'Content-Type': 'application/xml',
        Depth: '1'
      },
      body: `<?xml version="1.0" encoding="utf-8"?>
        <propfind xmlns="DAV:">
          <prop>
            <displayname/>
            <resourcetype/>
            <getlastmodified/>
            <getcontentlength/>
            <getcontenttype/>
          </prop>
        </propfind>`
    })

    if (!response.ok) {
      throw new Error(`Nutstore PROPFIND request failed with status ${response.status}`)
    }

    const text = await response.text()

    const result = parseXml<WebDAVResponse>(text)
    if (result?.multistatus == null) {
      throw new Error('Invalid Nutstore PROPFIND response: missing multistatus')
    }
    const rawResponses = result.multistatus.response
    const items = rawResponses ? (Array.isArray(rawResponses) ? rawResponses : [rawResponses]) : []

    // 跳过第一个条目（当前目录）
    for (const item of items.slice(1)) {
      const stat = convertToFileStat('/dav', item)
      if (stat) {
        contents.push(stat)
      }
    }

    const linkHeader = response.headers.get('link')
    if (!linkHeader) {
      break
    }

    const nextLink = extractNextLink(linkHeader)
    if (!nextLink) {
      break
    }

    const nextUrl = resolveNextLink(nextLink, currentUrl, allowedOrigin)
    if (visitedUrls.has(nextUrl)) {
      logger.warn('Detected cyclic Nutstore pagination link, stopping pagination', { nextUrl })
      break
    }

    visitedUrls.add(nextUrl)
    currentUrl = nextUrl
  }

  return contents
}

function extractNextLink(linkHeader: string): string | null {
  const matches = linkHeader.match(/<([^>]+)>;\s*rel="next"/)
  return matches ? matches[1] : null
}

function resolveNextLink(nextLink: string, currentUrl: string, allowedOrigin: string): string {
  let resolved: URL
  try {
    resolved = new URL(nextLink, currentUrl)
  } catch {
    throw new Error('Invalid Nutstore pagination link')
  }

  if (resolved.origin !== allowedOrigin) {
    throw new Error('Refused to follow cross-origin Nutstore pagination link')
  }

  return resolved.toString()
}

function getOkProps(propstat: WebDAVEntry['propstat']): WebDAVProp | undefined {
  if (!propstat) {
    return undefined
  }
  const propstats = Array.isArray(propstat) ? propstat : [propstat]
  let props: WebDAVProp | undefined
  for (const entry of propstats) {
    if (entry?.prop && /^HTTP\/\d+(?:\.\d+)?\s+2\d{2}(?:\s|$)/i.test(entry.status ?? '')) {
      props = { ...props, ...entry.prop }
    }
  }
  return props ?? propstats.find((entry) => entry?.prop)?.prop
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function stripServerBase(href: string, serverBase: string): string {
  if (serverBase === '/') {
    return href
  }
  const normalizedBase = serverBase.endsWith('/') ? serverBase.slice(0, -1) : serverBase
  if (href === normalizedBase) {
    return '/'
  }
  if (href.startsWith(`${normalizedBase}/`)) {
    return href.slice(normalizedBase.length)
  }
  return href
}

function convertToFileStat(serverBase: string, item: WebDAVEntry): FileStat | null {
  const props = getOkProps(item?.propstat)
  if (!props || !item.href) {
    return null
  }
  const isDir = !isNil(props.resourcetype?.collection)
  const href = safeDecodeURIComponent(item.href)
  const rawFilename = path.posix.join('/', stripServerBase(href, serverBase))
  const filename = rawFilename.length > 1 && rawFilename.endsWith('/') ? rawFilename.slice(0, -1) : rawFilename
  const parsedSize =
    props.getcontentlength !== undefined && props.getcontentlength !== ''
      ? Number.parseInt(String(props.getcontentlength), 10)
      : 0

  return {
    filename,
    basename: path.posix.basename(filename),
    lastmod: props.getlastmodified || '',
    size: Number.isNaN(parsedSize) ? 0 : parsedSize,
    type: isDir ? 'directory' : 'file',
    etag: null,
    mime: props.getcontenttype
  }
}

function parseXml<T>(xml: string) {
  const parser = new XMLParser({
    attributeNamePrefix: '',
    removeNSPrefix: true
  })
  return parser.parse(xml) as T
}
