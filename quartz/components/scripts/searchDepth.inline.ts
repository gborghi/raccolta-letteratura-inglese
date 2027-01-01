// Tiered depth search — replaces the core FlexSearch top-bar search with an in-repo
// component whose depth SLIDER progressively loads shard tiers (search-t{0..3}.json):
//   0 Fast     works + concepts, top-30 terms          (default, instant)
//   1 Standard works, top-150 terms                    (better recall)
//   2 Deep     + ~19k per-atom entries                 (search inside chapters)
//   3 Max      full terms + 700-char snippets + fuzzy  (MiniSearch typo tolerance)
//   4 Semantic EmbeddingGemma 2 in the browser over precomputed embeddings (desktop only,
//              see semantic.ts) — atoms, pages and single Shakespeare lines
// Each tier's `content` is a superset of the shallower one, so deepening = replace doc
// content by slug + add new atom slugs (see searchDepth.ts mergeTier). Mobile clamps ≤1.
// Shipped globally via componentResources (see that emitter). The community search
// plugin is disabled in quartz.config.yaml.
import FlexSearch from "flexsearch"
import MiniSearch from "minisearch"
import {
  Doc,
  Entry,
  mergeTier,
  clampStop,
  STOP_LABELS,
  stopHint,
  authorForDoc,
  parseBooleanQuery,
  docMatchesBool,
  intersectIds,
  unionIds,
  splitFieldFilters,
  matchesFieldFilters,
  rankSearchHits,
  searchContentWords,
  type BoolOp,
} from "./searchDepth"
import { semanticSupported, ensureSemantic, semanticSearch, semanticNeighbors, semanticDevice, type SemHit } from "./semantic"

// Paginated results: show up to RESULTS_PER_PAGE on screen, with prev/next controls.
// FlexSearch's built-in order for a common term returns whatever it resolves first — with
// ~19k atoms and a term like "disgrace" in ~190 of them, the late-indexed entries (all of
// Shakespeare sorts last) never made the old 8-result cut, so e.g. Sonnet 29 was invisible.
// A big pool + relevance re-rank fixes recall without depending on insertion order.
const CANDIDATE_LIMIT = 250
// Building a deeper index means adding up to ~18k docs to a FRESH FlexSearch index (see
// setDepth). Do it in batches with a yield between them so the build never blocks the tab.
const BUILD_CHUNK = 400
const RESULTS_PER_PAGE = 20
type RankView = { rank: number; label: string }
const rankView = new Map<string, RankView>()

function collapseRanked(ranked: { item: Doc; label: string }[], filterField = ""): Doc[] {
  const out: Doc[] = []
  const usedSection = new Set<string>()
  const labels = new Map<string, string>()
  for (const r of ranked) {
    const k = sectionKey(r.item.slug)
    if (usedSection.has(k)) continue
    usedSection.add(k)
    out.push(r.item)
    labels.set(r.item.id, r.label === "filter" && filterField ? filterField : r.label)
  }
  rankView.clear()
  out.forEach((d, i) => rankView.set(d.id, { rank: i + 1, label: labels.get(d.id) || "words" }))
  return out
}

function requireAllWords(parsed: ReturnType<typeof parseBooleanQuery>, text: string): boolean {
  if (!text.trim()) return false
  return parsed.explicit ? parsed.clauses.length <= 1 : searchContentWords(text).length >= 2
}

const store = new Map<string, Doc>() // every doc ever fetched, accumulated across tiers
let index: any = null // the ACTIVE FlexSearch index that search() queries
let fuzzy: MiniSearch | null = null // ACTIVE MiniSearch (Max tier only), else null
let activeStop = -1 // tier the active index currently represents
let fetchedStop = -1 // highest tier whose shard file is merged into `store`
let building = false // a background (re)build is in flight
let queuedStop: number | null = null // newest target requested while a build was running

// Yield to the event loop so the browser can paint / handle input between heavy batches.
function yieldToUI(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0))
}

function basePath(): string {
  return document.body.dataset.basepath ?? ""
}
function isMobile(): boolean {
  return matchMedia("(max-width: 800px)").matches || matchMedia("(pointer: coarse)").matches
}
function newIndex(): any {
  return new (FlexSearch as any).Document({
    document: { id: "id", index: ["title", "content", "tags"], store: false },
    tokenize: "forward",
  })
}

async function fetchJson(file: string): Promise<any> {
  try {
    const r = await fetch(`${basePath()}/static/${file}`)
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}

// Merge one shard file into `store` ONLY (no indexing here — the index is (re)built
// separately in setDepth). Handles the t2/t3 {buckets:[…]} manifests by fetching each bucket.
async function mergeFile(file: string): Promise<void> {
  const j = await fetchJson(file)
  if (!j) return
  if (Array.isArray(j.buckets)) {
    for (const b of j.buckets) await mergeFile(b)
    return
  }
  mergeTier(store, (j.entries ?? []) as Entry[])
}

// The shard file for each tier.
function stopFile(s: number): string {
  return ["search-t0.json", "search-t1.json", "search-t2.json", "search-t3.json"][s]
}

// Docs that belong in a tier's index: 0-1 are works only (no "#"); 2-3 add the per-atom
// entries. (Content in `store` is always the deepest fetched, which only helps recall — the
// tier really governs WHICH docs are searchable.)
function docsForStop(target: number): Doc[] {
  const all = [...store.values()]
  return target >= 2 ? all : all.filter((d) => !d.id.includes("#"))
}

// Build a FRESH FlexSearch index for `target` off the accumulated store, yielding between
// batches. Returns the new index WITHOUT touching the active one.
async function buildIndex(target: number): Promise<any> {
  const idx = newIndex()
  let i = 0
  for (const d of docsForStop(target)) {
    idx.add({ id: d.id, title: d.title, content: d.content, tags: (d.tags || []).join(" ") })
    if (++i % BUILD_CHUNK === 0) await yieldToUI()
  }
  return idx
}

// Build a fresh MiniSearch fuzzy index (Max tier). addAllAsync chunks + yields.
async function buildFuzzy(target: number): Promise<MiniSearch> {
  const fz = new MiniSearch({
    fields: ["title", "content", "tags"],
    storeFields: [],
    searchOptions: { fuzzy: 0.2, prefix: true, boost: { title: 3, tags: 2 } },
  })
  await fz.addAllAsync(
    docsForStop(target).map((d) => ({
      id: d.id,
      title: d.title,
      content: d.content,
      tags: (d.tags || []).join(" "),
    })),
  )
  return fz
}

// Switch the search depth to `target`, DOUBLE-BUFFERED: the current index keeps answering
// queries the entire time; the new index (+ fuzzy at Max) is fetched and built entirely in
// the background and only hot-swapped in — dropping the old ones for GC — once it's ready.
// So moving the slider never freezes search; it just keeps working on the old index until
// the new one goes live, then keeps working on the new one. `onSwap` refreshes the results
// after a swap. Overlapping requests coalesce to the latest target.
async function setDepth(target: number, onSwap?: () => void): Promise<void> {
  if (target === activeStop) return
  if (building) {
    queuedStop = target
    return
  }
  building = true
  try {
    // 1. Ensure `store` holds every tier up to the target (network-bound, cheap CPU).
    for (let s = fetchedStop + 1; s <= target; s++) {
      await mergeFile(stopFile(s))
      fetchedStop = s
    }
    await ensureWords()
    if (target >= 2) await ensureFull()
    // 2. Build the new index (+ fuzzy at Max) in the background — old index still serving.
    const nextIndex = await buildIndex(target)
    const nextFuzzy = target >= 3 ? await buildFuzzy(target) : null
    // 3. Hot-swap. The old index/fuzzy are now unreferenced and get collected.
    index = nextIndex
    fuzzy = nextFuzzy
    activeStop = target
    document.dispatchEvent(new CustomEvent("searchdepth-loaded", { detail: { stop: activeStop } }))
    onSwap?.()
  } finally {
    building = false
    // A newer target arrived mid-build → chase it now.
    if (queuedStop !== null && queuedStop !== activeStop) {
      const q = queuedStop
      queuedStop = null
      void setDepth(q, onSwap)
    } else {
      queuedStop = null
    }
  }
}

// Collapse the multi-part splits of ONE section ("chapter_04…--part_01..07") to a single
// result, so a query doesn't waste the whole page on near-identical fragments of the same
// chapter. Distinct chapters and distinct sonnets (no "--part" suffix) stay separate.
function sectionKey(slug: string): string {
  return slug.replace(/--part_\d+$/, "")
}

function idsForTerm(term: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  if (index) {
    for (const group of index.search(term, { limit: CANDIDATE_LIMIT, enrich: false }) as any[]) {
      for (const id of group.result ?? group) push(id)
    }
  }
  if (fuzzy) {
    for (const r of (fuzzy.search(term, { prefix: true }) as any[]).slice(0, CANDIDATE_LIMIT)) {
      push(r.id as string)
    }
  }
  return out
}


// Full-text supplement (scripts/build-fulltext-search.mjs).
// The tier shards only hold a snippet + top TF-IDF terms of the first 2000 chars of
// each atom, so phrases later in a chapter and the Italian translation were missing.
// Fast/Standard (and mobile) load the per-work vocabulary; Deep/Max also load the
// full normalised text of every atom (English + Italian).
const workWords = new Map<string, string>()
const fullText = new Map<string, string>()
let aliasMap: Record<string, string> = {}
let authorMap: Record<string, string> = {}
let wordsLoaded = false
let fullLoaded = false

const STOP = new Set(
  (
    "the a an and or but if then of to in on at by for with from as is are was were be been being this that these those it its he she we they them his her their our your my me him us not no nor so too very can will would should could may might must do does did have has had " +
    "il lo la i gli le un uno una di a da in con su per tra fra del dello della dei degli delle al allo alla ai agli alle dal dalla nel nella sul sulla e ed o che chi cui non si ci vi mi ti " +
    "sono era essere stato come anche piu più ma se"
  ).split(/\s+/),
)

function normText(s: string): string {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
}

function contentWords(phrase: string): string[] {
  const toks = normText(phrase).split(" ").filter(Boolean)
  const kept = toks.filter((w) => w.length >= 3 && !STOP.has(w))
  return kept.length ? kept : toks
}

function hasWord(hay: string, w: string): boolean {
  // whole-word match on normalised text (spaces around)
  return (" " + hay + " ").includes(" " + w + " ")
}

async function loadBuckets(manifest: string, into: Map<string, string>): Promise<void> {
  const m = await fetchJson(manifest)
  if (!m || !Array.isArray(m.buckets)) return
  for (const b of m.buckets) {
    const j = await fetchJson(b)
    if (!j) continue
    for (const k of Object.keys(j)) into.set(k, j[k])
  }
}

async function ensureWords(): Promise<void> {
  if (wordsLoaded) return
  wordsLoaded = true
  const [alias, authors] = await Promise.all([
    fetchJson("search-alias.json"),
    fetchJson("search-authors.json"),
    loadBuckets("search-words.json", workWords),
  ])
  if (alias) aliasMap = alias
  if (authors) authorMap = authors
}

async function ensureFull(): Promise<void> {
  if (fullLoaded) return
  fullLoaded = true
  await loadBuckets("search-full.json", fullText)
}

function workKey(slug: string): string {
  const base = slug.split("#")[0]
  return aliasMap[base] || base
}

function authorOf(d: Doc): string {
  const a = authorForDoc(d)
  if (a) return a
  const slug = d.slug
  return authorMap[slug] || authorMap[slug.split("#")[0]] || authorMap[workKey(slug)] || ""
}

// Text used for matching a doc beyond the shard snippet: full atom text at Deep/Max,
// otherwise the vocabulary of the whole work.
function extraOf(d: Doc): { text: string; ordered: boolean } {
  if (activeStop >= 2 && fullText.size) {
    const ft = fullText.get(d.slug)
    if (ft) return { text: ft, ordered: true }
    if (!d.slug.includes("#")) {
      // work-level doc at a deep tier: join its atoms' full text is expensive;
      // the vocabulary of the work is enough for word queries, atoms carry phrases.
      const w = workWords.get(workKey(d.slug))
      if (w) return { text: w, ordered: false }
    }
  }
  const w = workWords.get(workKey(d.slug))
  return { text: w || "", ordered: false }
}

function searchLegacy(q: string, defaultOp: BoolOp = "or"): Doc[] {
  const split = splitFieldFilters(q)
  const parsed = parseBooleanQuery(split.text, defaultOp)
  if (!index || (!parsed.clauses.length && !split.filters.length)) return []
  const pool = parsed.clauses.length
    ? unionIds(parsed.clauses.map((cl) => intersectIds(cl.terms.map((t) => idsForTerm(t.v)))))
    : [...store.keys()]
  const cands = pool
    .map((id) => store.get(id))
    .filter((d): d is Doc => !!d)
    .filter((d) => !split.filters.length || matchesFieldFilters(d, split.filters, authorOf(d)))
    .filter((d) => !parsed.clauses.length || docMatchesBool(d, parsed))
    .map((d) => ({ ...d, body: d.content, ordered: false }))
  return collapseRanked(
    rankSearchHits(cands, split.text, { requireAll: requireAllWords(parsed, split.text) }),
    split.filters[0]?.field || "",
  )
}


function search(q: string, defaultOp: BoolOp = "or"): Doc[] {
  if (!workWords.size && !fullText.size) return searchLegacy(q, defaultOp)
  const split = splitFieldFilters(q)
  const parsed = parseBooleanQuery(split.text, defaultOp)
  if (!parsed.clauses.length && !split.filters.length) return []
  const docs = docsForStop(Math.max(activeStop, 0))
  const cands: Array<Doc & { body: string; ordered: boolean }> = []
  const rawTerms = parsed.clauses.flatMap((c) => c.terms)
  const quoted = rawTerms.filter((t) => t.exact)
  const filterOnly = !split.text.trim()

  for (const d of docs) {
    if (split.filters.length && !matchesFieldFilters(d, split.filters, authorOf(d))) continue
    const extra = extraOf(d)
    if (filterOnly) {
      cands.push({ ...d, body: extra.text, ordered: extra.ordered })
      continue
    }
    const hay = normText(`${d.title || ""} ${d.content || ""} ${(d.tags || []).join(" ")}`) + " " + extra.text
    const padded = " " + hay + " "

    const termOk = (term: { v: string; exact: boolean }): boolean => {
      const phrase = normText(term.v)
      if (!phrase) return true
      if (term.exact) {
        if (extra.ordered || phrase.split(" ").length === 1) return padded.includes(" " + phrase + " ")
        return contentWords(phrase).every((w) => hasWord(hay, w))
      }
      const words = contentWords(phrase)
      return words.some((w) => hasWord(hay, w) || hay.includes(w))
    }

    let ok = false
    if (parsed.explicit || quoted.length) {
      ok = parsed.clauses.some((cl) => cl.terms.every((term) => termOk(term)))
      if (quoted.length && !extra.ordered) {
        if (activeStop >= 2 && fullText.size) ok = quoted.every((term) => padded.includes(" " + normText(term.v) + " "))
        else ok = quoted.every((term) => contentWords(term.v).every((w) => hasWord(hay, w)))
      } else if (quoted.length && extra.ordered) {
        ok = quoted.every((term) => padded.includes(" " + normText(term.v) + " "))
      }
    } else {
      const words = contentWords(rawTerms.map((t) => t.v).join(" "))
      if (!words.length) continue
      const hits = words.filter((w) => hasWord(hay, w)).length
      ok = words.length >= 2 || defaultOp === "and" ? hits === words.length : hits > 0
    }
    if (!ok) continue
    cands.push({ ...d, body: extra.text, ordered: extra.ordered })
  }
  return collapseRanked(
    rankSearchHits(cands, split.text, { requireAll: requireAllWords(parsed, split.text) }),
    split.filters[0]?.field || "",
  )
}


// Ordered text for tiers that only ship a vocabulary (Fast, Standard, phones).
// Per-work files are fetched only for the works already matched by content words.
const workTexts = new Map<string, string>()
let pageTexts: Record<string, string> = {}
let pageTextsLoaded = false

async function loadPageTexts(): Promise<void> {
  if (pageTextsLoaded) return
  pageTextsLoaded = true
  const j = await fetchJson("search-pages.json")
  if (j && typeof j === "object") pageTexts = j
}

async function loadWorkText(work: string): Promise<string> {
  if (workTexts.has(work)) return workTexts.get(work) || ""
  try {
    const r = await fetch(`${basePath()}/static/wt/${work.split("/").join("__")}.txt`)
    const txt = r.ok ? await r.text() : ""
    workTexts.set(work, txt)
    return txt
  } catch {
    workTexts.set(work, "")
    return ""
  }
}

function phraseOf(q: string): string {
  return normText(q.replace(/[«»"“”]/g, " "))
}

function orderedTextOf(d: Doc): string {
  if (fullText.size) {
    const ft = fullText.get(d.slug)
    if (ft) return ft
    if (!d.slug.includes("#")) {
      const wk = workKey(d.slug)
      const joined = workTexts.get(wk)
      if (joined) return joined
      // deep tier: join atom texts of this work if they were loaded
      let acc = ""
      for (const [k, v] of fullText) {
        if (k === wk || k.startsWith(wk + "#")) acc += " " + v
      }
      if (acc) return acc
    }
  }
  const wk = workKey(d.slug)
  if (workTexts.has(wk)) return workTexts.get(wk) || ""
  return pageTexts[d.slug] || pageTexts[d.slug.split("#")[0]] || ""
}

async function refinePhrase(q: string, hits: Doc[]): Promise<{ item: Doc; label: string }[]> {
  const split = splitFieldFilters(q)
  const phrase = phraseOf(split.text)
  if (!phrase || phrase.split(" ").length < 2 || !hits.length) {
    return hits.map((d) => ({ item: d, label: rankView.get(d.id)?.label || "words" }))
  }
  const quoted = /["“”«»]/.test(split.text)
  const needFetch = !(activeStop >= 2 && fullText.size)
  if (needFetch) {
    await loadPageTexts()
    const works = [...new Set(hits.map((d) => workKey(d.slug)).filter((w) => w.startsWith("testi/")))]
    const queue = works.filter((w) => !workTexts.has(w))
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length) {
        const w = queue.shift()
        if (w) await loadWorkText(w)
      }
    })
    await Promise.all(workers)
  }
  const cands = hits.map((d) => {
    const text = orderedTextOf(d)
    return { ...d, body: text, ordered: !!text }
  })
  return rankSearchHits(cands, split.text, { requireAll: true, dropBelowPhrase: quoted })
}

function hitHref(d: Doc): string {
  return `${basePath()}/${d.slug}`.replace(/([^:])\/\/+/g, "$1/")
}
function esc(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  )
}

function ensureUI(): void {
  if (document.querySelector(".sd-button")) return

  const btn = document.createElement("button")
  btn.className = "sd-button"
  btn.type = "button"
  btn.setAttribute("aria-label", "Search")
  btn.innerHTML = `<span class="sd-button-icon" aria-hidden="true">🔍</span><span class="sd-button-label">Search</span>`
  btn.dataset.persist = "" // survive SPA micromorph (mirrors sidebarToggle)
  const slot = document.querySelector(".flex-component") ?? document.body
  slot.appendChild(btn)

  const modal = document.createElement("div")
  modal.className = "sd-modal"
  modal.dataset.persist = ""
  modal.innerHTML = `
    <div class="sd-inner" role="dialog" aria-modal="true" aria-label="Search">
      <input class="sd-input" type="text" placeholder="Search…  &quot;phrase&quot;  author=belloc  &amp;  |" aria-label="Search" autocomplete="off" />
      <div class="sd-slider-wrap"></div>
      <div class="sd-bool" role="group" aria-label="Match all or any words">
        <button type="button" class="sd-bool-btn active" data-op="or">OR</button>
        <button type="button" class="sd-bool-btn" data-op="and">AND</button>
      </div>
      <div class="sd-results-container"></div>
      <div class="sd-pagination"></div>
    </div>`
  document.body.appendChild(modal)

  const nearModal = document.createElement("div")
  nearModal.className = "sd-near-modal"
  nearModal.dataset.persist = ""
  nearModal.innerHTML = `
    <div class="sd-near-panel" role="dialog" aria-modal="true" aria-label="Semantic neighbours">
      <div class="sd-near-head">
        <strong class="sd-near-title"></strong>
        <button type="button" class="sd-near-close">Close</button>
      </div>
      <div class="sd-near-body"></div>
    </div>`
  document.body.appendChild(nearModal)
  const nearTitle = nearModal.querySelector(".sd-near-title") as HTMLElement
  const nearBody = nearModal.querySelector(".sd-near-body") as HTMLElement
  const closeNear = () => nearModal.classList.remove("active")
  nearModal.querySelector(".sd-near-close")?.addEventListener("click", closeNear)
  nearModal.addEventListener("click", (e) => {
    if (e.target === nearModal) closeNear()
  })
  const openNear = async (id: string, title: string) => {
    nearModal.classList.add("active")
    nearTitle.textContent = title ? `Near ${title}` : "Near this result"
    nearBody.innerHTML = `<p class="sd-sem-err">Loading neighbours…</p>`
    try {
      const hits = await semanticNeighbors(id, 12)
      if (!nearModal.classList.contains("active")) return
      if (!hits.length) {
        nearBody.innerHTML = `<p class="sd-sem-err">No semantic neighbours for this page.</p>`
        return
      }
      nearBody.innerHTML = `<ul class="sd-results">${hits
        .map((h, i) => {
          const author = authorOf({ id: h.id, slug: h.id, title: h.title, content: "", tags: [], links: [] })
          const line = h.kind === 2 ? `<span class="sd-hit-line">${esc(h.speaker)}: “${esc(h.snippet)}${h.snippet.length >= 140 ? "…" : ""}”</span>` : ""
          return `<li class="sd-row"><span class="sd-rank">${i + 1} · ${h.score.toFixed(2)}</span><a class="sd-hit" href="${esc(semHref(h.id))}"><span class="sd-hit-title">${esc(h.title || h.id)}</span>${author ? `<span class="sd-hit-author">by ${esc(author)}</span>` : ""}${line}</a></li>`
        })
        .join("")}</ul>`
    } catch (e) {
      console.error("semantic neighbours", e)
      nearBody.innerHTML = `<p class="sd-sem-err">Semantic index unavailable.</p>`
    }
  }

  const input = modal.querySelector(".sd-input") as HTMLInputElement
  const resultsContainer = modal.querySelector(".sd-results-container") as HTMLElement
  const paginationContainer = modal.querySelector(".sd-pagination") as HTMLElement
  const wrap = modal.querySelector(".sd-slider-wrap") as HTMLElement
  let defaultOp: BoolOp = "or"
  let phraseSeq = 0
  const boolBtns = modal.querySelectorAll(".sd-bool-btn") as NodeListOf<HTMLButtonElement>
  const paintBool = () => {
    const parsed = parseBooleanQuery(input.value, defaultOp)
    const shown: BoolOp = parsed.explicit
      ? parsed.clauses.length > 1
        ? "or"
        : "and"
      : defaultOp
    boolBtns.forEach((b) => b.classList.toggle("active", b.dataset.op === shown))
  }
  boolBtns.forEach((b) => {
    b.addEventListener("click", () => {
      defaultOp = (b.dataset.op as BoolOp) || "or"
      paintBool()
      currentPage = 0
      render()
    })
  })

  // --- depth slider ---
  const SEM_STOP = 4
  const semOk = !isMobile() && semanticSupported()
  const maxStop = isMobile() ? 1 : semOk ? SEM_STOP : 3
  let semMode = false
  let semSeq = 0
  const cur = 0 // ALWAYS start at the slimmest tier on page load (deepen on demand)
  wrap.innerHTML = `
    <input class="sd-slider" type="range" min="0" max="${maxStop}" step="1" value="${cur}" aria-label="Search depth" />
    <span class="sd-slider-label"></span>
    <span class="sd-spin" hidden aria-hidden="true">⏳</span>`
  const slider = wrap.querySelector(".sd-slider") as HTMLInputElement
  const label = wrap.querySelector(".sd-slider-label") as HTMLElement
  const spin = wrap.querySelector(".sd-spin") as HTMLElement
  const paint = () => {
    label.textContent =
      +slider.value === SEM_STOP
        ? `Semantic — by meaning (EmbeddingGemma 2, in your browser)${semanticDevice() ? ` · ${semanticDevice()}` : ""}`
        : `${STOP_LABELS[+slider.value]} — ${stopHint(+slider.value)}`
  }
  paint()

  let currentPage = 0
  let currentHits: Doc[] = []

  const semHref = (id: string) => `${basePath()}/${id}`.replace(/([^:])\/\/+/g, "$1/")
  const renderSemantic = async () => {
    const q = input.value.trim()
    const my = ++semSeq
    if (!q) {
      resultsContainer.innerHTML = ""
      paginationContainer.innerHTML = ""
      return
    }
    let hits: SemHit[] = []
    try {
      spin.hidden = false
      await ensureSemantic((st) => {
        if (st) label.textContent = `Semantic — ${st}`
      })
      paint()
      hits = await semanticSearch(q, 400)
    } catch (e) {
      console.error("semantic search", e)
      resultsContainer.innerHTML = `<p class="sd-sem-err">Semantic search unavailable in this browser.</p>`
      return
    } finally {
      spin.hidden = true
    }
    if (my !== semSeq) return
    // one result per target (a scene keeps its best-matching line)
    const seen = new Set<string>()
    const uniq = hits.filter((h) => (seen.has(h.id) ? false : (seen.add(h.id), true)))
    const totalPages = Math.max(1, Math.ceil(uniq.length / RESULTS_PER_PAGE))
    if (currentPage >= totalPages) currentPage = totalPages - 1
    const start = currentPage * RESULTS_PER_PAGE
    const pageHits = uniq.slice(start, start + RESULTS_PER_PAGE)
    currentHits = uniq as any
    resultsContainer.innerHTML = `<ul class="sd-results" role="listbox">${pageHits
      .map((h, i) => {
        const author = authorOf({ id: h.id, slug: h.id, title: h.title, content: "", tags: [], links: [] })
        const line = h.kind === 2 ? `<span class="sd-hit-line">${esc(h.speaker)}: “${esc(h.snippet)}${h.snippet.length >= 140 ? "…" : ""}”</span>` : ""
        const rank = `${start + i + 1} · ${h.score.toFixed(2)}`
        return `<li class="sd-row" role="option"><span class="sd-rank">${esc(rank)}</span><a class="sd-hit" href="${esc(semHref(h.id))}"><span class="sd-hit-title">${esc(
          h.title || h.id,
        )}</span>${author ? `<span class="sd-hit-author">by ${esc(author)}</span>` : ""}${line}</a><button type="button" class="sd-near" data-id="${esc(h.id)}" data-title="${esc(h.title || h.id)}">near</button></li>`
      })
      .join("")}</ul>`
    paginationContainer.innerHTML = `
      <div class="sd-pagination">
        <span class="sd-pagination-count">Showing ${Math.min(start + 1, uniq.length)}-${Math.min(start + RESULTS_PER_PAGE, uniq.length)} of ${uniq.length} (semantic)</span>
        <div>
          <button class="sd-pag-prev" ${currentPage === 0 ? "disabled" : ""}>Prev</button>
          <button class="sd-pag-next" ${currentPage >= totalPages - 1 ? "disabled" : ""}>Next</button>
        </div>
      </div>`
  }

  const render = () => {
    if (semMode) {
      void renderSemantic()
      return
    }
    currentHits = search(input.value, defaultOp)
    const phraseQ = input.value
    const phraseOp = defaultOp
    const seq = ++phraseSeq
    if (phraseOf(splitFieldFilters(phraseQ).text).split(" ").length >= 2) {
      void refinePhrase(phraseQ, currentHits).then((ranked) => {
        if (seq !== phraseSeq || input.value !== phraseQ || defaultOp !== phraseOp) return
        const field = splitFieldFilters(phraseQ).filters[0]?.field || ""
        currentHits = collapseRanked(ranked, field)
        paintHits()
      })
    }
    paintHits()
  }

  const paintHits = () => {
    const totalPages = Math.max(1, Math.ceil(currentHits.length / RESULTS_PER_PAGE))
    const start = currentPage * RESULTS_PER_PAGE
    const pageHits = currentHits.slice(start, start + RESULTS_PER_PAGE)

    // Render the current page as a standard results list, each hit with its author.
    resultsContainer.innerHTML = `<ul class="sd-results" role="listbox">${pageHits
      .map((d, i) => {
        const author = authorOf(d)
        const view = rankView.get(d.id)
        const rank = view ? `${view.rank} · ${view.label}` : `${start + i + 1}`
        return `<li class="sd-row" role="option"><span class="sd-rank">${esc(rank)}</span><a class="sd-hit" href="${esc(hitHref(d))}"><span class="sd-hit-title">${esc(
          d.title || d.slug,
        )}</span>${author ? `<span class="sd-hit-author">by ${esc(author)}</span>` : ""}</a><button type="button" class="sd-near" data-id="${esc(d.slug)}" data-title="${esc(d.title || d.slug)}">near</button></li>`
      })
      .join("")}</ul>`

    // Render explicit pagination controls.
    const prevDisabled = currentPage === 0
    const nextDisabled = currentPage >= totalPages - 1
    paginationContainer.innerHTML = `
      <div class="sd-pagination">
        <span class="sd-pagination-count">Showing ${Math.min(start + 1, currentHits.length)}-${Math.min(start + RESULTS_PER_PAGE, currentHits.length)} of ${currentHits.length}</span>
        <div>
          <button class="sd-pag-prev" ${prevDisabled ? "disabled" : ""}>Prev</button>
          <button class="sd-pag-next" ${nextDisabled ? "disabled" : ""}>Next</button>
        </div>
      </div>`
  }

  slider.addEventListener("change", () => {
    if (semOk && +slider.value === SEM_STOP) {
      semMode = true
      paint()
      currentPage = 0
      render()
      return
    }
    semMode = false
    const want = clampStop(+slider.value, isMobile())
    slider.value = String(want)
    paint()
    currentPage = 0
    render() // keep search working on the CURRENT index while the new one builds
    if (want !== activeStop) {
      spin.hidden = false // non-blocking indicator; search stays usable during the build
      void setDepth(want, () => {
        spin.hidden = true
        render() // refresh results once the new index is live
      })
    }
  })

  // Pagination controls
  paginationContainer.addEventListener("click", (e) => {
    const target = e.target as HTMLElement
    if (target.matches(".sd-pag-prev") && currentPage > 0) {
      currentPage--
      render()
    } else if (
      target.matches(".sd-pag-next") &&
      currentPage < Math.ceil(currentHits.length / RESULTS_PER_PAGE) - 1
    ) {
      currentPage++
      render()
    }
  })

  let t: number | undefined
  input.addEventListener("input", () => {
    clearTimeout(t)
    currentPage = 0
    paintBool()
    t = window.setTimeout(render, semMode ? 350 : 90)
  })

  const open = () => {
    modal.classList.add("active")
    document.documentElement.style.overflow = "hidden"
    currentPage = 0
    input.focus() // never blocks: the slimmest index is built in the background at init
  }

  // Kick off the slimmest index in the background so search is ready without deep-loading.
  if (activeStop < 0 && !building) void setDepth(0, render)
  const close = () => {
    modal.classList.remove("active")
    document.documentElement.style.overflow = ""
    closeNear()
  }
  nearBody.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("a")) close()
  })

  btn.addEventListener("click", open)
  modal.addEventListener("click", (e) => {
    if (e.target === modal) close()
  })
  resultsContainer.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest(".sd-near") as HTMLElement | null
    if (btn) {
      e.preventDefault()
      e.stopPropagation()
      void openNear(btn.dataset.id || "", btn.dataset.title || "")
      return
    }
    close()
  })
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (nearModal.classList.contains("active")) {
        closeNear()
        return
      }
      close()
    }
    if (
      e.key === "/" &&
      !modal.classList.contains("active") &&
      (document.activeElement === document.body || document.activeElement === null)
    ) {
      e.preventDefault()
      open()
    }
  })
}

function init(): void {
  ensureUI()
  // Belt-and-suspenders: if SPA micromorph dropped the persisted button, re-append.
  if (!document.querySelector(".sd-button")) ensureUI()
}

document.addEventListener("nav", init)
init()
