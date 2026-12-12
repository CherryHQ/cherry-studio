import { sanitizeFilename } from '@shared/utils/file'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { reserveImportedFileRelativePath, writeFileIntoKnowledgeBaseAt } from '../../pathStorage'
import { serializeOkfFrontmatter } from './okfFrontmatter'

const SNAPSHOT_TITLE_MAX = 80

/**
 * Derive a human-readable file stem for a captured URL snapshot: the page's
 * fetched page title, then its first markdown heading (or first non-empty line),
 * falling back to a slug of the URL host and last path segment, and finally to
 * `page`.
 */
export function deriveUrlSnapshotSlug(markdown: string, url: string, pageTitle?: string): string {
  const fromTitle = sanitizeFilename(preferredTitle(pageTitle, markdown))
  if (fromTitle && fromTitle !== 'untitled') {
    return fromTitle
  }
  const fromUrl = sanitizeFilename(truncateSnapshotTitle(urlStem(url)))
  if (fromUrl && fromUrl !== 'untitled') {
    return fromUrl
  }
  return 'page'
}

/**
 * The page's display title for the OKF `title` field: the fetched page title,
 * falling back to the first markdown heading (or non-empty line), then the URL
 * host + last segment and raw URL. Unlike the slug this keeps spaces/punctuation,
 * since it is a frontmatter value, not a filename.
 */
export function deriveUrlSnapshotTitle(markdown: string, url: string, pageTitle?: string): string {
  const fromTitle = preferredTitle(pageTitle, markdown)
  if (fromTitle) {
    return fromTitle
  }
  return truncateSnapshotTitle(urlStem(url)) || url
}

function preferredTitle(pageTitle: string | undefined, markdown: string): string {
  return truncateSnapshotTitle(pageTitle?.trim() || firstHeadingOrLine(markdown))
}

function truncateSnapshotTitle(title: string): string {
  return title.slice(0, clampSurrogateBoundary(title, SNAPSHOT_TITLE_MAX)).trim()
}

function firstHeadingOrLine(markdown: string): string {
  const lines = markdown.split('\n').map((line) => line.trim())
  const heading = lines.find((line) => /^#{1,6}\s+/.test(line))
  if (heading) {
    return heading.replace(/^#{1,6}\s+/, '')
  }
  return lines.find(Boolean) ?? ''
}

function urlStem(url: string): string {
  try {
    const parsed = new URL(url)
    // `pathname` is still percent-encoded, and this stem ends up as a file name, so an
    // undecoded title was written out as `docs.example.com-%E4%BD%BF...` — unrecognisable in
    // the knowledge base listing and impossible to search for.
    const lastSegment = decodePathSegment(parsed.pathname.split('/').filter(Boolean).pop())
    return [parsed.hostname, lastSegment].filter(Boolean).join('-')
  } catch {
    return ''
  }
}

/** `decodeURIComponent` throws on a malformed escape; keep the raw text rather than the stem. */
function decodePathSegment(segment: string | undefined): string | undefined {
  if (!segment) return segment
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * Build a captured URL snapshot's file content and its human-readable slug (no
 * extension), without touching disk. The `fileText` is the markdown prefixed with
 * an OKF frontmatter block recording the source URL and title; reading for indexing
 * strips it back off. Shared by {@link captureUrlSnapshotFile} (native capture) and
 * the v1→v2 vector migrator so both use the same snapshot format and fallback title
 * rules. Native capture may additionally supply a fetched title and a user name;
 * a non-empty user name wins. The caller
 * supplies the `timestamp` (frontmatter-only, so it never affects a content hash).
 */
export function buildUrlSnapshotFile(
  url: string,
  markdown: string,
  timestamp: string,
  pageTitle?: string,
  name?: string
): { slug: string; fileText: string } {
  const customTitle = name?.trim()
  const frontmatter = serializeOkfFrontmatter({
    type: 'URL',
    title: customTitle || deriveUrlSnapshotTitle(markdown, url, pageTitle),
    resource: url,
    timestamp
  })
  return {
    slug: customTitle
      ? sanitizeFilename(customTitle.slice(0, SNAPSHOT_TITLE_MAX))
      : deriveUrlSnapshotSlug(markdown, url, pageTitle),
    fileText: frontmatter + markdown
  }
}

/**
 * Write a captured URL snapshot into the base under a collision-free, readable
 * name and return its base-relative path. `reservedPaths` is the set of names
 * already occupied in the base; callers build it and call this under the base
 * mutation lock so two concurrent captures cannot pick the same path.
 */
export async function captureUrlSnapshotFile(
  baseId: string,
  url: string,
  markdown: string,
  reservedPaths: Set<string>,
  pageTitle?: string,
  name?: string
): Promise<string> {
  const { slug, fileText } = buildUrlSnapshotFile(url, markdown, new Date().toISOString(), pageTitle, name)
  const relativePath = reserveImportedFileRelativePath(`${slug}.md`, false, reservedPaths)
  return await writeFileIntoKnowledgeBaseAt(baseId, relativePath, fileText)
}
