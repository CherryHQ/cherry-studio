const interpolations = (text) => (text.match(/{{[^}]*}}/g) ?? []).sort()
// The name stays [\w-]+ so numeric Trans tags like <0> are still compared; [^>]* keeps
// attribute-bearing tags like <a href="..."> in the comparison too.
const tagPlaceholders = (text) => (text.match(/<\/?[\w-]+(?:\s[^>]*)?\/?>/g) ?? []).sort()
const nestedKeys = (text) => (text.match(/\$t\([^)]*\)/g) ?? []).sort()

export function translationMarkerMismatch(source, translation) {
  const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  if (!sameList(interpolations(source), interpolations(translation))) {
    return `interpolation mismatch: expected ${interpolations(source).join(' ') || '(none)'}`
  }
  if (!sameList(tagPlaceholders(source), tagPlaceholders(translation))) {
    return `tag placeholder mismatch: expected ${tagPlaceholders(source).join(' ') || '(none)'}`
  }
  if (!sameList(nestedKeys(source), nestedKeys(translation))) {
    return `$t() reference mismatch: expected ${nestedKeys(source).join(' ') || '(none)'}`
  }

  return null
}
