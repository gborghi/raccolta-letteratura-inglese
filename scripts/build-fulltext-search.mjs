// Post-build: full-text search data, read straight from the published content/.
//
// Why: data/atom_search.json.gz caps every atom at 2000 characters (preprocess.mjs),
// and the tier shards keep only a short snippet plus the top TF-IDF terms. A phrase
// later in a chapter ("democracy of the dead", ~5800 chars into Orthodoxy IV) is
// therefore absent from every tier, and the Italian translation is never indexed.
// The deploy workflow does not rerun preprocess.mjs, so this step rebuilds the full
// text from content/ (which already contains every atom, EN + IT) on each deploy.
//
// Emits under public/static/:
//   search-full.json        manifest {buckets:[...]} of atom full text (Deep/Max, desktop)
//   search-full-N.json      {slug: "normalised english italian"}
//   search-words.json       manifest of per-work vocabulary (Fast/Standard, also mobile)
//   search-words-N.json     {slug: "distinct words"} for reading pages and works/ pages
//   search-authors.json     {slug: "Author"} for results whose author is not in the slug/tags
// Normalisation (same as the client): lowercase, strip accents, punctuation -> space.
import fs from "fs"
import path from "path"
import { pathToFileURL } from "node:url"

const OUT = path.join(process.env.QUARTZ_OUT || "public", "static")
const CONTENT = process.env.QUARTZ_CONTENT || "content"
const LIMIT = 20 * 1024 * 1024 // stay well under the 25 MiB Cloudflare per-file cap

export function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
}

function plain(md) {
  return String(md || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, "$2")
    .replace(/[#>*_`~]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function walk(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(p, acc)
    else if (ent.name.endsWith(".md") && !ent.name.endsWith(".it.md")) acc.push(p)
  }
  return acc
}

const MARK = /<span class="atom-split" data-atom="([^"]+)"[^>]*><\/span>/g
const IT = '<span class="qlang-split" data-lang="it"></span>'

export function extractAtoms(contentDir) {
  const atoms = new Map() // key -> [en, it]
  const root = path.join(contentDir, "testi")
  if (!fs.existsSync(root)) return atoms
  for (const file of walk(root)) {
    const md = fs.readFileSync(file, "utf8")
    if (!md.includes('class="atom-split"')) continue
    const slug = path.relative(contentDir, file).split(path.sep).join("/").slice(0, -3)
    const parts = md.split(MARK)
    const ids = []
    for (let i = 1; i < parts.length; i += 2) {
      const id = parts[i]
      const seg = parts[i + 1]
      const cut = seg.indexOf(IT)
      const en = cut < 0 ? seg : seg.slice(0, cut)
      const it = cut < 0 ? "" : seg.slice(cut + IT.length)
      atoms.set(slug + "#" + id, [plain(en), plain(it)])
      ids.push(id)
    }
    // single-atom works are keyed by the bare reading slug in the search index
    if (ids.length === 1) atoms.set(slug, atoms.get(slug + "#" + ids[0]))
  }
  return atoms
}

function writeBuckets(prefix, obj) {
  const entries = Object.entries(obj)
  const buckets = []
  let cur = {}
  let bytes = 2
  for (const [k, v] of entries) {
    const b = Buffer.byteLength(JSON.stringify(k)) + Buffer.byteLength(JSON.stringify(v)) + 2
    if (bytes + b > LIMIT && Object.keys(cur).length) {
      buckets.push(cur)
      cur = {}
      bytes = 2
    }
    cur[k] = v
    bytes += b
  }
  if (Object.keys(cur).length) buckets.push(cur)
  const files = buckets.map((_, i) => prefix + "-" + i + ".json")
  buckets.forEach((b, i) => {
    const json = JSON.stringify(b)
    if (Buffer.byteLength(json) > 25 * 1024 * 1024) throw new Error(files[i] + " exceeds 25 MiB")
    fs.writeFileSync(path.join(OUT, files[i]), json)
    console.log("build-fulltext-search: " + files[i] + " = " + (Buffer.byteLength(json) / 1e6).toFixed(2) + "MB (" + Object.keys(b).length + ")")
  })
  fs.writeFileSync(path.join(OUT, prefix + ".json"), JSON.stringify({ buckets: files }))
  return files.length
}

function prettyAuthor(raw) {
  const fix = { conan_doyle: "Conan Doyle" }
  if (fix[raw]) return fix[raw]
  return raw.split("_").filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")
}

function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const atoms = extractAtoms(CONTENT)
  const full = {}
  const workWords = new Map()
  for (const [k, [en, it]] of atoms) {
    const text = normalize(en + " " + it)
    full[k] = text
    const work = k.split("#")[0]
    if (!workWords.has(work)) workWords.set(work, new Set())
    const set = workWords.get(work)
    for (const w of text.split(" ")) if (w.length >= 3) set.add(w)
  }
  // works/ pages: map to their reading page through the works index
  const authors = {}
  const alias = {}
  for (const f of ["index_a_m.json", "index_n_z.json"]) {
    const p = path.join(OUT, f)
    const src = fs.existsSync(p) ? p : path.join("quartz", "static", f)
    if (!fs.existsSync(src)) continue
    for (const r of JSON.parse(fs.readFileSync(src, "utf8"))) {
      if (r.readHref && r.href && r.href !== r.readHref) alias[r.href] = r.readHref
      if (r.author) {
        if (r.href) authors[r.href] = r.author
        if (r.readHref) authors[r.readHref] = r.author
      }
    }
  }
  const words = {}
  for (const [k, set] of workWords) words[k] = [...set].sort().join(" ")
  const nb = writeBuckets("search-full", full)
  const nw = writeBuckets("search-words", words)
  // Concept, character and similar pages have no author of their own.
  // Attach the authors of the works listed on that page, so every result can show an author.
  const conceptsPath = fs.existsSync(path.join(OUT, "concepts.json")) ? path.join(OUT, "concepts.json") : path.join("quartz", "static", "concepts.json")
  if (fs.existsSync(conceptsPath)) {
    const concepts = JSON.parse(fs.readFileSync(conceptsPath, "utf8"))
    for (const [slug, rec] of Object.entries(concepts)) {
      const names = []
      for (const href of rec.works || []) {
        const a = authors[href]
        if (a && !names.includes(a)) names.push(a)
      }
      if (names.length) authors[slug] = names.join(", ")
    }
  }
  fs.writeFileSync(path.join(OUT, "search-authors.json"), JSON.stringify(authors))

  // Per-work ordered text, fetched on demand by Fast/Standard and by phones.
  // Those tiers only have a word vocabulary, which cannot verify a phrase.
  // One file per reading work keeps a phrase search from downloading the whole corpus.
  const wtDir = path.join(OUT, "wt")
  fs.mkdirSync(wtDir, { recursive: true })
  const groups = new Map()
  const hashed = new Set([...atoms.keys()].filter((k) => k.includes("#")).map((k) => k.split("#")[0]))
  for (const [k, [en, it]] of atoms) {
    const work = k.split("#")[0]
    if (!k.includes("#") && hashed.has(work)) continue
    if (!groups.has(work)) groups.set(work, [])
    groups.get(work).push(normalize(en + " " + it))
  }
  let wtBytes = 0
  let wtMax = 0
  for (const [work, parts] of groups) {
    const text = parts.join(" ")
    const name = work.split("/").join("__") + ".txt"
    const bytes = Buffer.byteLength(text)
    if (bytes > 25 * 1024 * 1024) throw new Error(name + " exceeds 25 MiB")
    fs.writeFileSync(path.join(wtDir, name), text)
    wtBytes += bytes
    if (bytes > wtMax) wtMax = bytes
  }
  // Short non-work pages (concepts, motifs, ...) so a phrase can be checked there too.
  const pages = {}
  const walkPages = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === "testi" || ent.name === "works" || ent.name === "tags") continue
        walkPages(fp)
      } else if (ent.name.endsWith(".md") && !ent.name.endsWith(".it.md")) {
        const slug = path.relative(CONTENT, fp).split(path.sep).join("/").slice(0, -3)
        const md = fs.readFileSync(fp, "utf8")
        const body = md.startsWith("---") ? md.slice(md.indexOf("\n---", 3) + 4) : md
        pages[slug] = normalize(plain(body))
      }
    }
  }
  walkPages(CONTENT)
  fs.writeFileSync(path.join(OUT, "search-pages.json"), JSON.stringify(pages))
  console.log("build-fulltext-search: work texts " + groups.size + " files, " + (wtBytes / 1e6).toFixed(1) + "MB, max " + (wtMax / 1e6).toFixed(2) + "MB; pages " + Object.keys(pages).length)
  fs.writeFileSync(path.join(OUT, "search-alias.json"), JSON.stringify(alias))
  console.log("build-fulltext-search: atoms " + Object.keys(full).length + " in " + nb + " buckets; works " + Object.keys(words).length + " in " + nw + " buckets; authors " + Object.keys(authors).length)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
