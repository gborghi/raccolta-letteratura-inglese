// Pure helpers for the tiered depth search (searchDepth.inline.ts). Kept separate so
// they can be unit-tested without a DOM. Shard entries use compact keys to save bytes:
// s=slug t=title g=tags c=content. (`l`/links is dropped — the search client never reads
// it; the graph + backlinks read links from contentIndex.json instead.)

export type Entry = { s: string; t?: string; g?: string[]; l?: string[]; c: string }
export type Doc = {
  id: string
  slug: string
  title: string
  content: string
  tags: string[]
  links: string[]
}

export function entryToDoc(e: Entry): Doc {
  return {
    id: e.s,
    slug: e.s,
    title: e.t ?? "",
    content: e.c ?? "",
    tags: e.g ?? [],
    links: e.l ?? [],
  }
}

// Merge a tier's entries into the doc store: add new slugs, or REPLACE the content of
// existing ones (each tier's content is a superset of the shallower tier). Returns the
// slugs that must be (re)indexed in FlexSearch.
export function mergeTier(store: Map<string, Doc>, entries: Entry[]): string[] {
  const changed: string[] = []
  for (const e of entries) {
    const prev = store.get(e.s)
    if (prev) {
      prev.content = e.c ?? prev.content
      if (e.t !== undefined) prev.title = e.t
      if (e.g !== undefined) prev.tags = e.g
      if (e.l !== undefined) prev.links = e.l
    } else {
      store.set(e.s, entryToDoc(e))
    }
    changed.push(e.s)
  }
  return changed
}

export function clampStop(stop: number, isMobile: boolean): number {
  let s = Number.isFinite(stop) ? Math.floor(stop) : 0
  if (s < 0) s = 0
  if (s > 3) s = 3
  if (isMobile && s > 1) s = 1
  return s
}

// Author display name for a result. Works carry an `author/<name>` tag; atom entries
// don't, so fall back to the author segment of `testi/<author>/…` slugs. Both use the
// underscored vault form ("conan_doyle"), which is prettified for display.
const AUTHOR_FIXUP: Record<string, string> = { conan_doyle: "Conan Doyle" }
export function authorForDoc(d: Doc): string {
  const fromTag = (d.tags || []).find((t) => t.startsWith("author/"))
  const raw = fromTag ? fromTag.slice("author/".length) : authorFromSlug(d.slug)
  if (!raw) return ""
  if (AUTHOR_FIXUP[raw]) return AUTHOR_FIXUP[raw]
  return raw
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ")
}

function authorFromSlug(slug: string): string {
  const seg = String(slug || "")
    .split("#")[0]
    .split("/")
  if (seg[0] !== "testi" || !seg[1]) return ""
  return seg[1]
}

export const STOP_LABELS = ["Fast", "Standard", "Deep", "Max"] as const

export function stopHint(stop: number): string {
  return [
    "Works & concepts — instant",
    "More terms per work — better recall",
    "Search inside chapters (atoms)",
    "Full depth + typo-tolerant (fuzzy)",
  ][clampStop(stop, false)]
}

// Insertion-ordered union: FlexSearch (exact/prefix) hits first, MiniSearch (fuzzy)
// fills the remainder. Deduped, capped at `limit`.
export function mergeResults(flexIds: string[], fuzzyIds: string[], limit: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of [...flexIds, ...fuzzyIds]) {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
    if (out.length >= limit) break
  }
  return out
}

// Boolean query.
// Connectors (never search terms):  &  &&  AND   |  ||  OR   and parentheses.
// Lowercase "and"/"or" are ordinary words. Bare words without connectors
// follow `defaultOp` (OR = any term; AND = all terms).
// AND binds tighter than OR. Example: (sea & shore) | dog
export type BoolOp = "and" | "or"
export type BoolTerm = { v: string; exact: boolean }
export type BoolClause = { terms: BoolTerm[] }
export type BoolQuery = { clauses: BoolClause[]; explicit: boolean }

type BTok =
  | { kind: "term"; v: string; exact: boolean }
  | { kind: "and" }
  | { kind: "or" }
  | { kind: "lp" }
  | { kind: "rp" }

type BAst =
  | { k: "term"; v: string; exact: boolean }
  | { k: "and" | "or"; l: BAst; r: BAst }

function tokenizeBool(raw: string): BTok[] {
  const s = String(raw || "")
  const out: BTok[] = []
  let i = 0
  const pushTerm = (t: string, exact: boolean) => {
    if (t) out.push({ kind: "term", v: t.toLowerCase(), exact })
  }
  while (i < s.length) {
    const c = s[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '"' || c === "\u201c" || c === "\u201d" || c === "\u00ab" || c === "\u00bb") {
      const open = c
      const close =
        open === "\u201c" ? "\u201d" : open === "\u201d" ? "\u201d" : (open === "\u00ab" || open === "\u00bb") ? "\u00bb" : open
      i++
      let j = i
      while (j < s.length && s[j] !== close && s[j] !== '"') j++
      pushTerm(s.slice(i, j).trim(), true)
      i = j < s.length ? j + 1 : j
      continue
    }
    if (c === "(") {
      out.push({ kind: "lp" })
      i++
      continue
    }
    if (c === ")") {
      out.push({ kind: "rp" })
      i++
      continue
    }
    if (c === "&") {
      out.push({ kind: "and" })
      i += s[i + 1] === "&" ? 2 : 1
      continue
    }
    if (c === "|") {
      out.push({ kind: "or" })
      i += s[i + 1] === "|" ? 2 : 1
      continue
    }
    let j = i
    while (
      j < s.length &&
      !/\s/.test(s[j]) &&
      s[j] !== "(" &&
      s[j] !== ")" &&
      s[j] !== "&" &&
      s[j] !== "|" &&
      s[j] !== '"'
    )
      j++
    const w = s.slice(i, j)
    i = j
    if (w === "AND") out.push({ kind: "and" })
    else if (w === "OR") out.push({ kind: "or" })
    else pushTerm(w, false)
  }
  return out
}

function termKey(t: BoolTerm): string {
  return (t.exact ? "1:" : "0:") + t.v
}

function astToDnf(ast: BAst): BoolTerm[][] {
  if (ast.k === "term") return [[{ v: ast.v, exact: ast.exact }]]
  const L = astToDnf(ast.l)
  const R = astToDnf(ast.r)
  if (ast.k === "or") return [...L, ...R]
  const out: BoolTerm[][] = []
  for (const a of L) for (const b of R) out.push([...a, ...b])
  return out
}

function dedupeTerms(cl: BoolTerm[]): BoolTerm[] {
  const seen = new Set<string>()
  const out: BoolTerm[] = []
  for (const t of cl) {
    const k = termKey(t)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(t)
  }
  return out
}

export function parseBooleanQuery(raw: string, defaultOp: BoolOp = "or"): BoolQuery {
  const toks = tokenizeBool(raw)
  if (!toks.length) return { clauses: [], explicit: false }

  const explicit = toks.some((t) => t.kind !== "term")
  const termsOnly = toks.filter((t): t is Extract<BTok, { kind: "term" }> => t.kind === "term")
  if (!termsOnly.length) return { clauses: [], explicit }
  if (!explicit) {
    const terms = termsOnly.map((t) => ({ v: t.v, exact: t.exact }))
    if (defaultOp === "and") return { clauses: [{ terms }], explicit: false }
    return { clauses: terms.map((t) => ({ terms: [t] })), explicit: false }
  }

  let pos = 0
  const peek = () => toks[pos]
  const eat = (k?: BTok["kind"]) => {
    const t = toks[pos]
    if (!t || (k && t.kind !== k)) return null
    pos++
    return t
  }

  const parseOr = (): BAst | null => {
    let left = parseAnd()
    if (!left) return null
    while (peek()?.kind === "or") {
      eat()
      const right = parseAnd()
      if (!right) break
      left = { k: "or", l: left, r: right }
    }
    return left
  }
  const parseAnd = (): BAst | null => {
    let left = parsePrimary()
    if (!left) return null
    while (true) {
      const n = peek()
      if (!n || n.kind === "or" || n.kind === "rp") break
      if (n.kind === "and") eat()
      const right = parsePrimary()
      if (!right) break
      left = { k: "and", l: left, r: right }
    }
    return left
  }
  const parsePrimary = (): BAst | null => {
    const n = peek()
    if (!n) return null
    if (n.kind === "lp") {
      eat()
      const inner = parseOr()
      eat("rp")
      return inner
    }
    if (n.kind === "term") {
      eat()
      return { k: "term", v: n.v, exact: n.exact }
    }
    eat()
    return parsePrimary()
  }

  const ast = parseOr()
  if (!ast) return { clauses: [], explicit }
  const dnf = astToDnf(ast)
    .map(dedupeTerms)
    .filter((cl) => cl.length)
  return { clauses: dnf.map((terms) => ({ terms })), explicit }
}

export function queryTerms(q: BoolQuery): string[] {
  return [...new Set(q.clauses.flatMap((c) => c.terms.map((t) => t.v)))]
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function termInHay(hay: string, t: BoolTerm): boolean {
  if (!t.v) return true
  if (!t.exact) return hay.includes(t.v)
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(t.v)}(?![\\p{L}\\p{N}_])`, "iu")
  return re.test(hay)
}

export function haystackOf(d: { title?: string; content?: string; tags?: string[] }): string {
  return `${d.title || ""} ${d.content || ""} ${(d.tags || []).join(" ")}`.toLowerCase()
}

export function hayMatchesQuery(hay: string, raw: string, defaultOp: BoolOp = "and"): boolean {
  const q = String(raw || "").trim()
  if (!q) return true
  const parsed = parseBooleanQuery(q, defaultOp)
  if (!parsed.clauses.length) return false
  const h = hay.toLowerCase()
  return parsed.clauses.some((cl) => cl.terms.every((t) => termInHay(h, t)))
}

export function fieldsMatchQuery(fields: Array<string | undefined | null>, raw: string, defaultOp: BoolOp = "and"): boolean {
  return hayMatchesQuery(fields.map((f) => String(f || "")).join(" \n "), raw, defaultOp)
}

export function docMatchesBool(d: { title?: string; content?: string; tags?: string[] }, q: BoolQuery): boolean {
  if (!q.clauses.length) return false
  const hay = haystackOf(d)
  return q.clauses.some((cl) => cl.terms.every((t) => termInHay(hay, t)))
}

export function intersectIds(lists: string[][]): string[] {
  if (!lists.length) return []
  if (lists.length === 1) return [...new Set(lists[0])]
  const sets = lists.map((l) => new Set(l))
  return [...sets[0]].filter((id) => sets.every((s) => s.has(id)))
}

export function unionIds(lists: string[][]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const l of lists) {
    for (const id of l) {
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

export type FieldFilter = { field: string; value: string }

function isQuoteChar(c: string): boolean {
  return c === '"' || c === "\u201c" || c === "\u201d" || c === "\u00ab" || c === "\u00bb"
}

function closingQuote(open: string): string {
  if (open === "\u201c") return "\u201d"
  if (open === "\u00ab" || open === "\u00bb") return "\u00bb"
  return open
}

function readFieldFilter(s: string, i: number): { filter: FieldFilter; end: number } | null {
  let j = i
  if (!/[A-Za-z_]/.test(s[j] || "")) return null
  while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++
  if (j === i || s[j] !== "=") return null
  const field = s.slice(i, j).toLowerCase()
  j++
  if (j < s.length && isQuoteChar(s[j])) {
    const close = closingQuote(s[j])
    j++
    let k = j
    while (k < s.length && s[k] !== close && s[k] !== '"') k++
    return { filter: { field, value: s.slice(j, k) }, end: k < s.length ? k + 1 : k }
  }
  let k = j
  while (k < s.length && !/\s/.test(s[k]) && s[k] !== "(" && s[k] !== ")" && s[k] !== "&" && s[k] !== "|") k++
  if (k === j) return null
  return { filter: { field, value: s.slice(j, k) }, end: k }
}

function eatTrailingConnector(out: string): { text: string; ate: boolean } {
  const m = out.match(/^(.*\S)?\s+(?:AND|OR|&&|\|\|)\s*$/)
  if (m) return { text: m[1] ? m[1] + " " : "", ate: true }
  const sym = out.match(/^(.*\S)?\s*[&|]+\s*$/)
  if (sym && /[&|]/.test(out.slice((sym[1] || "").length))) return { text: sym[1] ? sym[1] + " " : "", ate: true }
  return { text: out, ate: false }
}

function skipFollowingConnector(s: string, i: number): number {
  const m = s.slice(i).match(/^\s+(?:AND|OR|&&|\|\|)\b\s*|^\s*[&|]+\s*/)
  return m ? i + m[0].length : i
}

// Field filters are global constraints, not search words.
// `democracy of the dead AND author=belloc` keeps the phrase and the author filter.
export function splitFieldFilters(raw: string): { text: string; filters: FieldFilter[] } {
  const s = String(raw || "")
  const filters: FieldFilter[] = []
  let out = ""
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (isQuoteChar(c)) {
      const close = closingQuote(c)
      let j = i + 1
      while (j < s.length && s[j] !== close && s[j] !== '"') j++
      out += s.slice(i, j < s.length ? j + 1 : j)
      i = j < s.length ? j + 1 : j
      continue
    }
    const atToken = i === 0 || /[\s()&|]/.test(s[i - 1])
    if (atToken) {
      const found = readFieldFilter(s, i)
      if (found) {
        filters.push(found.filter)
        const eaten = eatTrailingConnector(out)
        out = eaten.text
        i = found.end
        if (!eaten.ate) i = skipFollowingConnector(s, i)
        continue
      }
    }
    out += c
    i++
  }
  return { text: out.replace(/\s+/g, " ").trim(), filters }
}

export function normKey(s: string): string {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[_-]+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function authorKeys(d: { slug: string; tags?: string[] }, authorName: string): string[] {
  const keys: string[] = []
  for (const t of d.tags || []) {
    if (t.toLowerCase().startsWith("author/")) keys.push(normKey(t.slice("author/".length)))
  }
  const seg = String(d.slug || "").split("#")[0].split("/")
  if (seg[0] === "testi" && seg[1]) keys.push(normKey(seg[1]))
  if (authorName) keys.push(normKey(authorName))
  return keys
}

function keyHas(keys: string[], value: string): boolean {
  const v = normKey(value)
  if (!v) return true
  const need = v.split(" ")
  return keys.some((k) => {
    if (k === v) return true
    const have = k.split(" ")
    return need.every((t) => have.includes(t))
  })
}

function tagMatches(tags: string[], value: string): boolean {
  const v = value.toLowerCase().replace(/^#/, "")
  const nv = normKey(v)
  return tags.some((t) => {
    const tl = t.toLowerCase()
    if (tl === v || tl.endsWith("/" + v)) return true
    const last = tl.split("/").pop() || ""
    return normKey(last) === nv || normKey(tl) === nv
  })
}

export function matchesFieldFilters(
  d: { slug: string; tags?: string[] },
  filters: FieldFilter[],
  authorName = "",
): boolean {
  if (!filters.length) return true
  const tags = d.tags || []
  return filters.every((f) => {
    if (f.field === "author") return keyHas(authorKeys(d, authorName), f.value)
    if (f.field === "tag") return tagMatches(tags, f.value)
    const want = normKey(`${f.field} ${f.value}`)
    return tags.some((t) => normKey(t.replace(/\//g, " ")) === want || t.toLowerCase() === `${f.field}/${f.value}`.toLowerCase())
  })
}

const RANK_STOP = new Set(
  (
    "the a an and or but if then of to in on at by for with from as is are was were be been being this that these those it its he she we they them his her their our your my me him us not no nor so too very can will would should could may might must do does did have has had " +
    "il lo la i gli le un uno una di a da in con su per tra fra del dello della dei degli delle al allo alla ai agli alle dal dalla nel nella sul sulla e ed o che chi cui non si ci vi mi ti " +
    "sono era essere stato come anche piu più ma se"
  ).split(/\s+/),
)

export function normSearchText(s: string): string {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
}

export function searchContentWords(phrase: string): string[] {
  const toks = normSearchText(phrase).split(" ").filter(Boolean)
  const kept = toks.filter((w) => w.length >= 3 && !RANK_STOP.has(w))
  return kept.length ? kept : toks
}

function paddedText(s: string): string {
  const n = normSearchText(s)
  return n ? " " + n + " " : " "
}

export type RankItem = {
  id: string
  slug: string
  title: string
  content: string
  tags?: string[]
  body?: string
  ordered?: boolean
}

export type RankLabel = "phrase" | "words" | "partial" | "filter"

export type Ranked<T> = {
  item: T
  rank: number
  label: RankLabel
  tier: number
  score: number
}

function clauseTermHits(ordered: string, all: string, t: BoolTerm): boolean {
  const phrase = normSearchText(t.v)
  if (!phrase) return true
  if (t.exact) return ordered.includes(" " + phrase + " ")
  const words = searchContentWords(phrase)
  const need = words.length ? words : phrase.split(" ").filter(Boolean)
  return need.every((w) => all.includes(" " + w + " "))
}

export function queryNeedsChapters(raw: string): boolean {
  const text = splitFieldFilters(String(raw || "")).text
  if (!text.trim()) return false
  const parsed = parseBooleanQuery(text, "and")
  if (parsed.explicit) return true
  if (/["“”«»]/.test(text)) return true
  return searchContentWords(text).length >= 2
}

// Exact phrase, then every exact word, then a partial. A short atom comes before the
// work it belongs to; if the atom already matched at least as well, the work shell drops.
export function rankSearchHits<T extends RankItem>(
  items: T[],
  queryText: string,
  opts?: { requireAll?: boolean; dropBelowPhrase?: boolean },
): Ranked<T>[] {
  const parsed = parseBooleanQuery(queryText, "and")
  const booleanQuery = parsed.explicit || parsed.clauses.some((c) => c.terms.some((t) => t.exact))
  const phrase = booleanQuery ? "" : normSearchText(String(queryText || "").replace(/[«»"“”]/g, " "))
  const phraseWords = phrase ? phrase.split(" ").filter(Boolean) : []
  const words = searchContentWords(queryText)
  const requireAll = opts?.requireAll ?? words.length >= 2
  const hasPhrase = phraseWords.length >= 2
  const phrasePad = hasPhrase ? " " + phrase + " " : ""

  type Scored = { item: T; tier: number; titleHits: number; length: number; known: boolean }
  const scored: Scored[] = []
  for (const item of items) {
    const title = paddedText(item.title)
    const content = paddedText(item.content)
    const tags = paddedText((item.tags || []).join(" "))
    const bodyRaw = item.body || ""
    const body = item.ordered && bodyRaw ? paddedText(bodyRaw) : ""
    const all = title + content + tags + (bodyRaw ? paddedText(bodyRaw) : "")
    const ordered = title + content + (body || "")
    let tier = 0
    let titleHits = 0
    if (booleanQuery) {
      let best = 0
      for (const cl of parsed.clauses) {
        if (!cl.terms.length) continue
        if (!cl.terms.every((t) => clauseTermHits(ordered, all, t))) continue
        const exactPhrase = cl.terms.some((t) => t.exact && normSearchText(t.v).split(" ").filter(Boolean).length >= 2 && ordered.includes(" " + normSearchText(t.v) + " "))
        const clTier = exactPhrase ? 3 : 2
        if (clTier > best) {
          best = clTier
          titleHits = searchContentWords(cl.terms.map((t) => t.v).join(" ")).filter((w) => title.includes(" " + w + " ")).length
        }
      }
      if (!best) continue
      tier = best
    } else {
      const phraseHit =
        !!phrasePad &&
        (title.includes(phrasePad) || content.includes(phrasePad) || (!!body && body.includes(phrasePad)))
      const hits = words.filter((w) => all.includes(" " + w + " ")).length
      const allWords = words.length > 0 && hits === words.length
      if (!words.length && !hasPhrase) tier = 0
      else if (phraseHit) tier = 3
      else if (allWords) tier = 2
      else if (hits > 0 && !requireAll) tier = 1
      else continue
      titleHits = words.filter((w) => title.includes(" " + w + " ")).length
    }
    const length = Math.max(1, (item.ordered && bodyRaw ? bodyRaw.length : item.content.length) || 1)
    scored.push({ item, tier, titleHits, length, known: !!(item.ordered && bodyRaw) })
  }

  let pool = scored
  if (opts?.dropBelowPhrase && parsed.clauses.length <= 1 && pool.some((x) => x.tier >= 3)) {
    pool = pool.filter((x) => x.tier >= 3 || !x.known)
  }

  const bestAtom = new Map<string, number>()
  for (const x of pool) {
    if (!x.item.slug.includes("#")) continue
    const base = x.item.slug.split("#")[0]
    bestAtom.set(base, Math.max(bestAtom.get(base) ?? -1, x.tier))
  }
  const kept = pool.filter((x) => {
    if (x.item.slug.includes("#")) return true
    const atomTier = bestAtom.get(x.item.slug)
    return atomTier === undefined || atomTier < x.tier
  })

  kept.sort(
    (a, b) =>
      b.tier - a.tier ||
      Number(b.item.slug.includes("#")) - Number(a.item.slug.includes("#")) ||
      (a.item.slug.includes("#") && b.item.slug.includes("#") ? a.length - b.length : 0) ||
      b.titleHits - a.titleHits ||
      a.item.slug.localeCompare(b.item.slug),
  )

  return kept.map((x, i) => ({
    item: x.item,
    rank: i + 1,
    label: (x.tier >= 3 ? "phrase" : x.tier === 2 ? "words" : x.tier === 1 ? "partial" : "filter") as RankLabel,
    tier: x.tier,
    score:
      x.tier * 1000 +
      (x.item.slug.includes("#") ? 100 : 0) +
      x.titleHits * 10 +
      Math.max(0, 40 - Math.floor(x.length / 500)),
  }))
}
