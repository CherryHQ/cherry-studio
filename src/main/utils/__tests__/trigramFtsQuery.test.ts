import { describe, expect, it } from 'vitest'

import {
  extractMatchTerms,
  extractShortTerms,
  ftsTermSpellings,
  needsLikeFallback,
  toFtsLikePattern,
  toFtsLikePatterns,
  toFtsMatchQuery
} from '../trigramFtsQuery'

describe('extractMatchTerms', () => {
  it('keeps space-delimited tokens whole — they are already words', () => {
    expect(extractMatchTerms('configure proxy timeout')).toEqual(['configure', 'proxy', 'timeout'])
  })

  it('windows an unsegmented CJK run into overlapping trigrams', () => {
    // The run is a clause, not a word: quoting it whole would make MATCH demand the
    // entire clause as one contiguous substring.
    expect(extractMatchTerms('报销流程')).toEqual(['报销流', '销流程'])
  })

  it('splits a token that mixes Latin and CJK, windowing only the CJK part', () => {
    expect(extractMatchTerms('RAG检索增强')).toEqual(['RAG', '检索增', '索增强'])
  })

  it('keeps a katakana run whole across the prolonged sound mark', () => {
    // ー is Script=Common but Script_Extensions={Hiragana, Katakana}. Matching on
    // plain Script= terminated the run at every ー, splitting サーバー into
    // fragments too short to index — 'サーバーエラー' yielded no term at all.
    expect(extractMatchTerms('サーバーエラー')).toEqual(['サーバ', 'ーバー', 'バーエ', 'ーエラ', 'エラー'])
    expect(extractMatchTerms('データベース設計')).toEqual(['データ', 'ータベ', 'タベー', 'ベース', 'ース設', 'ス設計'])
  })

  it('keeps Indic words whole across their vowel signs and viramas', () => {
    expect(extractMatchTerms('छुट्टी नीति')).toEqual(['छुट्टी', 'नीति'])
    expect(extractMatchTerms('விடுமுறை கொள்கை')).toEqual(['விடுமுறை', ...ftsTermSpellings('கொள்கை')])
  })

  it('keeps the joiners inside Indic words, and only there', () => {
    const austria = 'ඔස්ට්\u200Dරියාව'
    const software = 'సాఫ్ట్\u200Cవేర్'
    expect(extractMatchTerms(austria)).toEqual([austria])
    expect(extractMatchTerms(software)).toEqual([software])
    // A trailing joiner is dropped, and Persian still splits at its word-internal ZWNJ.
    expect(extractMatchTerms('അവന്\u200D')).toEqual(['അവന്'])
    expect(extractMatchTerms('کتاب\u200Cخانه')).toEqual(['کتاب', 'خانه'])
  })

  it('keeps every word of a long Indic query ahead of the other spellings', () => {
    const words = Array.from({ length: 40 }, (_, index) => `\u09A8\u09CB\u099F${index}`)
    const terms = extractMatchTerms(words.join(' '))
    expect(terms).toHaveLength(64)
    expect(terms.slice(0, 40)).toEqual(words)
  })

  it('searches an Indic word in each of its equivalent spellings', () => {
    const composed = '\u09A8\u09CB\u099F' // নোট with one vowel sign
    const decomposed = '\u09A8\u09C7\u09BE\u099F' // নোট with its two halves
    expect(extractMatchTerms(composed)).toEqual([composed, decomposed])
    expect(extractMatchTerms(decomposed)).toEqual([decomposed, composed])
  })

  it('leaves the splitting of space-less and optionally vocalized scripts unchanged', () => {
    expect(extractMatchTerms('ประกันสุขภาพ')).toEqual(['ประก', 'ขภาพ'])
    expect(extractShortTerms('مُدرِّس')).toEqual(['م', 'در', 'س'])
  })

  it('omits sub-trigram terms from MATCH — extractShortTerms surfaces them instead', () => {
    // 'to' and '天气' cannot be indexed, but the indexable terms must still be searched.
    expect(extractMatchTerms('how to configure')).toEqual(['how', 'configure'])
    expect(extractMatchTerms('the 天气 today')).toEqual(['the', 'today'])
  })

  it('keeps an exactly-3-character run as one term', () => {
    expect(extractMatchTerms('系统统')).toEqual(['系统统'])
  })

  it('de-duplicates repeated terms', () => {
    expect(extractMatchTerms('proxy proxy')).toEqual(['proxy'])
    // Overlapping windows of a repeated clause collapse to the distinct trigrams.
    expect(extractMatchTerms('报销报销')).toEqual(['报销报', '销报销'])
  })

  it('ranks whole words ahead of trigram windows, so the cap sheds a long clause tail, not a rare word', () => {
    // 70 Han characters yield 68 trigrams; with 'Kubernetes' appended the query
    // exceeds the 64-term cap. Insertion order alone would shed the *end* of the
    // query — exactly where the discriminating word of a question usually sits.
    const longCjk = String.fromCodePoint(...Array.from({ length: 70 }, (_, index) => 0x4e00 + index))
    const terms = extractMatchTerms(`${longCjk} Kubernetes`)
    expect(terms[0]).toBe('Kubernetes')
  })

  it('is empty when nothing in the text can be indexed', () => {
    expect(extractMatchTerms('')).toEqual([])
    expect(extractMatchTerms('!!! --- ???')).toEqual([])
    expect(extractMatchTerms('天气')).toEqual([])
  })
})

describe('extractShortTerms', () => {
  it('returns the sub-trigram terms MATCH cannot see, so the store can AND them as LIKE filters', () => {
    // 2-character words are the modal word length in Chinese — dropping them
    // outright would turn 「公司 年假 政策 PDF」 into a bare MATCH "PDF".
    expect(extractShortTerms('系统 architecture')).toEqual(['系统'])
    expect(extractShortTerms('公司 年假 政策 PDF')).toEqual(['公司', '年假', '政策'])
    expect(extractShortTerms('how to configure')).toEqual(['to'])
  })

  it('splits mixed-script tokens the same way as extractMatchTerms', () => {
    expect(extractShortTerms('RAG检索')).toEqual(['检索'])
  })

  it('de-duplicates, and is empty when every term is indexable', () => {
    expect(extractShortTerms('天气 天气 hello')).toEqual(['天气'])
    expect(extractShortTerms('configure proxy timeout')).toEqual([])
    expect(extractShortTerms('报销流程')).toEqual([])
  })
})

describe('toFtsMatchQuery', () => {
  it('ORs the terms so a natural-language question is not required to match in full', () => {
    // Regression: MATCH terms were AND-ed, so a query whose target chunk lacks one
    // word ('hello world' against a chunk containing only 'world') matched nothing.
    expect(toFtsMatchQuery('hello world')).toBe('"hello" OR "world"')
    expect(toFtsMatchQuery('how to configure proxy timeout')).toBe('"how" OR "configure" OR "proxy" OR "timeout"')
  })

  it('ORs the trigrams of a CJK question', () => {
    // Regression: the whole clause was one quoted token, i.e. an exact-substring
    // demand, so a question phrased around the indexed words never matched.
    expect(toFtsMatchQuery('公司的报销流程')).toBe('"公司的" OR "司的报" OR "的报销" OR "报销流" OR "销流程"')
  })

  it('quotes each term; embedded quotes cannot pass the token charset but are escaped defensively', () => {
    expect(toFtsMatchQuery('rag2 系统 v_2')).toBe('"rag2" OR "v_2"')
  })

  it('returns null when the text yields no indexable term', () => {
    expect(toFtsMatchQuery('')).toBeNull()
    expect(toFtsMatchQuery('   \n\t')).toBeNull()
    expect(toFtsMatchQuery('!!! --- ???')).toBeNull()
    // Every token is below the trigram minimum — MATCH could only return nothing.
    expect(toFtsMatchQuery('a, b.c-d!')).toBeNull()
  })
})

describe('needsLikeFallback', () => {
  it('is false when at least one term is indexable', () => {
    expect(needsLikeFallback('hello world')).toBe(false)
    expect(needsLikeFallback('rag2 系统统')).toBe(false)
    expect(needsLikeFallback('サーバーエラー')).toBe(false)
  })

  it('is false for a mixed query, whose short terms become LIKE filters rather than a LIKE reroute', () => {
    // A short token no longer poisons the query, so the ranked MATCH path is kept.
    expect(needsLikeFallback('the 天气 today')).toBe(false)
  })

  it('is true only when tokens exist but none can be indexed', () => {
    expect(needsLikeFallback('天气')).toBe(true)
    expect(needsLikeFallback('ab')).toBe(true)
  })

  it('is false when the text yields no token at all', () => {
    expect(needsLikeFallback('!!! --- ???')).toBe(false)
    expect(needsLikeFallback('')).toBe(false)
  })
})

describe('toFtsLikePattern', () => {
  it('wraps the token in % for a substring match', () => {
    expect(toFtsLikePattern('abc')).toBe('%abc%')
  })

  it('escapes an underscore — the only LIKE wildcard reachable through the token charset', () => {
    // extractFtsTokens admits `_` (via \p{L}\p{N}_), so an unescaped `v_2` would
    // match `vX2` for any X. The escape (paired with ESCAPE '\') keeps it literal.
    expect(toFtsLikePattern('v_2')).toBe('%v\\_2%')
  })

  it('defensively escapes % and the escape char itself even though tokens cannot contain them', () => {
    expect(toFtsLikePattern('a%b')).toBe('%a\\%b%')
    expect(toFtsLikePattern('a\\b')).toBe('%a\\\\b%')
  })
})

describe('ftsTermSpellings', () => {
  it('varies vowel signs and single letters independently', () => {
    const word = '\u09AC\u09DC\u09CB' // বড়ো
    const spellings = ftsTermSpellings(word)
    expect(spellings).toHaveLength(4)
    expect(spellings).toContain('\u09AC\u09DC\u09C7\u09BE')
    expect(new Set(spellings.map((spelling) => spelling.normalize('NFC'))).size).toBe(1)
  })

  it('covers the single letters NFC takes apart', () => {
    const single = '\u092C\u095C\u093E' // बड़ा
    const parts = '\u092C\u0921\u093C\u093E'
    expect(ftsTermSpellings(single)).toEqual([single, parts])
    expect(ftsTermSpellings(parts)).toEqual([parts, single])
  })

  it('leaves words of other scripts as typed', () => {
    for (const word of ['café', 'cafe\u0301', '한국어'.normalize('NFD'), 'データ', '报销']) {
      expect(ftsTermSpellings(word)).toEqual([word])
    }
  })

  it('treats a word as short when any spelling is too short for the index', () => {
    const composed = '\u0995\u09CB' // কো: 2 code points, 3 when decomposed
    const decomposed = '\u0995\u09C7\u09BE'
    for (const word of [composed, decomposed]) {
      expect(needsLikeFallback(word)).toBe(true)
      expect(extractMatchTerms(word)).toEqual([])
      expect(extractShortTerms(word)).toEqual([word])
      expect(toFtsLikePatterns(word).sort()).toEqual([`%${composed}%`, `%${decomposed}%`].sort())
    }
  })
})
