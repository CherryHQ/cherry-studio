import * as z from 'zod'

export const ImportedCookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().startsWith('/').default('/'),
  expires: z.number().finite().optional(),
  httpOnly: z.boolean().default(false),
  secure: z.boolean().default(false),
  sameSite: z.enum(['Strict', 'Lax', 'None']).optional()
})
export type ImportedCookie = z.infer<typeof ImportedCookieSchema>
export const ImportedOriginSchema = z.object({
  origin: z.string(),
  localStorage: z.array(z.object({ name: z.string(), value: z.string() })).max(10_000)
})
export const PortableBrowserDataSchema = z.object({
  cookies: z.array(z.unknown()).max(100_000).default([]),
  origins: z.array(z.unknown()).max(10_000).default([])
})

export function parsePortableBrowserData(text: string): z.infer<typeof PortableBrowserDataSchema> {
  const normalized = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (normalized.trimStart().startsWith('{')) return PortableBrowserDataSchema.parse(JSON.parse(normalized))
  const cookies: unknown[] = []
  for (let line of normalized.split(/\r?\n/)) {
    if (!line.trim()) continue
    const httpOnly = line.startsWith('#HttpOnly_')
    if (httpOnly) line = line.slice(10)
    else if (line.startsWith('#')) continue
    const fields = line.split('\t')
    if (fields.length !== 7) throw new Error('Invalid Netscape cookie file')
    const [domain, includeSubdomains, cookiePath, secure, expires, name, value] = fields
    const includeSubdomainsFlag = includeSubdomains.toUpperCase()
    const secureFlag = secure.toUpperCase()
    const parsedExpires = /^-?\d+(?:\.\d+)?$/.test(expires) ? Number(expires) : Number.NaN
    if (
      !['TRUE', 'FALSE'].includes(includeSubdomainsFlag) ||
      !['TRUE', 'FALSE'].includes(secureFlag) ||
      !Number.isFinite(parsedExpires)
    ) {
      throw new Error('Invalid Netscape cookie flags')
    }
    cookies.push({
      domain: includeSubdomainsFlag === 'TRUE' ? `.${domain.replace(/^\./, '')}` : domain.replace(/^\./, ''),
      path: cookiePath,
      secure: secureFlag === 'TRUE',
      expires: parsedExpires > 0 ? parsedExpires : undefined,
      name,
      value,
      httpOnly
    })
  }
  return PortableBrowserDataSchema.parse({ cookies })
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function normalizeMatchDomain(value: string): string {
  const trimmed = value.trim().replace(/^\./, '')
  if (!trimmed || hasControlChar(trimmed) || /[\s/?#\\@:]/.test(trimmed)) return trimmed.toLowerCase()
  try {
    return new URL(`http://${trimmed}/`).hostname
  } catch {
    return trimmed.toLowerCase()
  }
}

export function matchesImportDomain(hostname: string, domains: readonly string[]): boolean {
  const host = normalizeMatchDomain(hostname)
  return (
    domains.length === 0 ||
    domains.some((domain) => {
      const candidate = normalizeMatchDomain(domain)
      return host === candidate || host.endsWith(`.${candidate}`)
    })
  )
}
