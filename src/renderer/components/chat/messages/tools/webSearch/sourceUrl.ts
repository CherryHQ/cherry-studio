export function sourceUrl(raw: string) {
  try {
    const url = new URL(raw)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    const domain = url.host.replace(/^www\./, '')
    return { href: raw, domain, label: domain + (url.pathname === '/' ? '' : url.pathname) }
  } catch {
    return
  }
}
