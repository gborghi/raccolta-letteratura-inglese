// Turn heading-only reading atoms into redirects to readable parts.
// The vault is never modified. Runs at the end of SPA preprocessing and can also
// migrate already generated content: node preprocess-toc.mjs [--dry-run] [--report file]
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { fileURLToPath } from "node:url"

const ATOM = /<span class="atom-split"[^>]*><\/span>/g
const LANG = /<span class="qlang-split"[^>]*><\/span>/
const POETRY = /form\/(?:poem|poetry|ballad|narrative_poem|lyric|sonnet|shakespearean_sonnet|petrarchan_sonnet|ode|pindaric_ode|elegy|epic|mock_epic|free_verse|blank_verse|heroic_couplet|hexameter_verse|conversation_poem|comic_verse_song|dirge|hymn|epigram|limerick|nursery_rhyme)/

export function parseAtoms(text) {
  const ms = [...text.matchAll(ATOM)]
  return ms.map((m, i) => {
    const end = i + 1 < ms.length ? ms[i + 1].index : text.length
    const attrs = Object.fromEntries([...m[0].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]))
    const segment = text.slice(m.index, end)
    const body = text.slice(m.index + m[0].length, end)
    const lm = body.match(LANG)
    return {
      marker: m[0], segment, body, index: i,
      id: attrs["data-atom"] || "",
      title: attrs["data-title"] || "",
      chapter: attrs["data-chapter"] || "",
      kind: attrs["data-kind"] || "",
      tags: attrs["data-tags"] || "",
      en: lm ? body.slice(0, lm.index) : body,
      it: lm ? body.slice(lm.index + lm[0].length) : null,
    }
  })
}

function plain(s) {
  return String(s || "")
    .replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, "$1")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
}
function norm(s) {
  return plain(s).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/&(?:amp|quot|#\d+|[a-z]+);/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}
function hasMedia(s) {
  return /!\[|<img\b|<svg\b|<iframe\b|<audio\b|<video\b|<figure\b/i.test(s || "")
}

// A title line, as opposed to a sentence or a line of verse.
function titleLine(raw) {
  let l = raw.trim()
  if (!l) return true
  if (/^#{1,6}\s/.test(l)) return true
  l = l.replace(/^(?:[-*+]\s+|\d+[.)]\s+(?=[A-Z]))/, "").replace(/^[*_\s>]+|[*_\s]+$/g, "")
  const letters = [...l].filter((c) => /\p{L}/u.test(c))
  if (!letters.length) return true
  if (/^(?:CHAPTER|CHAP\.?|BOOK|PART|ACT|SCENE|CAPITOLO|LIBRO|PARTE|CONTENTS|TABLE OF CONTENTS|LIST OF ILLUSTRATIONS|ILLUSTRATIONS)\b/i.test(l)) {
    const words = l.split(/\s+/)
    if (words.length <= 18 && l.length <= 150) {
      // Long chapter summaries can be prose; allow mostly capitalized summaries.
      const lower = letters.filter((c) => c !== c.toUpperCase()).length
      if (lower / letters.length < 0.82 || words.length <= 10) return true
    }
  }
  const upper = letters.filter((c) => c !== c.toLowerCase() && c === c.toUpperCase()).length
  if (upper / letters.length >= 0.7) return true
  if (l.length > 160) return false
  const words = l.split(/\s+/)
  // Remove trailing page numbers from contents entries.
  const noPage = l.replace(/\s{2,}\d+(?:\s*[-–]\s*\d+)?$/, "").replace(/\s+\d+$/, "")
  if (/[.!?]["'”’)\]]*$/.test(noPage) && !/^(?:[IVXLCDM]+|[A-Z])\.$/i.test(noPage)) {
    // Uppercase and chapter titles were handled above. A sentence ending here is text.
    return false
  }
  if (/^[|].*[|]$/.test(l)) return false
  const small = new Set(["a","an","the","of","in","on","at","to","for","and","or","by","with","from","as","is","into","upon","de","la","le","du","et","des","del","di"])
  const ws = noPage.match(/[\p{L}][\p{L}'’-]*/gu) || []
  const capitals = ws.filter((w) => /^\p{Lu}/u.test(w)).length
  const titleish = ws.filter((w) => /^\p{Lu}/u.test(w) || small.has(w.toLowerCase())).length
  if (ws.length >= 2 && titleish / ws.length >= 0.85 && capitals >= 1) return true
  return false
}

export function isHeadingOnly(a, context = {}) {
  if (hasMedia(a.en) || hasMedia(a.it)) return false
  const en = plain(a.en)
  const lines = en.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return !a.it || !plain(a.it).trim()
  if (a.kind === "scene" || /^\s*\|/m.test(en)) return false
  // Poems are often short and composed of unpunctuated or capitalized lines.
  // Only remove a poetic atom when it has contextual evidence of being a TOC.
  const linesAreTitles = lines.every(titleLine)
  return linesAreTitles
}

function labels(a) {
  const out = new Set()
  const add = (s) => {
    const n = norm(s)
    if (n && n.length > 2) out.add(n)
  }
  add(a.chapter)
  add(a.title.replace(/^.*?\s+—\s+/, ""))
  return [...out]
}
function roman(s) { return String(s).toUpperCase() }
function chapterKey(s) {
  const m = plain(s).match(/\b(chapter|chap\.?|book|part|act)\s+([ivxlcdm]+|\d+)\b/i)
  if (!m) return ""
  let n = m[2].toUpperCase()
  if (!/^\d+$/.test(n)) {
    const v = { I:1,V:5,X:10,L:50,C:100,D:500,M:100 }
    v.M=1000
    let sum=0
    for(let i=0;i<n.length;i++) sum += v[n[i]] < (v[n[i+1]]||0) ? -v[n[i]] : v[n[i]]
    n=String(sum)
  }
  return (m[1].toLowerCase().startsWith("chap") ? "chapter" : m[1].toLowerCase()) + " " + n
}

export function analyzeWork(text, slug = "") {
  const atoms = parseAtoms(text)
  const collection = /<div class="atom-reader"[^>]*data-collection=/.test(text)
  const candidates = new Set()
  const first = atoms[0]
  const frontText = atoms.slice(0, 3).map((a) => a.en).join("\n")
  const hasFrontContents = /(?:^|\n)\s*(?:#+\s*)?(?:contents|table of contents|contents of|indice)\s*:?\s*(?:\r?\n|$)/i.test(frontText)

  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i]
    if (!isHeadingOnly(a)) {
      continue
    }
    // Collections consist of standalone poems/letters; preserve every literary item.
    if (collection) {
      if (!plain(a.en).trim() && !plain(a.it || "").trim()) candidates.add(i)
      continue
    }
    const poetic = POETRY.test(a.tags) || /(?:poems|sonnets|verses|rhymes)/i.test(slug) || slug.includes("/long/")
    const blank = !plain(a.en).trim()
    if (blank) { candidates.add(i); continue }

    if (poetic && !(a.kind === "intro" && i === 0 && /\bcontents\b/i.test(a.en))) {
      // Decide poetic groups below using TOC context.
      continue
    }
    if (a.kind === "intro" && i !== 0 && !hasFrontContents) continue
    candidates.add(i)
  }

  // Poetic collections: their leading contents runs are uppercase lists explicitly
  // preceded by CONTENTS. Verse itself must remain readable.
  for (let i = 1; i < atoms.length && !collection; i++) {
    const a = atoms[i]
    if (candidates.has(i)) continue
    const poetic = POETRY.test(a.tags) || /(?:poems|sonnets|verses|rhymes)/i.test(slug) || slug.includes("/long/")
    if (!poetic || !hasFrontContents || !isHeadingOnly(a)) continue
    if (candidates.has(i - 1)) {
      const ls = plain(a.en).split(/\r?\n/).filter((l) => l.trim())
      if (ls.length >= 1 && ls.every((l) => {
        const cs = [...l].filter((c) => /\p{L}/u.test(c))
        return !cs.length || cs.filter((c) => c !== c.toLowerCase()).length / cs.length > .8
      })) candidates.add(i)
    }
  }

  // Extend a known contents run over its final mixed entry (e.g. frontispiece
  // caption). Preserve that entry's text by attaching it to the next readable part.
  const attached = new Set()
  for (let i = 1; i + 1 < atoms.length; i++) {
    const a = atoms[i]
    if (candidates.has(i) || !candidates.has(i - 1)) continue
    let run = 0
    for (let j = i - 1; j >= 0 && candidates.has(j); j--) run++
    if (run >= 2 && a.en.length < 1000 && /\bfrontispiece\b|\btitle\s*page\b|\blist of illustrations\b/i.test(a.en)) {
      candidates.add(i)
      attached.add(i)
    }
  }

  // Some contents entries consist of sentence-like chapter summaries. Include
  // short gaps bounded on both sides by an established contents run if they have
  // no long prose paragraph.
  for (let i = 1; i + 1 < atoms.length; i++) {
    if (candidates.has(i)) continue
    let before=0, after=0
    for(let j=i-1;j>=0 && candidates.has(j);j--)before++
    for(let j=i+1;j<atoms.length && candidates.has(j);j++)after++
    const a=atoms[i]
    if ((before >= 2 && after >= 1) || (before >= 1 && after >= 2)) {
      const ls=plain(a.en).split(/\r?\n/).filter(l=>l.trim())
      if(a.en.length<1800 && ls.every(l=>l.length<180) && !hasMedia(a.en) && !collection) candidates.add(i)
    }
  }

  // Contextual contents: an explicit CONTENTS heading identifies front matter
  // whose remaining lines are mostly a list. Preserve intros that also contain
  // a preface or other prose.
  const contentsHeading = /(?:^|\n)\s*(?:#+\s*)?[*_]*(?:contents|table of contents|contents of the volume|indice|list of illustrations)[*_]*\s*[.:]?\s*(?=\r?\n|$)/i;
  function proseParagraphs(text) {
    return plain(text).replace(/\r/g,'').split(/\n\s*\n/).filter(p=>{
      const ls=p.split('\n').map(l=>l.trim()).filter(Boolean);
      const joined=ls.join(' ');
      const words=joined.split(/\s+/);
      if(words.length<16)return false;
      const letters=[...joined].filter(c=>/\p{L}/u.test(c));
      const lower=letters.filter(c=>c!==c.toUpperCase()).length;
      return letters.length>0 && lower/letters.length>.65 && !ls.every(titleLine);
    });
  }
  if(atoms.length>1 && !collection) {
    const a=atoms[0];
    const it=a.it||'';
    if(a.kind==='intro' && !plain(a.en).trim() && plain(it).trim()) {
      // Some containers carry a second, Italian copy of the entire book.
      const n=norm(it);
      const other=atoms.slice(1).map(x=>norm(x.it||'')).join(' ');
      const long=plain(it).split(/\r?\n/).map(norm).filter(l=>l.length>100);
      if((long.length && long.every(l=>other.includes(l))) || other.includes(n) ||
         (n.length<100 && plain(it).trim().startsWith('#'))) candidates.add(0);
    }
    if(a.kind==='intro' && !hasMedia(a.en) && !hasMedia(a.it) && plain(a.en).trim()) {
      const ls=plain(a.en).split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
      const explicit=contentsHeading.test(plain(a.en));
      const titleCount=ls.filter(titleLine).length;
      const prose=proseParagraphs(a.en);
      if(explicit && prose.length===0 && ls.every(l=>l.length<=220) &&
         (titleCount>=ls.length*.45 || ls.length<=3)) candidates.add(0);
    }

    // Chapter summaries in a contents run may resemble sentences. Detect a run
    // using the surrounding contents and short, mostly title-like lines.
    for(let pass=0;pass<2;pass++) for(let i=1;i<atoms.length;i++) {
      if(candidates.has(i))continue;
      const x=atoms[i];
      if(hasMedia(x.en)||hasMedia(x.it)||!x.en.trim())continue;
      const prev=candidates.has(i-1), next=candidates.has(i+1);
      if(!prev&&!next)continue;
      let run=0;
      for(let j=i-1;j>=0&&candidates.has(j);j--)run++;
      for(let j=i+1;j<atoms.length&&candidates.has(j);j++)run++;
      if(run<2)continue;
      const ls=plain(x.en).split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
      if(x.en.length>1800 || ls.some(l=>l.length>300))continue;
      const first=ls[0]||'';
      const paginated=ls.filter(l=>/\S.{0,150}\s{2,}\d+\s*$/.test(l)||/_{2,}.*\d+$/.test(l));
      const italicPage=ls.filter(l=>/^[_*].+[_*]\s+\d+\s*$/.test(l));
      const chapterEntries=ls.filter(l=>/^(?:CHAPTER|CHAP\.?|BOOK)\s+(?:[IVXLCDM]+|\d+)\b/i.test(l));
      const poetic=POETRY.test(x.tags)||/(?:poems|sonnets|verses|rhymes)/i.test(slug);
      const upperLines=ls.filter(l=>{
        const cs=[...l].filter(c=>/\p{L}/u.test(c));
        return cs.length && cs.filter(c=>c!==c.toLowerCase()).length/cs.length>.8;
      });
      const isToc =
        (chapterEntries.length>=1 && (italicPage.length>0 || (chapterEntries.length>=2 && ls.every(l=>!proseParagraphs(l).length)))) ||
        (italicPage.length>0 && italicPage.length>=ls.length/3) ||
        (poetic && prev && upperLines.length>=ls.length-1 && ls.length<=5 && ls.every(l=>l.length<100)) ||
        ((prev&&next) && !poetic && proseParagraphs(x.en).length===0) ||
        (chapterEntries.length>0 && ls.length>1 && ls.slice(1).every(l=>titleLine(l)||/^[A-Z][^.!?]{0,100}$/.test(l)) && !proseParagraphs(x.en).length);
      if(isToc && (!poetic||upperLines.length>=ls.length-1))candidates.add(i);
    }
  }

  if (candidates.size >= atoms.length || atoms.length < 2) candidates.clear()
  const real = atoms.filter((_, i) => !candidates.has(i))
  const mapping = new Map()
  const headCache = new Map()
  for (const a of real) {
    const ls=plain(a.en).split(/\r?\n/).map(l=>l.trim()).filter(Boolean)
    const heads=[]
    for(let k=0;k<Math.min(6,ls.length);k++) {
      const l=ls[k]
      if(l.length>220)break
      if(k===0 || titleLine(l) || /^#/.test(l))heads.push(l)
      else {
        // A subtitle immediately below CHAPTER I may use sentence case.
        if(k>0 && chapterKey(ls[k-1]) && l.length<160)heads.push(l)
        else break
      }
    }
    const values=new Set(heads.map(norm))
    for(const l of labels(a))values.add(l)
    for(const l of heads) {
      const sub=l.replace(/^(?:chapter|chap\.?|book|part|[IVXLCDM]+)\s*(?:[IVXLCDM]+|\d+)?\s*[.:—–-]+\s*/i,'')
      if(sub!==l && norm(sub).length>3)values.add(norm(sub))
    }
    headCache.set(a.index,{values,chapters:heads.map(chapterKey).filter(Boolean)})
  }
  function nearest(i) {
    for(let j=i+1;j<atoms.length;j++)if(!candidates.has(j))return atoms[j]
    for(let j=i-1;j>=0;j--)if(!candidates.has(j))return atoms[j]
    return real[0]
  }

  // Keep part dividers, dedications and frontispiece text in the adjacent
  // readable part. Only redundant contents lists are omitted from the generated
  // page; everything remains untouched in the vault.
  const merge=new Set(attached)
  const sorted=[...candidates].sort((a,b)=>a-b)
  for(let q=0;q<sorted.length;) {
    let r=q
    while(r+1<sorted.length && sorted[r+1]===sorted[r]+1)r++
    const group=sorted.slice(q,r+1)
    const groupText=group.map(i=>atoms[i].en).join('\n')
    const explicit=contentsHeading.test(plain(groupText))
    const isContentsRun=explicit || group.filter(i=>atoms[i].kind!=='intro'&&plain(atoms[i].en).trim()).length>=3
    for(const i of group) {
      const a=atoms[i]
      if(!plain(a.en).trim())continue
      const initial=i===0&&a.kind==='intro'
      if(initial && (explicit || contentsHeading.test(plain(groupText))))continue
      if(!isContentsRun && (a.kind!=='intro' || /dedication|dedic/i.test(a.en)))merge.add(i)
      if(a.kind==='intro'&&i===0&&!isContentsRun)merge.add(i)
    }
    q=r+1
  }

  // Actual dedications are literary text, even when they follow the contents.
  for(const i of sorted) {
    const a=atoms[i];
    if(/dedication/i.test(a.id) && /^\s*#{0,2}\s*dedication\s*[.:]?\s*(?:\r?\n)/i.test(plain(a.en)))merge.add(i);
  }

  function cleanEntry(line) {
    return plain(line).trim()
      .replace(/^\s*(?:[-*+]\s+(?=\S)|\d+[.)]\s+(?=[A-Z]))/,'')
      .replace(/\s{2,}\d+(?:\s*[-–]\s*\d+)?\s*$/,'')
      .replace(/([_*])\s+\d+\s*$/,'$1')
      .replace(/^(.*?\S)\s+\d+\s*$/, (m,b)=>/^(?:chapter|book|part)\b/i.test(b)&&b.split(/\s+/).length<=2?m:b)
      .replace(/[*_#]/g,'').trim()
  }
  function findTargets(a, minIndex) {
    const ls=plain(a.en).split(/\r?\n/).map(l=>l.trim()).filter(Boolean).map(cleanEntry)
    const scores=new Map()
    const add=(r,score)=>{
      if(!r||r.kind==='intro'&&r.index!==0)return
      const adjusted=score+(r.index>=minIndex?2:0)
      scores.set(r,(Math.max(scores.get(r)||0,adjusted)))
    }
    const entries=[]
    ls.forEach((l,k)=>{
      entries.push({l,priority:k===0?3:2})
      const sub=l.replace(/^(?:chapter|chap\.?|book|part)\s+(?:[IVXLCDM]+|\d+)\s*[.:—–-]?\s*/i,'')
      if(sub!==l&&sub.trim())entries.push({l:sub.trim(),priority:k===0?3:2})
    })
    // The label of a TOC unit is usually the first or last entry in that unit.
    for(const l of labels(a))entries.push({l,priority:1})
    for(const e of entries) {
      const n=norm(e.l)
      if(n.length<4 || /^(?:contents|table of contents|the end|end|list of illustrations|chapter \w+|part \w+|book \w+)$/.test(n))continue
      for(const r of real) {
        if(r.kind==='intro')continue
        if(headCache.get(r.index).values.has(n))add(r,10+e.priority+(n.length>18?1:0))
      }
    }
    // Chapter numbers: only fall back when no descriptive title matched.
    if(!scores.size) {
      for(let k=0;k<ls.length;k++) {
        const ck=chapterKey(ls[k])
        if(!ck)continue
        for(const r of real) {
          if(r.kind==='intro')continue
          if(headCache.get(r.index).chapters.includes(ck))add(r,5)
        }
        if(scores.size)break
      }
    }
    let best=null,bestScore=-1
    for(const [r,score] of scores) {
      if(score>bestScore || (score===bestScore&&best&&r.index<best.index)) {best=r;bestScore=score}
    }
    return best
  }

  let minIndex=0
  let previous=-2
  for(const i of sorted) {
    const a=atoms[i]
    if(i!==previous+1)minIndex=0
    previous=i
    let target=null
    const structuralOnly=!plain(a.en).trim() || /^(?:contents|table of contents)$/.test(norm(a.en))
    if(attached.has(i)) {
      target=findTargets(a,minIndex)||nearest(i)
      // The adjoining front matter is preserved just before the following text.
    } else if(merge.has(i))target=nearest(i)
    else if(!structuralOnly) {
      if(a.kind==='intro'&&i===0) {
        // Opening a book should begin with its first readable part.
        target=nearest(i)
      } else target=findTargets(a,minIndex)
    }
    if(!target)target=nearest(i)
    if(target) {
      mapping.set(a.id,target.id)
      if(!merge.has(i)&&a.kind!=='intro')minIndex=Math.max(minIndex,target.index)
    }
  }
  return {atoms,candidates,mapping,attached,merge,real}
}

function walk(dir, out=[]) {
 if(!fs.existsSync(dir))return out
 for(const e of fs.readdirSync(dir,{withFileTypes:true})) {
   const p=path.join(dir,e.name)
   if(e.isDirectory())walk(p,out)
   else if(e.isFile())out.push(p)
 }
 return out
}

function escapeHtml(s) {
 return String(s).replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"<").replace(/>/g,">")
}
function unescapeHtml(s) {
 return String(s).replace(/&quot;/g,'"').replace(/&#34;/g,'"').replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&")
}
function union(a,b) {return [...new Set([...(a||[]),...(b||[])])]}
function setTags(marker,tags) {
 if(!tags.length)return marker
 const value='data-tags="'+escapeHtml(tags.join(","))+'"'
 if(/ data-tags="[^"]*"/.test(marker))return marker.replace(/ data-tags="[^"]*"/," "+value)
 return marker.replace(/><\/span>$/," "+value+"></span>")
}
export function transformWork(text,slug) {
 const r=analyzeWork(text,slug)
 if(!r.candidates.size)return {text,mapping:r.mapping,removed:0,entries:[]}
 const mount=text.match(/<div class="atom-reader"[^>]*><\/div>/)
 if(!mount)throw new Error("Missing atom reader: "+slug)
 const aliases={}
 const old=mount[0].match(/ data-aliases="([^"]*)"/)
 if(old)Object.assign(aliases,JSON.parse(unescapeHtml(old[1])))
 for(const [a,b] of Object.entries(aliases))if(r.mapping.has(b))aliases[a]=r.mapping.get(b)
 Object.assign(aliases,Object.fromEntries(r.mapping))

 const before=new Map(),after=new Map(),tags=new Map()
 for(const i of [...r.candidates].sort((a,b)=>a-b)) {
   const a=r.atoms[i]
   const targetId=r.mapping.get(a.id)
   if(!targetId)throw new Error("No redirect target in "+slug)
   tags.set(targetId,union(tags.get(targetId),a.tags.split(",").filter(Boolean)))
   if(!r.merge.has(i))continue
   let dest=r.atoms.find(x=>x.id===targetId)
   let en=a.en.trim(),it=a.it==null?null:a.it.trim()
   if(r.attached.has(i)) {
     dest=r.atoms.find(x=>x.index>i&&!r.candidates.has(x.index))||dest
     // Preserve only the frontispiece/caption, not the redundant contents lines.
     const splitTail=(s,pattern)=>{
       if(s==null)return null
       const ls=s.split(/\r?\n/)
       const at=ls.findIndex(l=>pattern.test(plain(l).trim()))
       return at<0?"":ls.slice(at).join("\n").trim()
     }
     en=splitTail(en,/^(?:the\s+(?:original\s+)?)?(?:frontispiece|title\s*page)\b/i)||en
     if(!/^(?:the\s+(?:original\s+)?)?(?:frontispiece|title\s*page)\b/i.test(en)) {
       const ls=a.en.split(/\r?\n/)
       const at=ls.findIndex(l=>/\b(?:frontispiece|title\s*page|list of illustrations)\b/i.test(plain(l)))
       if(at>=0)en=ls.slice(at).join("\n").trim()
     }
     it=splitTail(it,/frontespizio|frontespice|frontispizio|frontespiece|frontespizi|pagina del titolo|elenco delle illustrazioni|lista delle illustrazioni/i)||it
   }
   const store=dest.index<i?after:before
   if(!store.has(dest.id))store.set(dest.id,[])
   store.get(dest.id).push({en,it})
 }

 const first=text.search(/<span class="atom-split"/)
 let prefix=text.slice(0,first)
 const newMount=mount[0].replace(/(?: data-aliases="[^"]*")?><\/div>$/,' data-aliases="'+escapeHtml(JSON.stringify(aliases))+'">'+ "</div>")
 prefix=prefix.replace(mount[0],()=>newMount)
 const output=[]
 for(const a of r.real) {
   const pre=before.get(a.id)||[],post=after.get(a.id)||[]
   const mergedTags=union(a.tags.split(",").filter(Boolean),tags.get(a.id))
   const marker=setTags(a.marker,mergedTags)
   if(!pre.length&&!post.length) {
     output.push(marker+a.body)
     continue
   }
   const en=[...pre.map(x=>x.en),a.en.trim(),...post.map(x=>x.en)].filter(Boolean).join("\n\n")
   let segment=marker+"\n\n"+en+"\n\n"
   if(a.it!=null) {
     const it=[...pre.map(x=>x.it),a.it.trim(),...post.map(x=>x.it)].filter(Boolean).join("\n\n")
     segment+='<span class="qlang-split" data-lang="it"></span>\n\n'+it+"\n\n"
   } else if([...pre,...post].some(x=>x.it)) {
     // Keep the English fallback; don't create an Italian-only fragment.
   }
   output.push(segment)
 }
 return {
   text:prefix+output.join(""),
   mapping:r.mapping,removed:r.candidates.size,
   entries:[...r.candidates].sort((a,b)=>a-b).map(i=>({
     id:r.atoms[i].id,target:r.mapping.get(r.atoms[i].id),
     action:r.merge.has(i)?"merged":"removed",
     kind:r.atoms[i].kind,empty:!plain(r.atoms[i].en).trim()
   })),
 }
}

// Distinct letters can have the same slug. Give every occurrence a stable,
// unique reading id. Keep the last occurrence under the old id, because that is
// the letter existing links displayed before this change.
export function uniquifyDuplicates(text) {
 const atoms=parseAtoms(text)
 const counts=new Map()
 for(const a of atoms)counts.set(a.id,(counts.get(a.id)||0)+1)
 if(![...counts.values()].some(n=>n>1))return {text,count:0}
 const used=new Set(atoms.map(a=>a.id))
 const seen=new Map()
 let count=0
 const body=atoms.map(a=>{
   const n=(seen.get(a.id)||0)+1
   seen.set(a.id,n)
   if(counts.get(a.id)===1||n===counts.get(a.id))return a.segment
   // Preserve the last occurrence's id: existing links previously displayed it.
   let id=a.id+"_copy_"+n
   while(used.has(id))id+="x"
   used.add(id);count++
   return a.marker.replace(/data-atom="[^"]*"/,()=> 'data-atom="'+escapeHtml(id)+'"')+a.body
 })
 const first=text.search(/<span class="atom-split"/)
 return {text:text.slice(0,first)+body.join(""),count}
}

function linkRegex() {
 // Slugs can contain parentheses, e.g. titles; stop at whitespace and delimiters.
 return /testi\/[^\s#"'<>\[\]\n]+#[^\s"<>\]\)\|\\&,;]+/g
}
function replaceLinks(s,mapping) {
 if(!s.includes("testi/")||!s.includes("#"))return s
 return s.replace(linkRegex(),m=>{
   if(mapping.has(m))return mapping.get(m)
   // A trailing punctuation mark is not part of the fragment.
   const clean=m.replace(/[.:]+$/,"")
   if(clean!==m&&mapping.has(clean))return mapping.get(clean)+m.slice(clean.length)
   return m
 })
}

const AXES=["topoi","archetypes","motifs","concepts","forms","histrefs","settings","characters","clusters"]
function rowKey(row) {
 if(!row||typeof row!=="object"||Array.isArray(row))return null
 for(const k of ["href","frag","slug","id"])if(typeof row[k]==="string")return {k,value:row[k]}
 return null
}

export function cleanReadingContent(root=path.dirname(fileURLToPath(import.meta.url)),options={}) {
 const content=path.join(root,"content")
 const mapping=new Map()
 const report={works:[],totalWorks:0,totalAtoms:0,duplicates:[]}
 const writes=new Map()
 const targetInfo=new Map()

 for(const p of walk(path.join(content,"testi")).filter(p=>p.endsWith(".md")).sort()) {
   const slug=path.relative(content,p).split(path.sep).join("/").replace(/\.md$/,"")
   const original=fs.readFileSync(p,"utf8")
   const t=transformWork(original,slug)
   const d=uniquifyDuplicates(t.text)
   if(d.count)report.duplicates.push({work:slug,count:d.count})
   if(t.removed) {
     report.works.push({work:slug,removed:t.removed,entries:t.entries})
     report.totalWorks++;report.totalAtoms+=t.removed
     for(const [a,b] of t.mapping)mapping.set(slug+"#"+a,slug+"#"+b)
   }
   if(d.text!==original)writes.set(p,d.text)
 }
 // Resolve mappings against any previously stored aliases, making reruns able to
 // repair references left by older preprocessing steps.
 for(const p of walk(path.join(content,"testi")).filter(p=>p.endsWith(".md"))) {
   const text=writes.get(p)||fs.readFileSync(p,"utf8")
   const mount=text.match(/<div class="atom-reader"[^>]*>/)
   const al=mount?.[0].match(/ data-aliases="([^"]*)"/)
   if(!al)continue
   const slug=path.relative(content,p).split(path.sep).join("/").replace(/\.md$/,"")
   const atoms=parseAtoms(text)
   const existing=new Set(atoms.map(a=>a.id))
   for(const [a,b] of Object.entries(JSON.parse(unescapeHtml(al[1])))) {
     if(!existing.has(a)&&existing.has(b))mapping.set(slug+"#"+a,slug+"#"+b)
     if(existing.has(b)) {
       const target=atoms.find(x=>x.id===b)
       targetInfo.set(slug+"#"+b,target)
     }
   }
 }
 if(!mapping.size) {
   if(!options.dryRun)for(const [p,t] of writes)fs.writeFileSync(p,t)
   report.changedFiles=[...writes.keys()].map(p=>path.relative(root,p))
   return report
 }

 const primaryLists=new Set([
   "quartz/static/excerpts.json","quartz/static/index_leaf.json",
   "data/leaf_atoms.json","data/leaf_linkless.json"
 ])
 const primaryDicts=new Set([
   "data/atom_search.json","data/atom_search.json.gz","quartz/static/excerpts_kw.json"
 ])

 // Work out transferred tags from all removed search entries.
 const transferred=new Map()
 for(const [from,to] of mapping) {
   // Tags were already transferred onto the reading page.
   const target=targetInfo.get(to)
   if(target)transferred.set(to,(target.tags||"").split(",").filter(Boolean))
 }

 function generic(v) {
   if(typeof v==="string")return replaceLinks(v,mapping)
   if(Array.isArray(v)) {
     let changed=false
     const out=v.map(x=>{const y=generic(x);if(y!==x&&typeof x!=="object")changed=true;return y})
     // Deduplicate related-chapter entries that now point to the same chapter.
     const seen=new Set()
     const filtered=[]
     for(let i=0;i<out.length;i++) {
       const x=out[i],orig=v[i]
       if(x&&typeof x==="object"&&!Array.isArray(x)&&typeof x.href==="string") {
         const k=x.href
         if(seen.has(k)) {
           const previous=filtered.find(y=>y&&typeof y==="object"&&y.href===k)
           if(previous && ("shared" in x || "plot" in x))continue
         }
         seen.add(k)
       }
       filtered.push(x)
     }
     return filtered
   }
   if(v&&typeof v==="object") {
     const out={}
     // Keep canonical target entries first in value priority, preserving order otherwise.
     for(const [k,val] of Object.entries(v)) {
       const nk=replaceLinks(k,mapping)
       const nv=generic(val)
       if(Object.prototype.hasOwnProperty.call(out,nk)) {
         if(Array.isArray(out[nk])&&Array.isArray(nv)) {
           const seen=new Set(out[nk].map(x=>JSON.stringify(x)))
           out[nk]=[...out[nk],...nv.filter(x=>!seen.has(JSON.stringify(x)))]
         } else if(!mapping.has(k))out[nk]=nv
       } else Object.defineProperty(out,nk,{value:nv,enumerable:true,writable:true,configurable:true})
     }
     return out
   }
   return v
 }

 // Content pages.
 for(const p of walk(content).filter(p=>p.endsWith(".md"))) {
   const original=writes.get(p)||fs.readFileSync(p,"utf8")
   let next=replaceLinks(original,mapping)
   if(next!==original) {
     const oldLines=original.split("\n")
     const lines=next.split("\n")
     const seen=new Set()
     if(lines.length===oldLines.length) {
       const keep=[]
       // Only remove duplicate navigation-list entries created by remapping.
       for(let i=0;i<lines.length;i++)if(/^\s*[-*]\s+/.test(lines[i])) {
         // Remember canonical, unchanged entries too.
         if(oldLines[i]===lines[i])seen.add(lines[i])
       }
       const used=new Set(seen)
       for(let i=0;i<lines.length;i++) {
         const l=lines[i]
         if(l!==oldLines[i]&&/^\s*[-*]\s+/.test(l)) {
           if(used.has(l))continue
           used.add(l)
         }
         keep.push(l)
       }
       next=keep.join("\n")
     }
   }
   if(next!==fs.readFileSync(p,"utf8"))writes.set(p,next)
 }

 const indexFiles=[
   ...walk(path.join(root,"quartz","static")),
   ...["atom_search.json","atom_search.json.gz","leaf_atoms.json","leaf_linkless.json","redirects.json"]
      .map(f=>path.join(root,"data",f)).filter(p=>fs.existsSync(p))
 ].filter(p=>/\.json(?:\.gz)?$/.test(p))

 for(const p of indexFiles) {
   const rel=path.relative(root,p).split(path.sep).join("/")
   const bytes=fs.readFileSync(p)
   const raw=(p.endsWith(".gz")?zlib.gunzipSync(bytes):bytes).toString("utf8")
   if(!raw.includes("testi/"))continue
   let data
   try{data=JSON.parse(raw)}catch{continue}
   let changed=false
   let next
   if(rel==="quartz/static/semantic/meta.json") {
     // Keep vector rows aligned: map each obsolete id to its readable destination.
     next=data
     const targets=new Map()
     data.ids.forEach((id,i)=>{if(!mapping.has(id)&&!targets.has(id))targets.set(id,i)})
     const remapped=new Map()
     data.ids.forEach((id,i)=>{
       if(mapping.has(id)) {
         const target=mapping.get(id)
         remapped.set(i,target)
         data.ids[i]=target
         changed=true
       }
     })
     if(changed) {
       const canonicalRows=new Map()
       for(const row of data.rows) {
         if(!remapped.has(row[0])&&row[1]===0&&!canonicalRows.has(data.ids[row[0]]))canonicalRows.set(data.ids[row[0]],row)
       }
       for(const row of data.rows)if(remapped.has(row[0])) {
         const target=remapped.get(row[0])
         const c=canonicalRows.get(target)
         const info=targetInfo.get(target)
         if(c){row[2]=c[2];row[4]=c[4]}
         else if(info){row[2]=unescapeHtml(info.title);row[4]=""}
       }
     }
   } else if(primaryLists.has(rel)&&Array.isArray(data)) {
     next=data
     changed=data.some(x=>{const k=rowKey(x);return k&&mapping.has(k.value)})
     if(changed) {
       const result=[]
       const byTarget=new Map()
       for(const row of data) {
         const k=rowKey(row)
         if(!k||!mapping.has(k.value)) {
           result.push(row)
           if(k&&!byTarget.has(k.value))byTarget.set(k.value,row)
         }
       }
       for(const row of data) {
         const k=rowKey(row)
         if(!k||!mapping.has(k.value))continue
         const to=mapping.get(k.value)
         const target=byTarget.get(to)
         if(target) {
           if(AXES.some(a=>Array.isArray(row[a]))) {
             for(const a of AXES)if(Array.isArray(row[a])||Array.isArray(target[a]))target[a]=union(Array.isArray(target[a])?target[a]:[],Array.isArray(row[a])?row[a]:[])
             if("nconnections" in target)target.nconnections=AXES.filter(a=>a!=="clusters").reduce((n,a)=>n+(target[a]?.length||0),0)
           }
         } else {
           const info=targetInfo.get(to)
           const copy={...row,[k.value&&k.k]:to}
           if(info) {
             if("title" in copy)copy.title=unescapeHtml(info.title)
             if("unitType" in copy)copy.unitType=info.kind
             if("len" in copy)copy.len=plain(info.en).trim().length
           }
           result.push(copy);byTarget.set(to,copy)
         }
       }
       next=generic(result)
     }
   } else if(primaryDicts.has(rel)&&data&&typeof data==="object") {
     changed=Object.keys(data).some(k=>mapping.has(k))
     next=data
     if(changed) {
       next=Object.fromEntries(Object.entries(data).filter(([k])=>!mapping.has(k)))
       for(const [from,to] of mapping) {
         if(!(from in data))continue
         if(to in next) {
           const a=data[from],b=next[to]
           if(a&&b&&typeof a==="object"&&typeof b==="object"&&(Array.isArray(a.tags)||Array.isArray(b.tags)))
             b.tags=union(b.tags,a.tags)
         } else {
           const info=targetInfo.get(to)
           const old=data[from]
           if(old&&typeof old==="object"&&info)next[to]={...old,title:unescapeHtml(info.title),text:plain(info.en).replace(/\s+/g," ").trim()}
           else next[to]=old
         }
       }
       next=generic(next)
     }
   } else {
     const replaced=replaceLinks(raw,mapping)
     changed=replaced!==raw
     next=changed?generic(data):data
   }
   if(changed) {
     const indent=raw.match(/^\s*[\[{]\s*\n( +)/)?.[1]
     const newline=raw.endsWith("\n")?"\n":""
     const serialized=JSON.stringify(next,null,indent||undefined)+ (indent?newline:"")
     writes.set(p,p.endsWith(".gz")?zlib.gzipSync(Buffer.from(serialized)):serialized+(p.endsWith(".gz")?"":""))
   }
 }
 if(!options.dryRun)for(const [p,t] of writes)fs.writeFileSync(p,t)
 report.changedFiles=[...writes.keys()].map(p=>path.relative(root,p).split(path.sep).join("/"))
 return report
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
 const args=process.argv.slice(2)
 const root=path.dirname(fileURLToPath(import.meta.url))
 const report=cleanReadingContent(root,{dryRun:args.includes("--dry-run")||args.includes("--analyze")})
 const ri=args.indexOf("--report")
 if(ri>=0&&args[ri+1])fs.writeFileSync(args[ri+1],JSON.stringify(report,null,2))
 console.log("reading content: "+report.totalAtoms+" heading-only or empty parts in "+report.totalWorks+
   " works; "+report.duplicates.reduce((n,d)=>n+d.count,0)+" duplicate ids made unique; "+
   report.changedFiles.length+" files changed")
}
