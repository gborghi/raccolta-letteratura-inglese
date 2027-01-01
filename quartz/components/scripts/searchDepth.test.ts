import test from "node:test"
import assert from "node:assert/strict"
import {
  entryToDoc,
  mergeTier,
  clampStop,
  STOP_LABELS,
  stopHint,
  mergeResults,
  authorForDoc,
  parseBooleanQuery,
  docMatchesBool,
  queryTerms,
  intersectIds,
  unionIds,
  splitFieldFilters,
  matchesFieldFilters,
  rankSearchHits,
  queryNeedsChapters,
} from "./searchDepth"

test("entryToDoc maps compact keys", () => {
  const d = entryToDoc({ s: "works/w", t: "W", g: ["x"], l: ["works/y"], c: "hello world" })
  assert.deepEqual(d, {
    id: "works/w",
    slug: "works/w",
    title: "W",
    content: "hello world",
    tags: ["x"],
    links: ["works/y"],
  })
})

test("mergeTier adds new + replaces content by slug", () => {
  const store = new Map()
  const a = mergeTier(store, [{ s: "w1", t: "W1", g: [], l: [], c: "c0" }])
  assert.deepEqual(a, ["w1"])
  assert.equal(store.get("w1").content, "c0")
  const b = mergeTier(store, [{ s: "w1", c: "c1-richer" }]) // delta
  assert.deepEqual(b, ["w1"])
  assert.equal(store.get("w1").content, "c1-richer")
  assert.equal(store.get("w1").title, "W1") // preserved
})

test("clampStop caps mobile at 1", () => {
  assert.equal(clampStop(3, true), 1)
  assert.equal(clampStop(3, false), 3)
  assert.equal(clampStop(-1, false), 0)
  assert.equal(clampStop(NaN, false), 0)
})

test("labels + hints exist for 4 stops", () => {
  assert.equal(STOP_LABELS.length, 4)
  assert.match(stopHint(2), /chapter|atom|passage/i)
})

test("mergeResults: flex first, fuzzy fills, deduped, capped", () => {
  assert.deepEqual(mergeResults(["a", "b"], ["b", "c", "d"], 3), ["a", "b", "c"])
})

test("authorForDoc: prefers the author/<name> tag and prettifies it", () => {
  const d = entryToDoc({ s: "testi/austen/atomized/emma", t: "Emma", g: ["author/austen"], c: "" })
  assert.equal(authorForDoc(d), "Austen")
})

test("authorForDoc: falls back to the testi/<author>/… slug for atoms", () => {
  const d = entryToDoc({ s: "testi/belloc/atomized/x#chapter_1", t: "Chapter 1", g: [], c: "" })
  assert.equal(authorForDoc(d), "Belloc")
})

test("authorForDoc: prettifies underscored multi-word authors and returns empty otherwise", () => {
  assert.equal(
    authorForDoc(entryToDoc({ s: "testi/conan_doyle/atomized/x", t: "X", g: [], c: "" })),
    "Conan Doyle",
  )
  assert.equal(
    authorForDoc(entryToDoc({ s: "concepts/identity", t: "Identity", g: [], c: "" })),
    "",
  )
})

test("parseBooleanQuery: default OR splits terms into clauses", () => {
  const q = parseBooleanQuery("plato cave", "or")
  assert.equal(q.explicit, false)
  assert.deepEqual(
    q.clauses.map((c) => c.terms.map((t) => t.v)),
    [["plato"], ["cave"]],
  )
})

test("parseBooleanQuery: default AND keeps one clause", () => {
  const q = parseBooleanQuery("plato cave", "and")
  assert.deepEqual(q.clauses.map((c) => c.terms.map((t) => t.v)), [["plato", "cave"]])
})

test("parseBooleanQuery: explicit AND/OR and &&/||", () => {
  const q = parseBooleanQuery("plato AND cave OR aristotle")
  assert.equal(q.explicit, true)
  assert.deepEqual(
    q.clauses.map((c) => c.terms.map((t) => t.v)),
    [["plato", "cave"], ["aristotle"]],
  )
  assert.deepEqual(parseBooleanQuery("a && b || c").clauses.map((c) => c.terms.map((t) => t.v)), [
    ["a", "b"],
    ["c"],
  ])
})

test("parseBooleanQuery: & | and parentheses; lowercase and/or are words", () => {
  assert.deepEqual(
    parseBooleanQuery("(sea & shore) | dog").clauses.map((c) => c.terms.map((t) => t.v)),
    [["sea", "shore"], ["dog"]],
  )
  assert.deepEqual(
    parseBooleanQuery("(sea AND shore) OR dog").clauses.map((c) => c.terms.map((t) => t.v)),
    [["sea", "shore"], ["dog"]],
  )
  const words = parseBooleanQuery("sea and shore", "or")
  assert.equal(words.explicit, false)
  assert.deepEqual(
    words.clauses.map((c) => c.terms.map((t) => t.v)),
    [["sea"], ["and"], ["shore"]],
  )
  const mixed = parseBooleanQuery("bread and butter | jam")
  assert.deepEqual(
    mixed.clauses.map((c) => c.terms.map((t) => t.v)),
    [["bread", "and", "butter"], ["jam"]],
  )
})

test("docMatchesBool: AND requires every term, OR any clause", () => {
  const d = entryToDoc({ s: "x", t: "The Cave", c: "plato shadows", g: [] })
  assert.equal(docMatchesBool(d, parseBooleanQuery("plato AND cave", "or")), true)
  assert.equal(docMatchesBool(d, parseBooleanQuery("plato AND forms", "or")), false)
  assert.equal(docMatchesBool(d, parseBooleanQuery("forms OR cave", "and")), true)
  assert.deepEqual(queryTerms(parseBooleanQuery("a AND b OR c")), ["a", "b", "c"])
})

test("quoted phrases are exact; quoted word is not a substring", () => {
  const d = entryToDoc({ s: "x", t: "A flagship at sea", c: "the dog at sea barked", g: [] })
  assert.equal(docMatchesBool(d, parseBooleanQuery('"dog at sea"')), true)
  assert.equal(docMatchesBool(d, parseBooleanQuery('"cat at sea"')), false)
  assert.equal(docMatchesBool(d, parseBooleanQuery('"ship"')), false)
  assert.equal(docMatchesBool(d, parseBooleanQuery("ship")), true)
  assert.equal(docMatchesBool(d, parseBooleanQuery('"flagship"')), true)
})

test("intersectIds / unionIds", () => {
  assert.deepEqual(intersectIds([["a", "b", "c"], ["b", "c", "d"]]), ["b", "c"])
  assert.deepEqual(unionIds([["a", "b"], ["b", "c"]]), ["a", "b", "c"])
})

const hit = (
  slug: string,
  title: string,
  content: string,
  body = "",
  ordered = false,
  tags: string[] = [],
) => ({ id: slug, slug, title, content, tags, body, ordered })

test("splitFieldFilters pulls author= out of the boolean query", () => {
  const s = splitFieldFilters("democracy of the dead AND author=belloc")
  assert.deepEqual(s.filters, [{ field: "author", value: "belloc" }])
  assert.equal(s.text, "democracy of the dead")
  const leading = splitFieldFilters('author="Conan Doyle" AND sea')
  assert.equal(leading.text, "sea")
  assert.equal(leading.filters[0].value, "Conan Doyle")
  const kept = splitFieldFilters("sea AND author=belloc OR shore")
  assert.equal(kept.text, "sea OR shore")
  assert.equal(kept.filters[0].field, "author")
})

test("matchesFieldFilters: author= uses the tag, the slug, or the display name", () => {
  const atom = { slug: "testi/belloc/atomized/orthodoxy#chapter_04", tags: [] as string[] }
  assert.equal(matchesFieldFilters(atom, [{ field: "author", value: "belloc" }]), true)
  assert.equal(matchesFieldFilters(atom, [{ field: "author", value: "chesterton" }]), false)
  const tagged = { slug: "concepts/democracy", tags: ["author/belloc"] }
  assert.equal(matchesFieldFilters(tagged, [{ field: "author", value: "Belloc" }], "Hilaire Belloc"), true)
  assert.equal(
    matchesFieldFilters(
      { slug: "testi/conan_doyle/atomized/x", tags: [] },
      [{ field: "author", value: "conan doyle" }],
    ),
    true,
  )
  assert.equal(
    matchesFieldFilters({ slug: "x", tags: ["cluster/court"] }, [{ field: "tag", value: "court" }]),
    true,
  )
  assert.equal(
    matchesFieldFilters({ slug: "x", tags: ["cluster/court"] }, [{ field: "cluster", value: "court" }]),
    true,
  )
})

test("rankSearchHits: exact phrase before separated words, whole word only", () => {
  const ranked = rankSearchHits(
    [
      hit("separate", "A novel", "democracy and the dead", "democracy and the dead", true),
      hit("phrase", "A novel", "democracy of the dead", "democracy of the dead", true),
      hit("substring", "Season", "season", "season", true),
    ],
    "democracy of the dead",
  )
  assert.equal(ranked[0].item.slug, "phrase")
  assert.equal(ranked[0].label, "phrase")
  assert.equal(ranked.some((r) => r.item.slug === "substring"), false)
})

test("rankSearchHits: a short atom outranks and hides its parent work", () => {
  const work = "testi/belloc/atomized/orthodoxy"
  const ranked = rankSearchHits(
    [
      hit(work, "Orthodoxy", "democracy of the dead", "democracy of the dead ".repeat(40), true),
      hit(work + "#chapter_04", "Chapter 4", "democracy of the dead", "democracy of the dead", true),
      hit(work + "#chapter_08", "Chapter 8", "democracy of the dead " + "filler ".repeat(30), "democracy of the dead " + "filler ".repeat(30), true),
    ],
    "democracy of the dead",
  )
  assert.deepEqual(
    ranked.map((r) => r.item.slug),
    [work + "#chapter_04", work + "#chapter_08"],
  )
  assert.equal(ranked[0].rank, 1)
  assert.equal(ranked[1].rank, 2)
})

test("queryNeedsChapters: a phrase or an operator looks inside chapters", () => {
  assert.equal(queryNeedsChapters("democracy of the dead"), true)
  assert.equal(queryNeedsChapters('"democracy of the dead" OR belloc'), true)
  assert.equal(queryNeedsChapters("sea"), false)
})

test("rankSearchHits: a quoted phrase is not the same as the words apart, and OR stays a branch", () => {
  const ranked = rankSearchHits(
    [
      hit("split", "A novel", "democracy and the dead", "democracy and the dead", true),
      hit("phrase", "Ethics of Elfland", "democracy of\nthe dead", "It is the democracy of\nthe dead.", true),
      hit("name", "Belloc", "belloc", "belloc wrote a book", true),
    ],
    '"democracy of the dead" OR belloc',
  )
  assert.equal(ranked[0].item.slug, "phrase")
  assert.equal(ranked[0].label, "phrase")
  assert.equal(ranked.some((r) => r.item.slug === "name"), true)
  assert.equal(ranked.some((r) => r.item.slug === "split"), false)
})
