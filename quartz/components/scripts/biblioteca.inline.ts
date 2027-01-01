
// Biblioteca calda — reading aids added by the chosen design (31 Dec 2026):
// quick links in the navigation column, text-size control and close button in the
// work contents, reading-progress bar and percentage, previous/next cards at the
// end of each part, and the Graph View moved to a compact button in the
// navigation column. Nothing here changes content or links.
const root = document.documentElement

function mountQuickNav() {
  const left = document.querySelector<HTMLElement>("#quartz-body > .sidebar.left")
  if (!left || left.querySelector(".rd-quick")) return
  const nav = document.createElement("nav")
  nav.className = "rd-quick"
  nav.setAttribute("aria-label", "Main navigation")
  const source: [string, string][] = [
    ["opere", "Works"],
    ["brani", "Excerpts"],
    ["cerca", "Search"],
    ["naviga", "Navigate"],
  ]
  const here = location.pathname.replace(/\/$/, "")
  for (const [slug, label] of source) {
    const a = document.createElement("a")
    a.href = "/" + slug
    a.textContent = label
    if (here === "/" + slug || here.endsWith("/" + slug)) a.setAttribute("aria-current", "page")
    nav.append(a)
  }
  const explorer = left.querySelector(".explorer")
  if (explorer) left.insertBefore(nav, explorer)
  else left.append(nav)
}

// Graph View: keep the component (and its behaviour) but park it, compact, at the
// bottom of the navigation column.
function mountGraph() {
  const left = document.querySelector<HTMLElement>("#quartz-body > .sidebar.left")
  const graph = document.querySelector<HTMLElement>(".graph")
  if (!left || !graph || graph.classList.contains("bc-graph-compact")) return
  graph.classList.add("bc-graph-compact")
  left.append(graph)
}

function mountReader() {
  const reader = document.querySelector<HTMLElement>(".atom-reader")
  if (!reader) return
  const crumb = reader.querySelector<HTMLElement>(".ar-crumb")
  if (!crumb) return
  if (reader.dataset.bcMounted) return
  reader.dataset.bcMounted = "1"

  const toc = reader.querySelector<HTMLElement>(".ar-toc")
  if (toc && !toc.querySelector(".rd-tools")) {
    const close = document.createElement("button")
    close.type = "button"
    close.className = "rd-close-toc"
    close.textContent = "Close contents ×"
    close.addEventListener("click", () => {
      const shell = reader.querySelector(".ar-shell")
      shell?.classList.remove("toc-open")
      shell?.classList.add("toc-closed")
      const reopen = reader.querySelector<HTMLButtonElement>(".ar-tocbtn")
      if (reopen) {
        reopen.setAttribute("aria-expanded", "false")
        reopen.title = "Open contents"
        reopen.setAttribute("aria-label", "Open contents")
      }
    })
    toc.prepend(close)
    const tools = document.createElement("div")
    tools.className = "rd-tools"
    tools.innerHTML =
      '<span>Text size</span><span><button type="button" data-size="-1" aria-label="Decrease text size">A−</button> <button type="button" data-size="1" aria-label="Increase text size">A+</button></span>'
    toc.append(tools)
    tools.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button")
      if (!b) return
      const cur = Number(root.dataset.bcSize || "0")
      const delta = Math.max(-2, Math.min(4, cur + Number(b.dataset.size)))
      root.dataset.bcSize = String(delta)
      applySize()
    })
  }

  const end = document.createElement("div")
  end.className = "rd-endnav"
  end.innerHTML =
    '<button type="button" data-dir="prev"><small>← Previous</small><span></span></button><button type="button" data-dir="next"><small>Next →</small><span></span></button>'
  reader.append(end)
  end.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null
    if (!b || b.disabled) return
    reader.querySelector<HTMLButtonElement>(".ar-" + b.dataset.dir)?.click()
  })

  let progress = document.querySelector<HTMLElement>(".rd-progress-wrap")
  if (!progress) {
    progress = document.createElement("div")
    progress.className = "rd-progress-wrap"
    progress.setAttribute("role", "progressbar")
    progress.setAttribute("aria-label", "Reading progress in this part")
    progress.setAttribute("aria-valuemin", "0")
    progress.setAttribute("aria-valuemax", "100")
    progress.innerHTML = '<div class="rd-progress"></div>'
    document.body.append(progress)
  }
  const percent = document.createElement("span")
  percent.className = "rd-percent"
  const bar = reader.querySelector<HTMLElement>(".ar-bar")
  const anchor = bar?.querySelector(".ar-lang") || bar?.querySelector(".ar-pager")
  if (anchor) anchor.before(percent)
  else bar?.append(percent)

  function update() {
    const pane = reader!.querySelector<HTMLElement>(".ar-pane")
    if (!pane || !progress) return
    const r = pane.getBoundingClientRect()
    const distance = Math.max(1, r.height - window.innerHeight + 100)
    const p = Math.round(Math.max(0, Math.min(1, (100 - r.top) / distance)) * 100)
    ;(progress.firstElementChild as HTMLElement).style.width = p + "%"
    progress.setAttribute("aria-valuenow", String(p))
    percent.textContent = p + "%"
    percent.title = "Progress in this part: " + p + "%"
    const links = [...reader!.querySelectorAll<HTMLElement>(".ar-toc-link")]
    const active = links.findIndex((l) => l.classList.contains("active"))
    for (const b of end.querySelectorAll<HTMLButtonElement>("button")) {
      const dir = b.dataset.dir
      b.disabled = !!reader!.querySelector<HTMLButtonElement>(".ar-" + dir)?.disabled
      const target = active >= 0 ? links[active + (dir === "prev" ? -1 : 1)] : null
      const span = b.querySelector("span")!
      span.textContent = target ? target.textContent : dir === "prev" ? "Previous part" : "Next part"
    }
  }
  let queued = false
  function schedule() {
    if (!queued) {
      queued = true
      requestAnimationFrame(() => {
        queued = false
        update()
      })
    }
  }
  window.addEventListener("scroll", schedule, { passive: true })
  window.addEventListener("resize", schedule)
  window.addEventListener("hashchange", schedule)
  new MutationObserver(schedule).observe(crumb, { childList: true, subtree: true })
  reader.addEventListener("click", () => setTimeout(update, 50))
  update()
}

function applySize() {
  const delta = Number(root.dataset.bcSize || "0")
  if (!delta) {
    root.style.removeProperty("--bc-fontsize")
    root.style.removeProperty("--bc-mobile-fontsize")
    return
  }
  root.style.setProperty("--bc-fontsize", 18 + delta * 1.5 + "px")
  root.style.setProperty("--bc-mobile-fontsize", 17 + delta * 1.5 + "px")
}

function mount() {
  if (!document.body) return
  mountQuickNav()
  mountGraph()
  mountReader()
  applySize()
  // progress bar only makes sense on a reading page
  const pw = document.querySelector<HTMLElement>(".rd-progress-wrap")
  if (pw) pw.style.display = document.querySelector(".atom-reader") ? "" : "none"
}

document.addEventListener("nav", () => {
  // SPA navigation between site pages replaces the body: remount.
  setTimeout(mount, 0)
  setTimeout(mount, 150)
})
document.addEventListener("DOMContentLoaded", mount)
window.addEventListener("load", mount)
window.addEventListener("click", (e) => {
  const t = e.target as HTMLElement
  if (t.closest(".mobile-explorer")) document.querySelector(".ar-shell")?.classList.remove("toc-open")
  if (!t.closest(".ar-tocbtn") && !t.closest(".ar-toc"))
    document.querySelector(".ar-shell")?.classList.remove("toc-open")
})
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.querySelector(".ar-shell")?.classList.remove("toc-open")
})
// The reader builds its bar asynchronously after load.
new MutationObserver(() => mount()).observe(document.documentElement, { childList: true, subtree: true })
mount()
