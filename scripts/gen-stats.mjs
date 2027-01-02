// Regenerate the site's headline statistics from the committed data files,
// on demand (locally or in CI, before `quartz build`).
//
// Why not preprocess.mjs? It rebuilds all of content/ from ../VaultEnglish,
// which is not in this repo, so CI cannot run it. This script only reads
// files that are already committed and that the deployed tables actually
// fetch — quartz/static/index_{a_m,n_z}.json (works), excerpts.json
// (reading units), wheel.json (axes / clusters) and the qlang-split
// marker in content/ (bilingual pages) — and patches the five
// generated pages in place. It changes numbers only; all editorial text,
// the timeline years and the wheel markup stay as authored.
//
// Usage: npm run stats   (or: node scripts/gen-stats.mjs)
// Fails loudly if a source file is missing or a target pattern is not found,
// so a stale number can never slip through silently.
import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const STATIC = path.join(ROOT, "quartz", "static")
const CONTENT = path.join(ROOT, "content")

export const num = (n) => n.toLocaleString("en")
export const authorSlug = (a) => String(a).toLowerCase().replace(/\s+/g, "-")

export function computeStats({ shards, excerpts, wheel, bilingual }) {
  const works = shards.length
  const authors = [...new Set(shards.map((w) => w.author).filter(Boolean))].sort()
  const authorCounts = {}
  for (const w of shards) if (w.author) authorCounts[authorSlug(w.author)] = (authorCounts[authorSlug(w.author)] || 0) + 1
  const clusters = new Set(shards.map((w) => w.cluster).filter(Boolean)).size
  const axes = wheel.axes.map((a) => ({ label: a.label, n: parseInt(a.sub, 10) || 0 }))
  return {
    works,
    authors: authors.length,
    authorCounts,
    clusters,
    clustersShown: wheel.clusters.length,
    conceptNotes: axes.reduce((s, a) => s + a.n, 0),
    axes,
    excerpts: excerpts.length,
    bilingual,
  }
}

function mustReplace(md, re, replacement, what) {
  if (!re.test(md)) throw new Error(`gen-stats: pattern not found for ${what}`)
  return md.replace(re, replacement)
}

export function patchIndex(md, s) {
  let out = mustReplace(
    md,
    /<span class="hp-mast-stats">[^<]*<\/span>/,
    `<span class="hp-mast-stats">${num(s.works)} works · ${s.authors} authors · ${num(s.excerpts)} excerpts</span>`,
    "index.md masthead stats",
  )
  for (const [label, value] of [
    ["Works", num(s.works)],
    ["Authors", String(s.authors)],
    ["Reading units", num(s.excerpts)],
    ["Concept notes", num(s.conceptNotes)],
    ["Bilingual pages", num(s.bilingual)],
  ]) {
    out = mustReplace(
      out,
      new RegExp(`(<span class="hp-stat-k">${label}</span><span class="hp-stat-v">)[^<]*(</span>)`),
      `$1${value}$2`,
      `index.md hp-stat ${label}`,
    )
  }
  // Axis tiles, in wheel order.
  const tiles = [...out.matchAll(/<span class="hp-axis-n">[^<]*<\/span>/g)]
  if (tiles.length !== s.axes.length) {
    throw new Error(`gen-stats: index.md has ${tiles.length} axis tiles, wheel.json has ${s.axes.length} axes`)
  }
  let i = 0
  out = out.replace(/<span class="hp-axis-n">[^<]*<\/span>/g, () => `<span class="hp-axis-n">${s.axes[i++].n}</span>`)
  out = mustReplace(
    out,
    /(\d+) of (\d+) · the constellations that cross authors/,
    `${s.clustersShown} of ${s.clusters} · the constellations that cross authors`,
    "index.md thematic families note",
  )
  out = mustReplace(out, /data-center-sub="(\d+) in all"/, `data-center-sub="${s.clusters} in all"`, "index.md clusters wheel")
  out = mustReplace(out, /data-center-sub="(\d+) voices"/, `data-center-sub="${s.authors} voices"`, "index.md authors wheel")
  // Timeline rows: work count per author, keyed by the row's href slug.
  out = out.replace(
    /(<a class="hp-tl-row" href="authors\/)([^"]+)("[\s\S]*?<span class="hp-tl-n">)[^<]*(<\/span>)/g,
    (m, pre, slug, mid, post) => {
      if (!(slug in s.authorCounts)) throw new Error(`gen-stats: timeline author "${slug}" not in work shards`)
      return `${pre}${slug}${mid}${s.authorCounts[slug]}${post}`
    },
  )
  return out
}

export function patchOpere(md, s) {
  return mustReplace(md, /All \*\*[\d,]+\*\* works/, `All **${num(s.works)}** works`, "opere.md count")
}
export function patchCerca(md, s) {
  return mustReplace(md, /Filter the [\d,]+ works/, `Filter the ${num(s.works)} works`, "cerca.md count")
}
export function patchBrani(md, s) {
  return mustReplace(md, /— \*\*[\d,]+\*\* atomized units/, `— **${num(s.excerpts)}** atomized units`, "brani.md count")
}
export function patchNaviga(md, s) {
  return mustReplace(md, /data-center-sub="(\d+) axes"/, `data-center-sub="${s.axes.length} axes"`, "naviga.md axes count")
}

async function countBilingual(dir) {
  let n = 0
  for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) n += await countBilingual(p)
    else if (ent.isFile() && ent.name.endsWith(".md") && (await fs.readFile(p, "utf8")).includes('class="qlang-split"')) n++
  }
  return n
}

async function main() {
  const [shardAM, shardNZ, excerpts, wheel, bilingual] = await Promise.all([
    fs.readFile(path.join(STATIC, "index_a_m.json"), "utf8").then(JSON.parse),
    fs.readFile(path.join(STATIC, "index_n_z.json"), "utf8").then(JSON.parse),
    fs.readFile(path.join(STATIC, "excerpts.json"), "utf8").then(JSON.parse),
    fs.readFile(path.join(STATIC, "wheel.json"), "utf8").then(JSON.parse),
    countBilingual(CONTENT),
  ])
  const stats = computeStats({ shards: [...shardAM, ...shardNZ], excerpts, wheel, bilingual })
  console.log(
    `stats: ${num(stats.works)} works · ${stats.authors} authors · ${num(stats.excerpts)} reading units · ` +
      `${num(stats.conceptNotes)} concept notes · ${num(stats.bilingual)} bilingual pages · ${stats.clusters} clusters`,
  )
  const pages = [
    ["index.md", patchIndex],
    ["opere.md", patchOpere],
    ["cerca.md", patchCerca],
    ["brani.md", patchBrani],
    ["naviga.md", patchNaviga],
  ]
  for (const [file, patch] of pages) {
    const p = path.join(CONTENT, file)
    const before = await fs.readFile(p, "utf8")
    const after = patch(before, stats)
    if (after !== before) {
      await fs.writeFile(p, after)
      console.log(`  updated ${file}`)
    } else {
      console.log(`  unchanged ${file}`)
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message)
    process.exit(1)
  })
}
