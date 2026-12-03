"use client"

/*
 * The ⌘K search palette and the header button that opens it (it looks like a search field).
 *
 * People, mints, collections, denominations and subjects are matched here in the browser, from an index fetched once when
 * the browser is idle (lib/search.ts getSearchIndex), so they appear as you type. Coin types are
 * matched by catalogue number on the server (/api/search.json) when the query ends in a number:
 * "RIC II 22", "trajan 2", "rrc 494/23".
 */
import * as React from "react"
import { navigate } from "astro:transitions/client"
import { defaultFilter } from "cmdk"
import { SearchIcon, XIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { CommandDialog, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { InputGroupAddon } from "@/components/ui/input-group"
import { Kbd } from "@/components/ui/kbd"
import type { SearchIndex, SearchItem, TypeHit } from "@/lib/search"
import { asksForNumber, nameScore, nameWords } from "@/lib/searchQuery"
import basemaps from "@/lib/basemaps.generated.json"

const PAGES: SearchItem[] = [
  { name: "Collections", href: "/collections" },
  { name: "People", href: "/people" },
  { name: "Mints", href: "/mints" },
  { name: "Denominations", href: "/denominations" },
  { name: "Subjects", href: "/subjects" },
  { name: "Home", href: "/" },
].map((p) => ({ ...p, meta: "", n: 0, thumb: null }))

const LIMITS = { types: 8, people: 5, mints: 4, denominations: 4, subjects: 4, collections: 3, pages: 4 }
const DEBOUNCE_MS = 150

/* ---- phones ---- */

/* Below md the palette is a full-screen sheet; keep in step with the max-md: classes below. */
const PHONE = "(max-width: 767.98px)"

function usePhone(): boolean {
  const [phone, setPhone] = React.useState(false)
  React.useEffect(() => {
    const mq = window.matchMedia(PHONE)
    const update = () => setPhone(mq.matches)
    update()
    mq.addEventListener("change", update)
    return () => mq.removeEventListener("change", update)
  }, [])
  return phone
}

/*
 * The part of the screen the on-screen keyboard leaves, as --search-top and --search-h for the sheet.
 * iOS shrinks neither vh nor dvh for the keyboard, so a sheet sized by them runs on under it;
 * visualViewport is the part you can see.
 */
function useVisibleViewport(active: boolean) {
  React.useEffect(() => {
    const vv = window.visualViewport
    if (!active || !vv) return
    const root = document.documentElement
    const update = () => {
      root.style.setProperty("--search-top", `${vv.offsetTop}px`)
      root.style.setProperty("--search-h", `${vv.height}px`)
    }
    update()
    vv.addEventListener("resize", update)
    vv.addEventListener("scroll", update)
    return () => {
      vv.removeEventListener("resize", update)
      vv.removeEventListener("scroll", update)
      root.style.removeProperty("--search-top")
      root.style.removeProperty("--search-h")
    }
  }, [active])
}

/* ---- recent searches: kept in this browser, shown on phones in place of "Go to" ---- */

type Kind = keyof typeof LIMITS
type Recent = SearchItem & { kind: Kind }
const RECENT_KEY = "solidi:recent-searches"
const RECENT_MAX = 5

function readRecents(): Recent[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]")
    if (!Array.isArray(list)) return []
    return list.filter((r): r is Recent => typeof r?.href === "string" && typeof r?.name === "string").slice(0, RECENT_MAX)
  } catch {
    return []
  }
}

function writeRecents(list: Recent[]) {
  try {
    if (list.length) localStorage.setItem(RECENT_KEY, JSON.stringify(list))
    else localStorage.removeItem(RECENT_KEY)
  } catch {
    /* storage blocked: recents just aren't kept */
  }
}

/* ---- data ---- */

let indexRequest: Promise<SearchIndex> | null = null
function loadIndex(): Promise<SearchIndex> {
  indexRequest ??= fetch("/api/search-index.json")
    .then((r) => {
      if (!r.ok) throw new Error(`Search index: ${r.status}`)
      return r.json() as Promise<SearchIndex>
    })
    .catch((err) => {
      indexRequest = null
      throw err
    })
  return indexRequest
}

function useSearchIndex(open: boolean): SearchIndex | null {
  const [index, setIndex] = React.useState<SearchIndex | null>(null)
  const load = React.useCallback(() => {
    loadIndex().then(setIndex, () => {})
  }, [])
  React.useEffect(() => {
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(load, { timeout: 4000 })
      return () => cancelIdleCallback(id)
    }
    const id = setTimeout(load, 500)
    return () => clearTimeout(id)
  }, [load])
  React.useEffect(() => {
    if (open) load()
  }, [open, load])
  return index
}

const typeCache = new Map<string, TypeHit[]>()

/** Types for a query ending in a number, fetched after a pause in typing; `loading` until then. */
function useTypes(q: string): { types: TypeHit[]; loading: boolean } {
  const key = q.trim().toLowerCase()
  const wanted = asksForNumber(key)
  const [, rerender] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    if (!wanted || typeCache.has(key)) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      fetch(`/api/search.json?q=${encodeURIComponent(key)}`, { signal: controller.signal })
        .then((r): Promise<{ types: TypeHit[] }> => (r.ok ? r.json() : Promise.resolve({ types: [] })))
        .then((data) => {
          typeCache.set(key, data.types)
          rerender()
        })
        .catch(() => {})
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, wanted])
  if (!wanted) return { types: [], loading: false }
  const types = typeCache.get(key)
  return { types: types ?? [], loading: !types }
}

/* ---- matching ---- */

type Group = { key: keyof typeof LIMITS; heading: string; items: SearchItem[]; best: number }

/* Names matching the query's words, best match first, then the most types. */
function match(items: SearchItem[], words: string[], limit: number): { items: SearchItem[]; best: number } {
  const scored = items.map((item) => ({ item, s: nameScore(item.name, words) })).filter((x) => x.s > 0)
  scored.sort((a, b) => b.s - a.s || b.item.n - a.item.n)
  return { items: scored.slice(0, limit).map((x) => x.item), best: scored[0]?.s ?? 0 }
}

/* A misspelling ("trajn"): letters in order, scored by cmdk's own matcher. Used only when nothing matched. */
function fuzzy(items: SearchItem[], words: string[], limit: number): { items: SearchItem[]; best: number } {
  const q = words.join(" ")
  const scored = items.map((item) => ({ item, s: defaultFilter(item.name, q) })).filter((x) => x.s > 0.1)
  scored.sort((a, b) => b.s - a.s || b.item.n - a.item.n)
  return { items: scored.slice(0, limit).map((x) => x.item), best: scored.length ? 0.5 : 0 }
}

function groupsFor(q: string, index: SearchIndex | null): Group[] {
  const words = nameWords(q)
  const sources = [
    { key: "people", heading: "People", items: index?.people ?? [] },
    { key: "mints", heading: "Mints", items: index?.mints ?? [] },
    { key: "denominations", heading: "Denominations", items: index?.denominations ?? [] },
    { key: "subjects", heading: "Subjects", items: index?.subjects ?? [] },
    { key: "collections", heading: "Collections", items: index?.collections ?? [] },
    { key: "pages", heading: "Go to", items: PAGES },
  ] as const
  let groups: Group[] = sources.map((s) => ({ ...s, ...match(s.items as SearchItem[], words, LIMITS[s.key]) }))
  if (words.length && !asksForNumber(q) && groups.every((g) => !g.items.length)) {
    groups = sources.map((s) => ({ ...s, ...fuzzy(s.items as SearchItem[], words, LIMITS[s.key]) }))
  }
  // The group with the best match leads ("rome": Mints); ties keep the order above.
  return groups.filter((g) => g.items.length).sort((a, b) => b.best - a.best)
}

/* ---- rows ---- */

function Thumb({ src }: { src: string | null }) {
  return (
    <span data-plinth={src ? "small" : undefined} className="relative size-10 shrink-0 bg-plinth">
      {src && <img src={src} alt="" loading="lazy" data-coin-photo className="absolute inset-0 size-full object-contain p-1 mix-blend-multiply" />}
    </span>
  )
}

/* A collection: four of its coins in a 2×2 grid, so a set reads differently from a single person or type. */
function CoinGrid({ srcs }: { srcs?: string[] }) {
  if (!srcs?.length) return <Thumb src={null} />
  return (
    <span data-plinth="small" className="grid size-10 shrink-0 grid-cols-2 grid-rows-2 gap-0.5 bg-plinth p-1">
      {srcs.slice(0, 4).map((src) => (
        <img key={src} src={src} alt="" loading="lazy" data-coin-photo className="size-full object-contain mix-blend-multiply" />
      ))}
    </span>
  )
}

/*
 * A mint's place: the all-mints basemap (white land on a plinth sea) seen through a small window
 * centred on the mint. At 40px white land barely shows, so a filter turns it grey and leaves the
 * sea as it is: each channel is mapped linearly, sea (#F1F1EE) to itself and white to #D3D3D3.
 */
const MAP = basemaps.all
const MAP_SPAN = 120 // basemap pixels across the thumbnail: enough coast to recognise
const LAND_FILTER = "search-mint-land"

function LandFilter() {
  return (
    <svg width="0" height="0" className="absolute" aria-hidden="true">
      <filter id={LAND_FILTER} colorInterpolationFilters="sRGB">
        <feComponentTransfer>
          <feFuncR type="linear" slope={-2.09} intercept={2.92} />
          <feFuncG type="linear" slope={-2.09} intercept={2.92} />
          <feFuncB type="linear" slope={-1.54} intercept={2.37} />
        </feComponentTransfer>
      </filter>
    </svg>
  )
}

function MintMap({ at }: { at?: [number, number] }) {
  if (!at) return <Thumb src={null} />
  const [x, y] = at
  const k = MAP_SPAN / 40 // basemap pixels per screen pixel
  return (
    <span className="size-10 shrink-0 bg-plinth">
      <svg viewBox={`${x - MAP_SPAN / 2} ${y - MAP_SPAN / 2} ${MAP_SPAN} ${MAP_SPAN}`} className="block size-full" aria-hidden="true">
        <image href="/maps/all.svg" width={MAP.width} height={MAP.height} filter={`url(#${LAND_FILTER})`} />
        <circle cx={x} cy={y} r={3 * k} strokeWidth={1.2 * k} className="fill-ink stroke-white" />
      </svg>
    </span>
  )
}

function Lines({ name, meta, serif }: { name: string; meta: string; serif?: boolean }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={cn("truncate", serif ? "font-serif text-reading leading-[1.15]" : "num text-ui")}>{name}</span>
      {meta && <span className="num truncate text-ui text-stone">{meta}</span>}
    </span>
  )
}

/* A result row's picture and two lines, for each kind. Types are catalogue references, set in sans. */
function Result({ kind, item }: { kind: Kind; item: SearchItem }) {
  return (
    <>
      {kind === "mints" ? <MintMap at={item.at} /> : kind === "collections" ? <CoinGrid srcs={item.thumbs} /> : <Thumb src={item.thumb} />}
      <Lines name={item.name} meta={item.meta} serif={kind !== "types"} />
    </>
  )
}

const ROW = "h-[60px] gap-3.5 py-0"
/* A text-only row ("Go to"): a finger's height on phones. */
const PAGE_ROW = "h-12 py-0 md:h-10"
/* With nothing typed, touch screens show no highlighted row: there it reads as a stray hover. */
const IDLE = "pointer-coarse:data-selected:bg-transparent!"

/*
 * The dialog's box. From md: a card hanging from the top of the screen. Below md: a full-screen sheet
 * sized to the part of the screen the keyboard leaves (useVisibleViewport), search field at the top.
 */
const DIALOG = cn(
  "top-[12vh] md:max-w-[640px]",
  "max-md:top-(--search-top,0px) max-md:left-0 max-md:flex max-md:h-(--search-h,100dvh) max-md:w-full max-md:max-w-none! max-md:translate-x-0 max-md:flex-col max-md:rounded-none max-md:ring-0 max-md:data-open:zoom-in-100 max-md:data-closed:zoom-out-100"
)

function Skeleton() {
  return (
    <div className={cn("flex items-center px-3", ROW)} aria-hidden="true">
      <span className="size-10 shrink-0 bg-plinth" />
      <span className="flex flex-1 flex-col gap-2">
        <span className="h-3 w-40 bg-plinth" />
        <span className="h-3 w-72 max-w-full bg-plinth" />
      </span>
    </div>
  )
}

/* ---- the palette ---- */

function isMac() {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
}

export function SearchCommand({ className }: { className?: string }) {
  const [open, setOpen] = React.useState(false)
  const [q, setQ] = React.useState("")
  const [shortcut, setShortcut] = React.useState("⌘K")
  const [recents, setRecents] = React.useState<Recent[]>([])
  const index = useSearchIndex(open)
  const { types, loading } = useTypes(q)
  const phone = usePhone()
  useVisibleViewport(open && phone)
  const input = React.useRef<HTMLInputElement>(null)
  const touchY = React.useRef<number | null>(null)

  React.useEffect(() => {
    if (open) setRecents(readRecents())
  }, [open])

  React.useEffect(() => {
    if (!isMac()) setShortcut("Ctrl K")
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setOpen((o) => !o)
      } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const el = e.target as HTMLElement | null
        if (el?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return
        e.preventDefault()
        setOpen(true)
      }
    }
    // Anything else that opens search (the home page's big search box) sends this event.
    const onOpen = () => setOpen(true)
    document.addEventListener("keydown", onKey)
    document.addEventListener("solidi:open-search", onOpen)
    return () => {
      document.removeEventListener("keydown", onKey)
      document.removeEventListener("solidi:open-search", onOpen)
    }
  }, [])

  /* Go to a result; a picked person, mint, type etc. (not a "Go to" page) joins the recent searches. */
  const go = (href: string, recent?: Recent) => {
    if (recent) {
      const { kind, name, meta, n, thumb, thumbs, at } = recent
      writeRecents([{ kind, name, meta, href, n, thumb, thumbs, at }, ...readRecents().filter((r) => r.href !== href)].slice(0, RECENT_MAX))
    }
    setOpen(false)
    setQ("")
    navigate(href)
  }

  const clearRecents = () => {
    writeRecents([])
    setRecents([])
  }

  /* On a phone, starting to scroll the results puts the keyboard away so all of them can be seen. */
  const onListTouchMove = (e: React.TouchEvent) => {
    const y = e.touches[0]?.clientY
    if (touchY.current === null || y === undefined || Math.abs(y - touchY.current) < 8) return
    if (document.activeElement === input.current) input.current?.blur()
  }

  const query = q.trim()
  const groups = query ? groupsFor(query, index) : []
  const numberFirst = asksForNumber(query)
  const nothing = query && !groups.length && !types.length && !loading && (index || numberFirst)

  const typeGroup = (types.length > 0 || loading) && (
    <CommandGroup heading="Types">
      {types.map((t) => {
        const item: SearchItem = { name: t.reference, meta: t.meta, href: t.href, n: 0, thumb: t.thumb }
        return (
          <CommandItem key={t.href} value={t.href} onSelect={() => go(t.href, { ...item, kind: "types" })} className={ROW}>
            <Result kind="types" item={item} />
          </CommandItem>
        )
      })}
      {loading && !types.length && [0, 1, 2].map((i) => <Skeleton key={i} />)}
    </CommandGroup>
  )

  return (
    <>
      {/* Below lg an icon; from lg the search half of the header's field (its box is SiteHeader's). */}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label="Search"
        onClick={() => setOpen(true)}
        className={cn(
          "flex size-10 min-w-0 shrink-0 items-center justify-center text-left text-ui text-stone transition-colors hover:text-ink",
          "lg:h-auto lg:w-auto lg:shrink lg:justify-start lg:gap-2.5 lg:self-stretch lg:pr-2 lg:pl-3 lg:hover:bg-wash",
          className
        )}
      >
        <SearchIcon className="size-[18px] shrink-0 text-ink lg:size-4" strokeWidth={1.6} />
        <span className="hidden min-w-0 flex-1 truncate lg:block">Search</span>
        <Kbd className="hidden lg:inline-flex">{shortcut}</Kbd>
      </button>

      <CommandDialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o)
          if (!o) setQ("")
        }}
        title="Search"
        description="Search people, mints, denominations, subjects, collections and catalogue numbers"
        className={DIALOG}
        commandProps={{ shouldFilter: false, loop: true }}
      >
        <LandFilter />
        <CommandInput
          ref={input}
          value={q}
          onValueChange={setQ}
          placeholder="Search…"
          // cmdk already turns off autocorrect and spellcheck; phones would still capitalise "ric".
          enterKeyHint="search"
          autoCapitalize="none"
          inner={
            q && (
              <InputGroupAddon align="inline-end">
                <button
                  type="button"
                  aria-label="Clear search"
                  // Keep focus (and a phone's keyboard) in the field.
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setQ("")
                    input.current?.focus()
                  }}
                  className="-mr-1 flex size-9 items-center justify-center text-stone transition-colors hover:text-ink"
                >
                  <XIcon className="size-4" strokeWidth={1.6} />
                </button>
              </InputGroupAddon>
            )
          }
          end={
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                setQ("")
              }}
              className="h-[52px] shrink-0 border-l border-hairline px-4 text-ui text-ink md:hidden"
            >
              Close
            </button>
          }
        />
        <CommandList
          className="max-h-[min(560px,70vh)] overscroll-contain p-2 max-md:max-h-none max-md:min-h-0 max-md:flex-1"
          onTouchStart={(e) => (touchY.current = e.touches[0]?.clientY ?? null)}
          onTouchMove={onListTouchMove}
          onTouchEnd={() => (touchY.current = null)}
        >
          {!query && (
            <>
              {phone && recents.length > 0 ? (
                <CommandGroup heading="Recent">
                  {recents.map((r) => (
                    <CommandItem key={r.href} value={`recent:${r.href}`} onSelect={() => go(r.href, r)} className={cn(ROW, IDLE)}>
                      <Result kind={r.kind} item={r} />
                    </CommandItem>
                  ))}
                  <CommandItem value="recent:clear" onSelect={clearRecents} className={cn(PAGE_ROW, IDLE, "text-stone")}>
                    Clear recent searches
                  </CommandItem>
                </CommandGroup>
              ) : (
                <CommandGroup heading="Go to">
                  {PAGES.slice(0, 5).map((p) => (
                    <CommandItem key={p.href} value={p.href} onSelect={() => go(p.href)} className={cn(PAGE_ROW, IDLE)}>
                      {p.name}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {index && (
                <CommandGroup heading="Collections">
                  {index.collections.map((c) => (
                    <CommandItem key={c.href} value={c.href} onSelect={() => go(c.href, { ...c, kind: "collections" })} className={cn(ROW, IDLE)}>
                      <Result kind="collections" item={c} />
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </>
          )}

          {numberFirst && typeGroup}
          {groups.map((g) => (
            <CommandGroup key={g.key} heading={g.heading}>
              {g.items.map((item) =>
                g.key === "pages" ? (
                  <CommandItem key={item.href} value={item.href} onSelect={() => go(item.href)} className={PAGE_ROW}>
                    {item.name}
                  </CommandItem>
                ) : (
                  <CommandItem key={item.href} value={item.href} onSelect={() => go(item.href, { ...item, kind: g.key })} className={ROW}>
                    <Result kind={g.key} item={item} />
                  </CommandItem>
                )
              )}
            </CommandGroup>
          ))}
          {!numberFirst && typeGroup}

          {nothing && (
            <p className="m-0 px-3 py-8 text-center text-ui text-stone">
              Nothing matches “{query}”.
            </p>
          )}
        </CommandList>
      </CommandDialog>
    </>
  )
}
