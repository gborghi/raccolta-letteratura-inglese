import { semanticNeighbors } from "./semantic"

// Reading-page SPA router.
//
// When preprocess runs with SPA=1 it emits ONE page per work: every atom's body is
// concatenated behind an inline `<span class="atom-split" data-atom data-title
// data-chapter data-kind>` marker (and each atom's optional Italian body behind the
// existing `<span class="qlang-split" data-lang="it">` marker). Quartz renders the
// whole page normally — wikilinks, prose, popovers, translations — so the full text
// is in the HTML (SEO-safe). This script then:
//   1. partitions the rendered article DOM at the markers into per-atom node groups
//      (same DOM-slicing trick the qlang toggle uses), splitting each into EN/IT;
//   2. detaches them and shows ONE atom at a time inside a reading pane, so the live
//      DOM stays small even for a 400-atom novel (render-on-demand);
//   3. deep-links each atom at `#atomId` (history + back/forward + arrow keys);
//   4. builds a chapter/part table of contents and prev/next;
//   5. offers a single work-level EN/IT toggle that governs every atom.
//
// Mounted only on pages that carry a `<div class="atom-reader">` placeholder.

interface Atom {
  id: string
  title: string
  chapter: string
  kind: string
  tags: string[]
  en: Node[]
  it: Node[]
}

const LANG_KEY = "eng-reader-lang"

// The set of work-shard keys that actually have chapter-related data, loaded once from
// static/chapter_related/_index.json (emitted by preprocess). Gating shard fetches on
// this avoids a 404 on every reading page that has no shard (the large majority).
let relatedIndexPromise: Promise<Set<string>> | null = null
function relatedIndex(bp: string): Promise<Set<string>> {
  if (!relatedIndexPromise) {
    relatedIndexPromise = fetch(`${bp}/static/chapter_related/_index.json`)
      .then((r) => (r.ok ? (r.json() as Promise<string[]>) : []))
      .then((a) => new Set(a))
      .catch(() => new Set<string>())
  }
  return relatedIndexPromise
}

// A marker (`.atom-split` / `.qlang-split`) is emitted as an inline <span>; the
// markdown renderer wraps a lone inline element in a <p>, so the marker is usually
// NOT a direct child of the article — it sits inside a <p> that contains nothing
// else. Detect both shapes: the bare marker element, or a wrapper whose only element
// child is a marker and which carries no text of its own.
function markerOf(el: HTMLElement): HTMLElement | null {
  if (el.classList && (el.classList.contains("atom-split") || el.classList.contains("qlang-split")))
    return el
  if (el.childElementCount === 1 && !(el.textContent || "").trim()) {
    const c = el.firstElementChild as HTMLElement | null
    if (
      c &&
      c.classList &&
      (c.classList.contains("atom-split") || c.classList.contains("qlang-split"))
    )
      return c
  }
  return null
}

function partition(
  container: HTMLElement,
  mount: HTMLElement,
): { atoms: Atom[]; markerNodes: Node[] } {
  const atoms: Atom[] = []
  const markerNodes: Node[] = [] // the top-level nodes (bare marker or its wrapping <p>) to detach
  let cur: Atom | null = null
  let lang: "en" | "it" = "en"
  for (const node of Array.from(container.childNodes)) {
    if (node === mount) continue
    if (node.nodeType === Node.ELEMENT_NODE) {
      const marker = markerOf(node as HTMLElement)
      if (marker) {
        markerNodes.push(node)
        if (marker.classList.contains("atom-split")) {
          cur = {
            id: marker.dataset.atom || `atom-${atoms.length}`,
            title: marker.dataset.title || "",
            chapter: marker.dataset.chapter || "",
            kind: marker.dataset.kind || "",
            tags: (marker.dataset.tags || "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            en: [],
            it: [],
          }
          atoms.push(cur)
          lang = "en"
        } else {
          lang = "it"
        }
        continue
      }
    }
    if (cur) (lang === "en" ? cur.en : cur.it).push(node)
  }
  return { atoms, markerNodes }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  html?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (html != null) e.innerHTML = html
  return e
}

// The emitted title is the full "Work — Chapter (part N)"; crumb/TOC only want the
// chapter/part portion (the work title is already in the page header + breadcrumb).
function chapterOf(t: string): string {
  return t.replace(/^.*—\s*/, "")
}
// TOC leaf under a chapter group: strip the repeated chapter name so a part reads
// just "Part 3" instead of "II The Maniac (part 3)".
// KG aggregator axis -> /cerca facet key (must match the FACET.key values in
// cerca.inline.ts's FACETS array — verified: topoi/archetypes/motifs/concepts/
// forms/histrefs/settings/characters/cluster).
const AXIS_TO_FACET: Record<string, string> = {
  topos: "topoi",
  archetype: "archetypes",
  motif: "motifs",
  concept: "concepts",
  form: "forms",
  histref: "histrefs",
  setting: "settings",
  character: "characters",
  cluster: "cluster",
}

// Chip label for a leaf tag: name the KG aggregator axis explicitly, e.g.
// "motif/autumn" -> "#motif:autumn", "concept/faith_and_doubt" -> "#concept:faith and doubt".
function tagLabel(t: string): string {
  const slash = t.indexOf("/")
  const axis = slash === -1 ? t : t.slice(0, slash)
  const slug = slash === -1 ? "" : t.slice(slash + 1)
  return "#" + axis + ":" + slug.replace(/_/g, " ")
}

// A leaf tag chip that deep-links to /cerca with that facet value preselected —
// same sessionStorage handoff as the home author cards (see wireAuthorCards in
// opereTable.inline.ts). Falls back to a plain (non-clickable) span if the axis
// has no matching /cerca facet.
function tagChip(t: string, bp: string): HTMLElement {
  const slash = t.indexOf("/")
  const axis = slash === -1 ? t : t.slice(0, slash)
  const slug = slash === -1 ? "" : t.slice(slash + 1)
  const facetKey = AXIS_TO_FACET[axis]
  if (!facetKey || !slug) return el("span", "ar-tag", tagLabel(t))
  const a = el("a", "ar-tag", tagLabel(t))
  a.href = `${bp}/cerca`
  a.addEventListener("click", () => {
    try {
      sessionStorage.setItem("cercaPreselect", `${facetKey}::${slug}`)
    } catch {}
  })
  return a
}
function leafLabel(a: Atom): string {
  let s = chapterOf(a.title)
  const chap = displayChapter(a)
  if (chap && s.toLowerCase().startsWith(chap.toLowerCase())) {
    s = s
      .slice(chap.length)
      .replace(/^[\s—–-]+/, "")
      .trim()
    if (!s || /^[\s.,;:!?—–-]*$/.test(s)) s = chapterOf(a.title) || a.title
  }
  return s.replace(/^\((?:part|parte)\s*(\d+)\)$/i, "Part $1")
}

/** Part-title / CONTENTS-only atoms (Chesterton CharlesDickens Chapter_08 etc.). */
function isStubAtom(a: Atom): boolean {
  const label = (chapterOf(a.title) || a.title || "").trim()
  if (/^Part\s+\d+$/i.test(label)) return true
  const words = a.en.map((n) => n.textContent || "").join(" ")
  const t = words.replace(/\s+/g, " ").trim()
  if (t.length < 280 && /PART\s+(ONE|TWO)|^\s*CONTENTS\b/i.test(t)) return true
  return false
}

function chapterNum(s: string): number | null {
  const m = s.match(/Chapter\s+(\d+)\b/i)
  return m ? Number(m[1]) : null
}

function literaryChapter(a: Atom): number | null {
  return chapterNum(a.title || "")
}

/** TOC/crumb heading: literary Chapter N from the title, not the folder number.
 *  Folder numbers are often off by a preface (Dickens, Belloc). */
function displayChapter(a: Atom): string {
  const n = literaryChapter(a)
  if (n != null) return `Chapter ${n}`
  const p = (a.title || "").match(/\bPart\s+(\d+)\b/i)
  if (p) return `Part ${p[1]}`
  return a.chapter || ""
}

function build(reader: HTMLElement) {
  if (reader.dataset.mounted) return
  reader.dataset.mounted = "1"
  const container = reader.parentElement
  if (!container) return

  const { atoms, markerNodes } = partition(container, reader)
  if (!atoms.length) return
  const anyIt = atoms.some((a) => a.it.length > 0)

  // detach every atom's nodes + the marker nodes (bare span or its wrapping <p>) so
  // no empty marker boxes linger in the flow
  for (const m of markerNodes) m.parentNode?.removeChild(m)
  for (const a of atoms) for (const n of [...a.en, ...a.it]) n.parentNode?.removeChild(n)

  const order = atoms.filter((a) => !isStubAtom(a)).map((a) => a.id)
  const byId = new Map(atoms.map((a) => [a.id, a]))
  // Old links to removed contents/title-only parts are stored on the reader.
  let legacyAliases: Record<string, string> = {}
  try {
    legacyAliases = JSON.parse(reader.dataset.aliases || "{}")
  } catch {
    legacyAliases = {}
  }
  function resolveHash(raw: string): string {
    if (Object.prototype.hasOwnProperty.call(legacyAliases, raw)) {
      const target = legacyAliases[raw]
      if (byId.has(target)) raw = target
    }
    // Every link the site emits (work pages, Brani, excerpts, the reader's own TOC and
    // prev/next arrows) uses the atom id, i.e. the folder number. Folder numbers are
    // often offset from the literary chapter number by a preface, so an exact atom id
    // must win: re-reading "#chapter_4" as "literary Chapter 4" made the arrows skip a
    // chapter or land on the same part again (e.g. Dorian Gray).
    const exact = byId.get(raw)
    if (exact && !isStubAtom(exact)) return raw
    // A part divider / CONTENTS stub: continue to the next real reading unit.
    if (exact) {
      const at = atoms.indexOf(exact)
      for (let j = at + 1; j < atoms.length; j++) {
        if (!isStubAtom(atoms[j])) return atoms[j].id
      }
    } else {
      // Legacy links that name the literary chapter ("#chapter_N" with no such atom):
      // open the first real unit whose title is Chapter N.
      const m = raw.match(/^chapter_0*(\d+)$/)
      if (m) {
        const n = Number(m[1])
        const hit = order.find((id) => {
          const a = byId.get(id)
          return a ? literaryChapter(a) === n : false
        })
        if (hit) return hit
      }
    }
    // Chapter-level id of a work split into parts: open its first part.
    const leaf = order.find((o) => o.startsWith(raw + "--"))
    if (leaf) return leaf
    return order[0]
  }

  let lang: "en" | "it" = anyIt && localStorage.getItem(LANG_KEY) === "it" ? "it" : "en"

  // per-atom "Capitoli correlati" (#17): keyed by workSlug#atomId. Loaded async; a
  // re-render fires once it arrives. The router owns this (not relatedWorks.inline.ts)
  // because the reading pane is swapped on every atom change.
  const workSlug = reader.dataset.work || ""
  const BP = (document.body && (document.body as HTMLElement).dataset.basepath) || ""
  let relatedData: Record<string, Array<Record<string, unknown>>> | null = null
  // Per-work shard (few KB) instead of the whole ~7MB index. Only ~231 of the 2000+
  // reading pages have chapter-related data, so gate the shard fetch on a tiny manifest
  // (relatedIndex) — otherwise every other reading page logs a 404 for a missing shard.
  const shardKey = workSlug.replace(/\//g, "__")
  relatedIndex(BP).then((idx) => {
    if (!idx.has(shardKey)) return // no shard for this work → skip the fetch (no 404)
    fetch(`${BP}/static/chapter_related/${shardKey}.json`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((d) => {
        relatedData = d
        render(shownId)
      })
      .catch(() => {})
  })

  // ---- reader chrome ----
  const bar = el("div", "ar-bar")
  // The global Explorer/search left-sidebar toggle is owned site-wide by
  // sidebarToggle.inline.ts (fixed ☰/✕). The reader only supplies its own chapter-TOC
  // toggle below.
  const tocBtn = el("button", "ar-tocbtn", "&#9776;")
  tocBtn.setAttribute("aria-label", "Contents")
  tocBtn.title = "Contents"
  // custom.scss hides this button above 800px. The close control lives inside
  // the index, so without this button a closed index cannot be opened again.
  tocBtn.style.display = "inline-flex"
  const crumb = el("div", "ar-crumb")
  const spacer = el("div", "ar-spacer")
  const langWrap = el("div", "ar-lang")
  const enBtn = el("button", "", "EN")
  const itBtn = el("button", "", "IT")
  enBtn.dataset.l = "en"
  itBtn.dataset.l = "it"
  langWrap.append(enBtn, itBtn)
  const pager = el("div", "ar-pager")
  const prevBtn = el("button", "ar-prev", "&#8249;")
  const nextBtn = el("button", "ar-next", "&#8250;")
  prevBtn.setAttribute("aria-label", "Precedente")
  nextBtn.setAttribute("aria-label", "Successivo")
  pager.append(prevBtn, nextBtn)
  bar.append(tocBtn, crumb, spacer)
  if (anyIt) bar.append(langWrap)
  bar.append(pager)

  const shell = el("div", "ar-shell")
  const toc = el("nav", "ar-toc")
  toc.setAttribute("aria-label", "Indice")
  const pane = el("article", "ar-pane")
  shell.append(toc, pane)
  const relatedEl = el("aside", "ar-related")
  const tagsEl = el("div", "ar-tags")

  reader.replaceChildren(bar, tagsEl, shell, relatedEl)

  // Poem collections: hide the chapter TOC sidebar — standalone poems don't form a
  // sequential work, so the flat list adds noise, not navigation value.
  const isPoems = reader.dataset.collection === "poems"
  if (isPoems) {
    shell.classList.add("no-toc")
    tocBtn.style.display = "none"
  }

  // ---- table of contents (grouped by chapter) ----
  // Walk in literary-chapter order so "Chapter 1" is not listed after a
  // mislabeled preface ("Chapter 20") that happens to be the first file.
  const tocAtoms = atoms.slice().sort((a, b) => {
    const na = literaryChapter(a)
    const nb = literaryChapter(b)
    if (na != null && nb != null && na !== nb) return na - nb
    if (na != null && nb == null) return 1
    if (na == null && nb != null) return -1
    return order.indexOf(a.id) - order.indexOf(b.id)
  })
  const tocList = el("ul", "ar-toc-list")
  // Collect entries first, grouped by chapter/part heading, then render:
  // a heading is kept only when it groups two or more links; a heading with a
  // single link under it is merged with that link into one entry.
  type TocLeaf = { id: string; label: string }
  type TocGroup = { heading: string | null; leaves: TocLeaf[] }
  const groups: TocGroup[] = []
  let curGroup: TocGroup | null = null
  for (const a of tocAtoms) {
    if (isStubAtom(a)) continue
    const label = a.kind === "intro" ? a.title || "Start" : a.title
    if (a.kind === "intro" || !displayChapter(a)) {
      groups.push({ heading: null, leaves: [{ id: a.id, label }] })
      curGroup = null
      continue
    }
    const chapName = displayChapter(a)
    if (!curGroup || curGroup.heading !== chapName) {
      curGroup = { heading: chapName, leaves: [] }
      groups.push(curGroup)
    }
    curGroup.leaves.push({ id: a.id, label: leafLabel(a) || a.id })
  }
  const addLink = (parent: HTMLElement, leaf: TocLeaf, text: string) => {
    const li = el("li")
    const link = el("a", "ar-toc-link", text)
    link.href = "#" + leaf.id
    link.dataset.id = leaf.id
    li.append(link)
    parent.append(li)
  }
  for (const g of groups) {
    if (g.heading === null) {
      const leaf = g.leaves[0]
      const li = el("li", "ar-toc-top")
      const link = el("a", "ar-toc-link", leaf.label)
      link.href = "#" + leaf.id
      link.dataset.id = leaf.id
      li.append(link)
      tocList.append(li)
      continue
    }
    if (g.leaves.length === 1) {
      // Merge heading + its only link into one entry.
      const leaf = g.leaves[0]
      const norm = (x: string) => x.trim().toLowerCase().replace(/[\s.]+$/, "")
      const same = norm(leaf.label) === norm(g.heading)
      // A lone "Part N" leaf under a named heading keeps the heading's name.
      const genericLeaf = /^(?:part|parte)\s+\d+$/i.test(leaf.label.trim())
      const li = el("li", "ar-toc-single")
      const link = el("a", "ar-toc-link", same || genericLeaf ? g.heading : leaf.label)
      link.href = "#" + leaf.id
      link.dataset.id = leaf.id
      if (!same) link.title = g.heading
      li.append(link)
      tocList.append(li)
      continue
    }
    const li = el("li", "ar-toc-chap")
    li.append(el("span", "ar-toc-chaplabel", g.heading))
    const ul = el("ul")
    li.append(ul)
    // A child that merely repeats its heading (e.g. "Part 1" under "Part 1")
    // is relabelled by its position in the group so the name appears once.
    const norm = (x: string) => x.trim().toLowerCase().replace(/[\s.]+$/, "")
    g.leaves.forEach((leaf, i) => {
      const dup = norm(leaf.label) === norm(g.heading!)
      addLink(ul, leaf, dup ? 'part ' + (i + 1) : leaf.label)
    })
    tocList.append(li)
  }
  toc.append(tocList)

  // ---- rendering ----
  let shownId = order[0] // the resolved leaf currently displayed (drives prev/next)
  function idx(id: string) {
    return order.indexOf(id)
  }
  function applyLangButtons() {
    enBtn.classList.toggle("active", lang === "en")
    itBtn.classList.toggle("active", lang === "it")
  }
  function render(id: string) {
    const a = byId.get(id) || atoms[0]
    shownId = a.id
    const hasContent = (ns: Node[]) =>
      ns.some((n) => (n.textContent || "").trim() ||
        (n.nodeType === Node.ELEMENT_NODE &&
          ((n as HTMLElement).matches("img,svg,iframe,audio,video") ||
            (n as HTMLElement).querySelector("img,svg,iframe,audio,video"))))
    let nodes = lang === "it" && hasContent(a.it) ? a.it : a.en
    if (!hasContent(nodes) && hasContent(a.it)) nodes = a.it
    pane.replaceChildren(...nodes.map((n) => n))
    if (lang === "it" && !a.it.length && anyIt) {
      pane.append(el("p", "ar-notr", "— traduzione non disponibile per questa sezione —"))
    }
    // crumb + counter: chapter in bold, then the leaf only when it adds info
    const pos = idx(a.id) + 1
    const leaf = a.kind === "intro" ? a.title || "Start" : leafLabel(a)
    const chap = displayChapter(a)
    const showLeaf = !chap || leaf !== chap
    crumb.innerHTML =
      (chap ? `<b>${chap}</b>` : "") +
      (chap && showLeaf ? " &middot; " : "") +
      (showLeaf ? leaf : "") +
      ` <span class="ar-count">part ${pos} of ${order.length}</span>`
    // leaf tag chips: rebuilt fresh every render() call (same pattern as relatedEl
    // below) so they update per atom and survive micromorph body-diffing on nav.
    tagsEl.replaceChildren()
    if (a.tags.length) {
      for (const t of a.tags) {
        tagsEl.append(tagChip(t, BP))
      }
    }
    const simFor = `${workSlug}#${a.id}`
    void semanticNeighbors(simFor, 8)
      .then((hits) => {
        if (shownId !== a.id || !tagsEl.isConnected) return
        const rest = hits.filter((h) => h.id !== simFor)
        const cross = rest.filter((h) => !h.id.startsWith(workSlug + "#"))
        const shown = (cross.length ? cross : rest).slice(0, 6)
        if (!shown.length) return
        const similar = el("div", "ar-similar")
        similar.append(el("p", "ar-similar-label", "Similar passages"))
        const ul = el("ul", "ar-similar-list")
        for (const h of shown) {
          const li = el("li")
          const link = el("a", "", h.title || h.id)
          link.href = `${BP}/${h.id}`
          li.append(link)
          ul.append(li)
        }
        similar.append(ul)
        tagsEl.append(similar)
      })
      .catch(() => {})
    // toc active
    toc
      .querySelectorAll(".ar-toc-link")
      .forEach((l) => l.classList.toggle("active", (l as HTMLElement).dataset.id === a.id))
    const active = toc.querySelector(".ar-toc-link.active") as HTMLElement | null
    active?.scrollIntoView({ block: "nearest" })
    // related chapters for this atom
    relatedEl.replaceChildren()
    relatedEl.className = "ar-related"
    // #17 tags are chapter-level; a part atom (chapter_01--part_01) inherits its
    // chapter's related set, so fall back to the chapter id.
    const rel =
      relatedData &&
      (relatedData[`${workSlug}#${a.id}`] || relatedData[`${workSlug}#${a.id.split("--")[0]}`])
    if (rel && rel.length) {
      relatedEl.className = "ar-related related-works"
      relatedEl.append(el("h2", undefined, "Related chapters"))
      const ul = document.createElement("ul")
      for (const it of rel) {
        const li = document.createElement("li")
        li.className = "rw-chapter"
        const parts = String(it.href).split("#")
        const link = document.createElement("a")
        link.href = parts[0] === workSlug ? `#${parts[1]}` : `${BP}/${it.href}`
        link.textContent = String(it.title || "")
        li.append(link)
        if (it.work) {
          const w = document.createElement("span")
          w.className = "rw-author"
          w.textContent = ` — ${it.work}`
          li.append(w)
        }
        if (it.plot) {
          const p = document.createElement("div")
          p.className = "rw-plot"
          p.textContent = String(it.plot)
          li.append(p)
        }
        ul.append(li)
      }
      relatedEl.append(ul)
    }
    const i = idx(a.id)
    prevBtn.disabled = i <= 0
    nextBtn.disabled = i >= order.length - 1
    pane.scrollTo?.(0, 0)
    window.scrollTo(0, 0)
  }
  function go(id: string, push: boolean) {
    id = resolveHash(id)
    render(id)
    if (push && location.hash.slice(1) !== id) history.pushState(null, "", `#${id}`)
    shell.classList.remove("toc-open")
  }
  function current(): string {
    // raw hash — go() resolves chapter/aggregate ids to a leaf.
    return decodeURIComponent(location.hash.slice(1)) || order[0]
  }

  enBtn.onclick = () => {
    lang = "en"
    localStorage.setItem(LANG_KEY, "en")
    applyLangButtons()
    render(shownId)
  }
  itBtn.onclick = () => {
    lang = "it"
    localStorage.setItem(LANG_KEY, "it")
    applyLangButtons()
    render(shownId)
  }
  prevBtn.onclick = () => {
    const i = idx(shownId)
    if (i > 0) go(order[i - 1], true)
  }
  nextBtn.onclick = () => {
    const i = idx(shownId)
    if (i < order.length - 1) go(order[i + 1], true)
  }
  tocBtn.onclick = () => {
    if (window.matchMedia("(max-width: 800px)").matches) {
      shell.classList.toggle("toc-open")
      shell.classList.remove("toc-closed")
    } else {
      shell.classList.toggle("toc-closed")
      shell.classList.remove("toc-open")
    }
    const closed = shell.classList.contains("toc-closed")
    tocBtn.setAttribute("aria-expanded", String(!closed))
    tocBtn.title = closed ? "Open contents" : "Close contents"
  }
  reader.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest?.('a[href^="#"]') as HTMLAnchorElement | null
    if (!a || !reader.contains(a)) return
    const id = decodeURIComponent(a.getAttribute("href")!.slice(1))
    if (byId.has(id) || Object.prototype.hasOwnProperty.call(legacyAliases, id)) {
      e.preventDefault()
      go(id, true)
    }
  })
  window.addEventListener("popstate", () => go(current(), false))
  window.addEventListener("hashchange", () => {
    if (reader.isConnected) go(current(), false)
  })
  document.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement).matches?.("input,textarea")) return
    if (e.key === "ArrowRight") {
      const i = idx(shownId)
      if (i < order.length - 1) go(order[i + 1], true)
    } else if (e.key === "ArrowLeft") {
      const i = idx(shownId)
      if (i > 0) go(order[i - 1], true)
    }
  })

  applyLangButtons()
  go(current(), false)
}

function init() {
  const readers = document.querySelectorAll<HTMLElement>("div.atom-reader")
  // reading pages collapse the global left sidebar (see build()); leaving one must
  // restore normal layout for the next SPA-navigated page. The ☰/✕ chrome that opens
  // and closes that sidebar is owned globally by sidebarToggle.inline.ts.
  document.body.classList.toggle("reading-page", readers.length > 0)
  if (!readers.length) document.body.classList.remove("left-open")
  readers.forEach((r) => build(r))
}

document.addEventListener("nav", init)
init()

export {}
