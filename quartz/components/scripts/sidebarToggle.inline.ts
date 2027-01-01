// Global left-sidebar open/close — one reliable toggle for the whole site.
//
// Quartz's own Explorer toggles (desktop fold + mobile hamburger) are inert in this
// build, and the reading-page drawer used to overlay/dim the page (hiding the reader's
// own chapter TOC). This owns the behaviour, in three breakpoint-dependent modes because
// each surface has a different sensible target and default:
//
//   • desktop, normal page (>=800px, no reader): the left sidebar is a static column,
//     SHOWN by default. The fixed ☰/✕ collapses the whole column (body.left-collapsed)
//     to widen the reading area, and reopens it.
//   • desktop, reading page (>=800px, body.reading-page): the sidebar is HIDDEN by
//     default. The toggle reveals it (body.left-open) which — per custom.scss — squeezes
//     the page right (the reader's chapter TOC stays visible), it does not overlay.
//   • mobile (<800px, any page): the sidebar is the top bar (title/search/icons) which
//     must stay reachable, so only the Explorer nav collapses. The existing core
//     hamburger (whose own handler is dead) gets a working handler toggling
//     body.explorer-open, shown as an overlay drawer with a scrim.
//
// Close affordances for the mobile overlay: the hamburger again, Escape, click-outside.

const OVERLAY_MAX = 800 // px; below this the sidebar top bar stays and only .explorer toggles

const body = () => document.body
const has = (c: string) => body().classList.contains(c)

function overlayMode(): boolean {
  return window.matchMedia(`(max-width: ${OVERLAY_MAX - 0.02}px)`).matches
}
function readingPage(): boolean {
  return has("reading-page")
}

type Mode = "mobile" | "reading" | "desktop"
function mode(): Mode {
  if (overlayMode()) return "mobile"
  return readingPage() ? "reading" : "desktop"
}

function isOpen(): boolean {
  switch (mode()) {
    case "mobile":
      return has("explorer-open")
    default:
      // One class for both reading pages and normal pages. biblioteca.scss hides
      // the column on rd-left-hidden; left-open / left-collapsed do not, so the
      // button label and the click used to disagree with what was on screen.
      return !has("rd-left-hidden")
  }
}

function setOpen(open: boolean): void {
  const cl = body().classList
  if (mode() === "mobile") {
    cl.toggle("explorer-open", open)
  } else {
    cl.toggle("rd-left-hidden", !open)
    cl.remove("left-collapsed")
    cl.remove("left-open")
  }
}

let toggleBtn: HTMLButtonElement | null = null

function syncChrome(): void {
  const open = isOpen()
  // body.nav-open lets the fixed toggle move to the sidebar's top-right corner while
  // open (clear of the title) and back to the screen corner while closed — see
  // custom.scss. toggle(force) is idempotent, so this does not retrigger the observer.
  document.body.classList.toggle("nav-open", open)
  if (toggleBtn) {
    toggleBtn.innerHTML = open ? "&#10005;" : "&#9776;" // ✕ / ☰
    toggleBtn.setAttribute("aria-expanded", String(open))
    toggleBtn.title = open ? "Close the side menu" : "Open the side menu"
  }
  document
    .querySelectorAll<HTMLButtonElement>(".explorer-toggle")
    .forEach((b) => b.setAttribute("aria-expanded", String(open)))
}

let wired = false
function wireOnce(): void {
  if (wired) return
  wired = true

  // Fixed desktop toggle (hidden < OVERLAY_MAX via CSS). Collapses/expands the column.
  toggleBtn = document.createElement("button")
  toggleBtn.type = "button"
  toggleBtn.className = "site-nav-toggle"
  toggleBtn.setAttribute("aria-label", "Open or close the side menu")
  // The button is JS-only (never present in fetched HTML), so spa.inline.ts's
  // micromorph(document.body, html.body) would remove it on the next client-side
  // navigation as an unmatched body child. data-persist protects it, mirroring
  // route-announcer; init() below also defensively re-appends it as belt-and-suspenders.
  toggleBtn.dataset.persist = ""
  toggleBtn.addEventListener("click", (e) => {
    e.stopPropagation()
    setOpen(!isOpen())
  })
  body().appendChild(toggleBtn)

  // The Explorer heading has its own handler that folds the tree. Do not also
  // toggle the whole column from that click: one press then did both, and the
  // label ended up saying the opposite of the column.
  document.addEventListener("click", (e) => {
    const t = e.target as HTMLElement
    if (t.closest?.(".mobile-explorer")) {
      e.stopPropagation()
      setOpen(!isOpen())
    }
  })

  // Escape closes the mobile overlay.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && mode() === "mobile" && isOpen()) setOpen(false)
  })

  // Click outside the open mobile overlay closes it.
  document.addEventListener("click", (e) => {
    if (mode() !== "mobile" || !isOpen()) return
    const t = e.target as HTMLElement
    if (t.closest?.(".explorer") || t.closest?.(".sidebar.left") || t.closest?.(".site-nav-toggle"))
      return
    setOpen(false)
  })

  // Keep the toggle glyph honest no matter who flips the state classes.
  new MutationObserver(syncChrome).observe(body(), {
    attributes: true,
    attributeFilter: ["class"],
  })
}

function init(): void {
  wireOnce()
  // Belt-and-suspenders: if micromorph ever dropped the persisted button anyway,
  // re-append it (mirrors spa.inline.ts's loadingBar defensive re-append).
  if (toggleBtn && !document.body.contains(toggleBtn)) body().appendChild(toggleBtn)
  // Each navigation may change page type (atomRouter sets body.reading-page). Reset the
  // transient open-states to each mode's default so the toggle starts predictable.
  body().classList.remove("explorer-open", "left-collapsed", "left-open")
  if (readingPage()) body().classList.add("rd-left-hidden")
  else body().classList.remove("rd-left-hidden")
  syncChrome()
}

document.addEventListener("nav", init)
init()
