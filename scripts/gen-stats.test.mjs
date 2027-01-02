import { test } from "node:test"
import assert from "node:assert/strict"
import { computeStats, patchIndex, patchOpere, patchCerca, patchBrani, patchNaviga } from "./gen-stats.mjs"

const stats = computeStats({
  shards: [
    { author: "Austen", cluster: "Love" },
    { author: "Austen", cluster: "Love" },
    { author: "Poe", cluster: "Death" },
  ],
  excerpts: [{}, {}, {}],
  wheel: {
    axes: [
      { label: "Topoi", sub: "2" },
      { label: "Motifs", sub: "3" },
    ],
    clusters: [{}, {}],
  },
  translationsText: '{"a":1}\n\n{"b":2}\n',
})

test("computeStats counts from data", () => {
  assert.equal(stats.works, 3)
  assert.equal(stats.authors, 2)
  assert.equal(stats.clusters, 2)
  assert.equal(stats.clustersShown, 2)
  assert.equal(stats.conceptNotes, 5)
  assert.equal(stats.excerpts, 3)
  assert.equal(stats.bilingual, 2)
  assert.deepEqual(stats.authorCounts, { austen: 2, poe: 1 })
})

test("patchIndex rewrites masthead, stats, tiles, wheels and timeline", () => {
  const md = `<span class="hp-mast-stats">1 works · 1 authors · 1 excerpts</span>
<div class="hp-stat"><span class="hp-stat-k">Works</span><span class="hp-stat-v">1</span></div>
<div class="hp-stat"><span class="hp-stat-k">Authors</span><span class="hp-stat-v">1</span></div>
<div class="hp-stat"><span class="hp-stat-k">Reading units</span><span class="hp-stat-v">1</span></div>
<div class="hp-stat"><span class="hp-stat-k">Concept notes</span><span class="hp-stat-v">1</span></div>
<div class="hp-stat"><span class="hp-stat-k">Bilingual pages</span><span class="hp-stat-v">1</span></div>
<span class="hp-axis-n">9</span><span class="hp-axis-n">9</span>
<span class="hp-sec-note">1 of 9 · the constellations that cross authors</span>
<div data-wheel="clusters" data-center-sub="9 in all"></div>
<div data-wheel="authors" data-center-sub="9 voices"></div>
<a class="hp-tl-row" href="authors/austen"><span class="hp-tl-n">9</span></a>`
  const out = patchIndex(md, stats)
  assert.match(out, /3 works · 2 authors · 3 excerpts/)
  assert.match(out, /hp-stat-k">Works<\/span><span class="hp-stat-v">3/)
  assert.match(out, /hp-stat-k">Concept notes<\/span><span class="hp-stat-v">5/)
  assert.match(out, /hp-axis-n">2<\/span><span class="hp-axis-n">3/)
  assert.match(out, /2 of 2 · the constellations/)
  assert.match(out, /data-center-sub="2 in all"/)
  assert.match(out, /data-center-sub="2 voices"/)
  assert.match(out, /href="authors\/austen"><span class="hp-tl-n">2/)
})

test("patchIndex fails loudly on a missing pattern", () => {
  assert.throws(() => patchIndex("<p>nothing</p>", stats), /pattern not found/)
})

test("page patches rewrite counts", () => {
  assert.match(patchOpere("All **1** works", stats), /All \*\*3\*\* works/)
  assert.match(patchCerca("Filter the 1 works", stats), /Filter the 3 works/)
  assert.match(patchBrani("— **1** atomized units", stats), /— \*\*3\*\* atomized units/)
  assert.match(patchNaviga('data-center-sub="9 axes"', stats), /data-center-sub="2 axes"/)
})
