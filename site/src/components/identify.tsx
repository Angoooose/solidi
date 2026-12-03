import * as React from "react"
import { ArrowRightIcon, CameraIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react"
import { buttonVariants } from "@/components/ui/button"
import { typePath } from "@/lib/format"
import { rankMatches, type IdentifyType, type Ranked } from "@/lib/identify"
import { encodeKey, MAX_MATCHES } from "@/lib/sema/key"
import { NOT_SURE, SEMA_RELEASE } from "@/lib/sema/release"
import { loadCrops, saveCrops } from "@/lib/sema/saved"
import type { Side } from "@/lib/sema/search"
import { cn } from "@/lib/utils"

/*
 * The Identify page (pages/identify/index.astro, and saved results at
 * pages/identify/[release]/[key].astro): two steps on one page, no routing.
 *   photos   two slots for the sides, each showing the crop the model will see, and Identify
 *   results  the closest types as a strip, your coin beside the one picked from it
 * The model runs in a worker (lib/sema/client.ts); only the ranked type ids go to the server
 * (pages/api/identify.json.ts), for the cards.
 */

type Photo = {
  id: string
  state: "cropping" | "ready" | "failed"
  crop?: string
  cropBlob?: Blob
  found?: boolean
  reason?: "heic" | "unreadable"
}

/** The model's download while it is under way, else null. */
type Download = { loaded: number; total: number } | null

/** `total`: how many types the release can tell apart, for "The ten closest of 28,137 types". */
type Results = { ranked: Ranked[]; first: Side; total: number | null }

/** A failure worth showing the visitor as it is; anything else becomes "Something went wrong". */
class UserError extends Error {}

/* The model is asked for as many types as a link can hold; the page shows SHOW of them (lib/identify.ts), some may have left the catalogue. */
const ASK = MAX_MATCHES
const MB = (bytes: number) => Math.round(bytes / 1e6)

let lastId = 0
const nextId = () => `p${++lastId}`

/* Loaded on first use, so visitors who never add a photo don't download the worker. */
const sema = () => import("@/lib/sema/client")

// ---------------------------------------------------------------------------------- icons

function TipIcon({ children }: { children: React.ReactNode }) {
  return (
    <svg
      width="40"
      height="40"
      viewBox="0 0 40 40"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="text-ink"
    >
      {children}
    </svg>
  )
}

const TIPS: { icon: React.ReactNode; title: string; text: string }[] = [
  {
    icon: (
      <TipIcon>
        <circle cx="20" cy="20" r="7" />
        <path d="M20 5v4M20 31v4M5 20h4M31 20h4M9.4 9.4l2.8 2.8M27.8 27.8l2.8 2.8M9.4 30.6l2.8-2.8M27.8 12.2l2.8-2.8" />
      </TipIcon>
    ),
    title: "Daylight",
    text: "Or a white lamp. Yellow light makes silver look gold.",
  },
  {
    icon: (
      <TipIcon>
        <path d="M20 4v14M14 12l6 6 6-6" />
        <ellipse cx="20" cy="30" rx="12" ry="5" />
      </TipIcon>
    ),
    title: "Straight down",
    text: "Lay the coin flat and hold the camera directly above it.",
  },
  {
    icon: (
      <TipIcon>
        <circle cx="14" cy="20" r="9" />
        <circle cx="26" cy="20" r="9" />
      </TipIcon>
    ),
    title: "Both sides",
    text: "Two sides match far better than one.",
  },
  {
    icon: (
      <TipIcon>
        <circle cx="20" cy="20" r="9" />
        <rect x="5" y="5" width="30" height="30" rx="2" strokeDasharray="3 4" />
      </TipIcon>
    ),
    title: "One coin",
    text: "Keep any other coins out of the frame.",
  },
]

// ---------------------------------------------------------------------------------- file input

const droppedPhotos = (e: React.DragEvent) => [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/") || /\.hei[cf]$/i.test(f.name))

/*
 * A hidden file input behind a label, and drag-and-drop onto the label. While photos are dragged
 * over it the label carries `data-over`, for callers to style.
 */
function PhotoPicker({
  multiple = false,
  onFiles,
  className,
  label,
  children,
}: {
  multiple?: boolean
  onFiles: (files: File[]) => void
  className?: string
  label: string
  children: React.ReactNode
}) {
  const [over, setOver] = React.useState(false)
  return (
    <label
      data-over={over || undefined}
      className={cn("relative cursor-pointer", className)}
      onDragOver={(e) => {
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
        setOver(false)
        const files = droppedPhotos(e)
        if (files.length) onFiles(files)
      }}
    >
      {children}
      <input
        type="file"
        accept="image/*"
        multiple={multiple}
        aria-label={label}
        className="absolute size-px opacity-0"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ""
          if (files.length) onFiles(files)
        }}
      />
    </label>
  )
}

// ---------------------------------------------------------------------------------- photos

/*
 * Before results, one layout: two square slots on the plinth, the size and frame your photos will
 * have here and on the results page. A photo fills its slot in place; "Choose two photos" becomes
 * Identify; nothing else moves. Dropping photos onto a slot replaces that side; anywhere else on
 * the page, they start a new coin.
 */

const SIDE_NAMES = ["Obverse", "Reverse"]

function Slot({
  photo,
  side,
  multiple,
  dragging,
  onFiles,
}: {
  photo: Photo | undefined
  side: string
  multiple: boolean
  /** Photos are being dragged over the page: show where they can go. */
  dragging: boolean
  onFiles: (files: File[]) => void
}) {
  const name = side.toLowerCase()
  // Shown under the slot once cropping is done.
  const note = !photo
    ? null
    : photo.state === "failed"
      ? photo.reason === "heic"
        ? "This browser can’t open HEIC photos. Choose a JPEG, or take the photo in this browser."
        : "This file couldn’t be opened as a photo."
      : photo.found
        ? "cropped to the coin"
        : "no coin found, the whole photo is used"
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2.5 md:w-[340px] md:flex-none">
      <PhotoPicker
        multiple={multiple}
        onFiles={onFiles}
        label={photo ? `Choose another ${name} photo` : `${side} photo`}
        className={cn(
          "group relative block aspect-square w-full transition-colors",
          // Empty slots are wash and darken to plinth under a drag; a photo sits on plinth, as on the results page.
          photo?.crop ? "bg-plinth" : "bg-wash data-over:bg-plinth",
          !photo?.crop &&
            "flex flex-col items-center justify-center gap-2.5 p-4 text-center outline-1 -outline-offset-[16px] outline-field outline-dashed data-over:outline-ink",
          photo?.crop && "p-4 md:p-6",
        )}
      >
        {photo?.crop ? (
          <>
            <img src={photo.crop} alt={`Your ${name}, cropped to the coin`} className="block size-full object-cover" />
            {/* Photos dragged onto this side: it will be replaced. */}
            <span
              aria-hidden
              className="absolute inset-0 flex items-center justify-center bg-ink/60 text-body font-medium text-white opacity-0 transition-opacity group-data-over:opacity-100"
            >
              Drop to replace the {name}
            </span>
          </>
        ) : photo?.state === "cropping" ? (
          <span className="text-ui text-stone">Finding the coin…</span>
        ) : (
          <>
            <CameraIcon className="size-7 text-stone group-data-over:text-ink" strokeWidth={1.6} />
            <span className="text-body font-medium">{side}</span>
            <span className="text-credit text-stone md:text-ui">
              {dragging ? (
                "Drop it here"
              ) : (
                <>
                  {/* Phones and tablets can't drag a file in: offer the camera instead. */}
                  <span className="pointer-coarse:hidden">Choose or drop a photo</span>
                  <span className="hidden pointer-coarse:inline">Take or choose a photo</span>
                </>
              )}
            </span>
          </>
        )}
      </PhotoPicker>
      <div className="flex min-h-5 items-baseline justify-between gap-3 text-credit text-stone md:text-ui">
        {photo && photo.state !== "cropping" && (
          <>
            <span role={photo.state === "failed" ? "alert" : undefined}>{photo.state === "failed" ? note : `${side} · ${note}`}</span>
            <PhotoPicker
              onFiles={onFiles}
              label={`Replace the ${name} photo`}
              className={buttonVariants({ variant: "link", className: "text-credit md:text-ui" })}
            >
              Replace
            </PhotoPicker>
          </>
        )}
      </div>
    </div>
  )
}

function Upload({
  photos,
  download,
  busy,
  error,
  onReplace,
  onAdd,
  onNewCoin,
  onIdentify,
}: {
  photos: Photo[]
  download: Download
  busy: boolean
  error: string | null
  onReplace: (index: number, files: File[]) => void
  onAdd: (files: File[]) => void
  /** Photos dropped anywhere but onto one side: a new coin. */
  onNewCoin: (files: File[]) => void
  onIdentify: () => void
}) {
  const ready = photos.some((p) => p.state === "ready") && photos.every((p) => p.state !== "cropping")
  const pct = download?.total ? Math.min(100, (100 * download.loaded) / download.total) : 0
  const [dragging, setDragging] = React.useState(false)
  const caption = dragging
    ? photos.length
      ? "Drop on a side to replace it, or anywhere else to start again"
      : "Drop your photos anywhere on the page"
    : !photos.length
      ? "or drop them here"
      : photos.length === 1
        ? "Two sides match far better, but one works"
        : "Drop new photos here to start again"
  return (
    <div
      className="flex flex-col gap-14 md:pt-6"
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      // Capture: a slot's own drop stops the event before it reaches here.
      onDropCapture={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault()
        const files = droppedPhotos(e)
        if (files.length) onNewCoin(files)
      }}
    >
      <div className="flex flex-col items-center gap-10">
        <div className="flex flex-col items-center gap-4 text-center">
          <h1 className="m-0 font-serif text-display font-normal">Identify a coin</h1>
          <p className="m-0 max-w-[52ch] text-body text-graphite text-balance">
            Photograph both sides. Solidi finds the types your coin looks most like. Your photos never leave this device.
          </p>
        </div>
        <div className="flex w-full flex-col items-center gap-7">
          <div className="flex w-full justify-center gap-3 md:gap-6">
            {SIDE_NAMES.map((side, i) => (
              <Slot
                key={side}
                side={side}
                photo={photos[i]}
                multiple={!photos.length}
                dragging={dragging}
                onFiles={(files) => (photos[i] ? onReplace(i, files) : photos.length ? onAdd(files) : onNewCoin(files))}
              />
            ))}
          </div>
          <div className="flex flex-col items-center gap-3 text-center">
            {photos.length ? (
              <button type="button" className={buttonVariants({ className: "h-12 min-w-60" })} disabled={!ready || busy} onClick={onIdentify}>
                {busy ? "Identifying…" : "Identify"}
              </button>
            ) : (
              <PhotoPicker multiple onFiles={onNewCoin} label="Choose two photos" className={buttonVariants({ className: "h-12" })}>
                <CameraIcon strokeWidth={1.6} />
                Choose two photos
              </PhotoPicker>
            )}
            {download && busy ? (
              <div role="status" className="flex w-[340px] max-w-full flex-col gap-2">
                <span className="relative block h-0.5 bg-hairline">
                  <span className="absolute inset-y-0 left-0 bg-ink" style={{ width: `${pct}%` }} />
                </span>
                <span className="num flex justify-between text-ui text-stone">
                  <span>Downloading the model, first time only</span>
                  {download.total > 0 && (
                    <span>
                      {MB(download.loaded)} of {MB(download.total)} MB
                    </span>
                  )}
                </span>
              </div>
            ) : (
              <span className={cn("text-ui", dragging ? "text-ink" : "text-stone", !photos.length && !dragging && "pointer-coarse:hidden")}>{caption}</span>
            )}
            {error && (
              <p role="alert" className="m-0 text-ui text-ink">
                {error}
              </p>
            )}
          </div>
        </div>
      </div>
      <section className="flex flex-col gap-5">
        {/* The site's section heading: serif on the left, a quiet way on to the right. */}
        {/* No wrap: on a narrow phone the heading takes two lines and the link stays beside it, never under it like a subtitle. */}
        <div className="flex items-baseline justify-between gap-x-6">
          <h2 className="m-0 font-serif text-title font-normal">What makes a good photo</h2>
          <a href="/models" className={buttonVariants({ variant: "muted" })}>
            How it works
          </a>
        </div>
        <div className="grid grid-cols-2 border-t border-ink lg:grid-cols-4">
          {TIPS.map((t, i) => (
            <div
              key={t.title}
              className={cn(
                "flex min-w-0 flex-col gap-4 pt-7 pr-7 pb-2",
                i % 2 === 1 ? "pl-7 max-lg:pr-0" : "max-lg:border-r max-lg:border-hairline lg:pl-7",
                i < 3 && "lg:border-r lg:border-hairline",
                i === 0 && "lg:pl-0",
              )}
            >
              {t.icon}
              <span className="flex flex-col gap-1 pr-2">
                <b className="text-body font-medium">{t.title}</b>
                <span className="text-ui text-graphite">{t.text}</span>
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

// ---------------------------------------------------------------------------------- results

/*
 * The results: your coin beside the match chosen (the best to begin with), at the same size, with
 * its catalogue entry and a way to its page. On wide screens the ten closest are a strip above
 * them; below lg your coin and the match stack, and the ten follow as type cards (MatchList). States: weak (best score under NOT_SURE), one side only, opened from a link on
 * another device (no photos here), and no match (every suggested type has left the catalogue).
 */

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
const word = (n: number) => NUMBER_WORDS[n] ?? String(n)

/* "Caracalla 95" from "RIC IV Caracalla 95": the ruler's name on, without asides in brackets. */
function shortRef(t: IdentifyType) {
  const ref = t.reference.replace(/\s*\([^)]*\)/g, "")
  const at = t.ruler ? ref.indexOf(t.ruler.name) : -1
  return at >= 0 ? ref.slice(at) : ref
}

/* "RIC IV 95" for the button, from "RIC IV Caracalla 95"; null where there is no short form. */
function cite(t: IdentifyType): string | null {
  const ref = t.reference.replace("RIC II, Part 3 (second edition)", "RIC II.3").replace(/\s*\([^)]*\)/g, "")
  const ric = ref.match(/^(RIC [IVX]+(?:\.\d+)?) .* (\S+)$/)
  if (ric) return `${ric[1]} ${ric[2]}`
  return ref.length <= 24 ? ref : null
}

const SIDES: Side[] = ["obverse", "reverse"]

/* A catalogue photo: falls back to the original image if the sized one fails, and hides if that fails too. */
function CoinImg({ photo, alt, className }: { photo: IdentifyType["photos"][number]; alt: string; className: string }) {
  const [src, setSrc] = React.useState<string | null>(photo.src)
  React.useEffect(() => setSrc(photo.src), [photo.src])
  if (!src) return <span className={cn(className, "block")} />
  return <img src={src} alt={alt} className={className} onError={() => setSrc(src === photo.src ? photo.fallback : null)} />
}

/* A catalogue coin's two sides (or one combined photo), on the plinth. */
function MatchPhotos({ t, pad }: { t: IdentifyType; pad: string }) {
  if (t.photos.length === 1)
    return (
      <span className={cn("block bg-plinth", pad)}>
        <CoinImg photo={t.photos[0]} alt={t.reference} className="block aspect-[2/1] w-full object-contain mix-blend-multiply" />
      </span>
    )
  return (
    <span className="grid grid-cols-2 gap-2.5">
      {SIDES.map((side) => {
        const p = t.photos.find((x) => x.side === side)
        return (
          <span key={side} className={cn("block bg-plinth", pad)}>
            {p ? (
              <CoinImg photo={p} alt={`${t.reference}, ${side}`} className="block aspect-square w-full object-contain mix-blend-multiply" />
            ) : (
              <span className="flex aspect-square w-full items-center justify-center text-credit text-stone">No photograph</span>
            )}
          </span>
        )
      })}
    </span>
  )
}

/* Wide screens: the ten as a strip above the comparison. Narrower ones have MatchList below it instead. */
function Strip({ ranked, pick, onPick, total }: { ranked: Ranked[]; pick: number; onPick: (i: number) => void; total: number | null }) {
  return (
    <section className="flex flex-col gap-3.5 max-lg:hidden">
      <h2 className="m-0 text-body font-medium">
        The {word(ranked.length)} closest{total ? ` of ${total.toLocaleString("en")} types` : ""}
      </h2>
      <div className="grid grid-cols-10 gap-3 border-b border-hairline">
        {ranked.map((r, i) => (
          <button
            key={r.type.id}
            type="button"
            aria-pressed={i === pick}
            title={r.type.reference}
            onClick={() => onPick(i)}
            className={cn(
              "-mb-px flex min-w-0 cursor-pointer flex-col gap-1.5 pb-2.5 text-left text-stone transition-colors hover:text-ink",
              i === pick && "text-ink shadow-[inset_0_-2px_0_var(--color-ink)]",
            )}
          >
            <span className="grid grid-cols-2 gap-[3px]">
              {SIDES.map((side, k) => {
                const p = r.type.photos.find((x) => x.side === side) ?? (k === 0 ? r.type.photos[0] : undefined)
                return (
                  <span key={side} className="block bg-plinth p-1">
                    {p ? (
                      <CoinImg photo={p} alt="" className="block aspect-square w-full object-contain mix-blend-multiply" />
                    ) : (
                      <span className="block aspect-square" />
                    )}
                  </span>
                )
              })}
            </span>
            <span className="flex min-w-0 items-baseline gap-1.5 text-credit">
              <span className="font-serif text-body">{r.rank}</span>
              <span className="truncate">{shortRef(r.type)}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

/*
 * Phones and tablets: the ten closest below the comparison, as the site's type cards
 * (TypeCard, components/coin.tsx), four at first. Picking one shows it in the comparison above.
 */
const FIRST = 4

function MatchList({ ranked, pick, total, onPick }: { ranked: Ranked[]; pick: number; total: number | null; onPick: (i: number) => void }) {
  const [all, setAll] = React.useState(false)
  const shown = all ? ranked : ranked.slice(0, FIRST)
  return (
    <section className="flex flex-col gap-5 lg:hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 className="m-0 font-serif text-title font-normal">The {word(ranked.length)} closest</h2>
        {total ? <span className="num text-ui text-stone">of {total.toLocaleString("en")} types</span> : null}
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-4 sm:gap-x-6">
        {shown.map((r, i) => (
          <button
            key={r.type.id}
            type="button"
            aria-current={i === pick || undefined}
            aria-label={`Show ${r.type.reference}`}
            onClick={() => onPick(i)}
            className="group flex min-w-0 cursor-pointer flex-col gap-1 text-left"
          >
            <span className="mb-2 block">
              <MatchPhotos t={r.type} pad="p-2" />
            </span>
            <span className="line-clamp-2 font-serif text-reading leading-snug underline-offset-4 group-hover:underline">{shortRef(r.type)}</span>
            <span className="num text-ui text-stone">{[r.rank, r.type.denomination?.name, r.type.years].filter(Boolean).join(" · ")}</span>
            {i === pick && <span className="text-ui text-ink">Shown above</span>}
          </button>
        ))}
      </div>
      {!all && ranked.length > FIRST && (
        <button type="button" className={buttonVariants({ variant: "outline", className: "self-center" })} onClick={() => setAll(true)}>
          Show all {word(ranked.length)}
          <span className="num font-normal text-stone">
            {FIRST} of {ranked.length}
          </span>
        </button>
      )}
    </section>
  )
}

const columnHead = "flex min-h-10 items-center justify-between gap-3"

function YourCoin({
  crops,
  side,
  onChange,
  onAddSide,
}: {
  crops: string[]
  /** With one photo: which side the model read it as. */
  side: Side | null
  onChange: () => void
  onAddSide: (files: File[]) => void
}) {
  const other = side === "obverse" ? "reverse" : "obverse"
  const crop = (src: string, name: string) => (
    <span key={src} className="block bg-plinth p-4 md:p-6">
      <img src={src} alt={`Your ${name}`} className="block aspect-square w-full object-cover" />
    </span>
  )
  const slot = (
    <PhotoPicker
      key="slot"
      onFiles={onAddSide}
      label={`Add a photo of the ${other}`}
      className="flex aspect-square flex-col items-center justify-center gap-3 bg-wash p-6 text-center transition-colors hover:bg-plinth"
    >
      <CameraIcon className="size-8" strokeWidth={1.6} />
      <span className="text-body font-medium">Add the {other}</span>
      <span className="text-ui text-stone">Both sides match far better</span>
    </PhotoPicker>
  )
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className={columnHead}>
        <span className="text-body font-medium">Your coin</span>
        {crops.length > 0 && (
          <button type="button" className={buttonVariants({ variant: "outline", size: "sm", className: "h-11" })} onClick={onChange}>
            <CameraIcon strokeWidth={1.6} />
            Change photos
          </button>
        )}
      </div>
      {crops.length === 0 ? (
        <div className="flex aspect-[2/1] flex-col items-start justify-center gap-3 bg-wash p-6 md:p-8">
          <span className="text-subtitle font-medium">Your photos aren’t on this device</span>
          <span className="max-w-[42ch] text-body text-graphite">
            This link keeps the matches, not the photos: they stay on the phone or computer that took them.
          </span>
          <a href="/identify" className={buttonVariants({ variant: "outline", size: "sm", className: "mt-1 h-10" })}>
            Identify a coin
          </a>
        </div>
      ) : (
        <span className="grid grid-cols-2 gap-2.5">
          {crops.length === 2
            ? crops.map((src, i) => crop(src, SIDES[i]))
            : side === "reverse"
              ? [slot, crop(crops[0], "reverse")]
              : [crop(crops[0], "obverse"), slot]}
        </span>
      )}
    </div>
  )
}

function Match({ r, count, pick, weak, onPick }: { r: Ranked; count: number; pick: number; weak: boolean; onPick: (i: number) => void }) {
  const t = r.type
  const short = cite(t)
  const sides = [
    { name: "Obverse", legend: t.obvLegend, description: t.obvDescription },
    { name: "Reverse", legend: t.revLegend, description: t.revDescription },
  ].filter((s) => s.legend || s.description)
  const arrow =
    "flex size-11 items-center justify-center border border-field bg-white text-ink transition-colors hover:border-ink disabled:border-hairline disabled:text-field"
  // A sideways swipe across the photos steps through the matches; a tap still opens the type.
  const swipeFrom = React.useRef<number | null>(null)
  const swiped = React.useRef(false)
  const meta = [t.denomination?.name, t.years, t.mint].filter(Boolean).join(" · ")
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className={columnHead}>
        <span className="text-body font-medium">{pick > 0 ? `Match ${r.rank}` : weak ? "Closest, but not close" : "Best match"}</span>
        <span className="flex items-center gap-3">
          <span className="num text-ui text-stone" aria-live="polite">
            {pick + 1} of {count}
          </span>
          <span className="flex gap-1.5">
            <button type="button" className={arrow} aria-label="Previous match" disabled={pick === 0} onClick={() => onPick(pick - 1)}>
              <ChevronLeftIcon className="size-4" strokeWidth={1.6} />
            </button>
            <button type="button" className={arrow} aria-label="Next match" disabled={pick >= count - 1} onClick={() => onPick(pick + 1)}>
              <ChevronRightIcon className="size-4" strokeWidth={1.6} />
            </button>
          </span>
        </span>
      </div>
      <a
        href={typePath(t.id)}
        aria-label={`Open ${t.reference}`}
        className="touch-pan-y"
        onDragStart={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          swipeFrom.current = e.clientX
          swiped.current = false
        }}
        onPointerUp={(e) => {
          if (swipeFrom.current === null) return
          const d = e.clientX - swipeFrom.current
          swipeFrom.current = null
          if (Math.abs(d) < 40) return
          swiped.current = true
          const next = pick + (d < 0 ? 1 : -1)
          if (next >= 0 && next < count) onPick(next)
        }}
        onClick={(e) => {
          if (swiped.current) e.preventDefault()
          swiped.current = false
        }}
      >
        <MatchPhotos t={t} pad="p-4 md:p-6" />
      </a>
      <div className="flex flex-col gap-3.5 pt-1 lg:pt-2">
        {/* Below lg the type's name and Open sit together, so both are on the first screen. */}
        <div className="flex items-center gap-3.5">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 lg:gap-1">
            <h2 className="m-0 font-serif text-reading leading-snug font-normal lg:text-[36px] lg:leading-[1.05]">
              <a href={typePath(t.id)} className="underline-offset-[6px] hover:underline">
                {t.reference}
              </a>
            </h2>
            <span className="text-ui text-stone lg:text-body">{meta}</span>
          </div>
          <a href={typePath(t.id)} aria-label={`Open ${t.reference}`} className={buttonVariants({ className: "lg:hidden" })}>
            Open
            <ArrowRightIcon strokeWidth={1.6} />
          </a>
        </div>
        {sides.length > 0 && (
          <div className="grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
            {sides.map((s) => (
              <div key={s.name} className="flex flex-col gap-1">
                <span className="text-ui text-stone">{s.name}</span>
                {s.legend && <span className="font-serif text-subtitle tracking-[0.06em]">{s.legend}</span>}
                {s.description && <span className="text-body text-graphite">{s.description}</span>}
              </div>
            ))}
          </div>
        )}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-5 gap-y-3 bg-wash py-3.5 pr-3.5 pl-5 max-lg:hidden">
          <span className="flex flex-col gap-0.5">
            <span className="text-body font-medium">Is this your coin?</span>
            <span className="text-ui text-graphite">Its page has more photos and the full catalogue entry.</span>
          </span>
          <a href={typePath(t.id)} className={buttonVariants()}>
            Open {short ?? "type page"}
            <ArrowRightIcon strokeWidth={1.6} />
          </a>
        </div>
      </div>
    </div>
  )
}

function ResultsView({
  results,
  crops,
  side,
  onChange,
  onAddSide,
  onRestart,
}: {
  results: Results
  crops: string[]
  side: Side | null
  onChange: () => void
  onAddSide: (files: File[]) => void
  onRestart: () => void
}) {
  const { ranked, total } = results
  // New results always come through the photos step, which unmounts this, so `pick` starts at 0 for each.
  const [pick, setPick] = React.useState(0)

  // The left and right arrow keys step through the matches, unless something is being typed in or a dialog is open.
  React.useEffect(() => {
    if (ranked.length < 2) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0
      const target = e.target as HTMLElement | null
      if (!step || target?.closest("input, textarea, select, [contenteditable], [role=dialog]")) return
      e.preventDefault()
      setPick((p) => Math.min(ranked.length - 1, Math.max(0, p + step)))
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [ranked.length])

  const shared = crops.length === 0
  const weak = ranked.length > 0 && ranked[0].score < NOT_SURE
  const rulers = new Set(ranked.map((r) => r.type.ruler?.id).filter(Boolean)).size

  const title = !ranked.length
    ? `No match for ${shared ? "this" : "your"} coin`
    : weak
      ? `No close match for ${shared ? "this" : "your"} coin`
      : shared
        ? "Results for a coin"
        : "Results for your coin"
  const lead = !ranked.length
    ? null
    : weak
      ? `Nothing in the catalogue looks much like this coin.${rulers > 1 ? ` The ${word(ranked.length)} closest come from ${word(rulers)} different rulers, so treat them as leads.` : " Treat these as leads."} A sharper photo in daylight, taken straight down, usually helps.`
      : side
        ? `Matched on the ${side} alone. Many types share ${side === "obverse" ? "a portrait" : "a reverse design"}, so add the ${side === "obverse" ? "reverse" : "obverse"} to tell them apart.`
        : null

  // From the list below the comparison: show that match, and go back up to it.
  const compare = React.useRef<HTMLDivElement>(null)
  const pickFromList = (i: number) => {
    setPick(i)
    compare.current?.scrollIntoView({ behavior: "smooth", block: "start" })
  }

  return (
    <div className="flex flex-col gap-6 lg:gap-8">
      <div className="flex flex-col gap-3.5">
        <h1 className="m-0 font-serif text-display font-normal text-balance">{title}</h1>
        {lead && <p className="m-0 max-w-[64ch] text-subtitle text-graphite text-pretty">{lead}</p>}
      </div>
      {ranked.length > 0 && <Strip ranked={ranked} pick={pick} onPick={setPick} total={total} />}
      <div ref={compare} className="grid items-start gap-x-10 gap-y-5 lg:grid-cols-2 lg:gap-y-7">
        <YourCoin crops={crops} side={side} onChange={onChange} onAddSide={onAddSide} />
        {ranked.length > 0 ? (
          <Match r={ranked[pick]} count={ranked.length} pick={pick} weak={weak} onPick={setPick} />
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <div className={columnHead}>
              <span className="text-body font-medium">Best match</span>
            </div>
            <div className="flex aspect-[2/1] flex-col items-start justify-center gap-3.5 bg-wash p-6 md:p-10">
              <h2 className="m-0 font-serif text-heading font-normal">No match for this coin</h2>
              <span className="max-w-[46ch] text-body text-graphite">
                None of the{total ? ` ${total.toLocaleString("en")}` : ""} types looked enough like it to show. Try again in daylight, with the camera
                straight above the coin and the coin filling about a third of the frame.
              </span>
              <button type="button" className={buttonVariants({ className: "mt-1" })} onClick={onRestart}>
                <CameraIcon strokeWidth={1.6} />
                Take new photos
              </button>
            </div>
          </div>
        )}
      </div>
      {ranked.length > 1 && <MatchList ranked={ranked} pick={pick} total={total} onPick={pickFromList} />}
      {/* The model's credit, which its licence asks for, and the way to how well it does. */}
      <p className="m-0 border-t border-hairline pt-4 text-ui text-stone">
        Matched by Sema {SEMA_RELEASE} ·{" "}
        <a href="/models" className="text-ink underline-offset-4 hover:underline">
          How well it works →
        </a>
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------------- page

/*
 * `saved`: opened from a link (pages/identify/[release]/[key].astro), with the matches the server
 * rendered. Results move the page to such a link, so it can be reloaded, bookmarked or shared;
 * your photos are kept for it in this browser only (lib/sema/saved.ts).
 */
export function Identify({ saved }: { saved?: { path: string; ranked: Ranked[]; total: number } }) {
  const [photos, setPhotos] = React.useState<Photo[]>([])
  const [download, setDownload] = React.useState<Download>(null)
  const [step, setStep] = React.useState<"photos" | "results">(saved ? "results" : "photos")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [results, setResults] = React.useState<Results | null>(saved ? { ranked: saved.ranked, first: "obverse", total: saved.total } : null)
  const [savedCrops, setSavedCrops] = React.useState<{ urls: string[]; blobs: Blob[]; first: Side }>({ urls: [], blobs: [], first: "obverse" })
  const loading = React.useRef<Promise<void> | null>(null)
  const runWhenReady = React.useRef(false)

  // A saved identification's photos, if this browser kept them.
  React.useEffect(() => {
    if (!saved) return
    let urls: string[] = []
    loadCrops(saved.path).then((got) => {
      if (!got) return
      urls = got.crops.map((b) => URL.createObjectURL(b))
      setSavedCrops({ urls, blobs: got.crops, first: got.first })
    })
    return () => urls.forEach((u) => URL.revokeObjectURL(u))
  }, [saved?.path])

  /*
   * A new history entry, in the site router's own state shape so Back and Forward go through it and
   * load that address afresh: a results link renders its matches, with the photos from this browser
   * (lib/sema/saved.ts); /identify starts empty.
   */
  const pushPath = (path: string) => {
    if (location.pathname !== path) history.pushState({ index: (history.state?.index ?? 0) + 1, scrollX: 0, scrollY: 0 }, "", path)
  }

  /* Leaving the results for the photos: Back returns to the results. */
  const toIdentify = () => pushPath("/identify")

  // Each step starts at the top of the page (not on first render).
  const shown = React.useRef(false)
  React.useEffect(() => {
    if (shown.current) window.scrollTo(0, 0)
    shown.current = true
  }, [step])

  /* Start downloading the model as soon as there's a photo, so it is often ready by Identify. */
  const startDownload = () => {
    loading.current ??= (async () => {
      setDownload({ loaded: 0, total: 0 })
      const s = await sema()
      await s.load((loaded, total) => setDownload({ loaded, total }))
    })()
      .catch((e) => {
        loading.current = null
        throw e
      })
      .finally(() => setDownload(null))
    return loading.current
  }

  const crop = async (photo: Photo, file: File) => {
    const s = await sema()
    const got = await s.addPhoto(photo.id, file).catch(() => ({ ok: false as const, reason: "unreadable" as const }))
    setPhotos((list) =>
      list.map((p) =>
        p.id !== photo.id
          ? p
          : got.ok
            ? {
                ...p,
                state: "ready",
                crop: URL.createObjectURL(got.crop),
                cropBlob: got.crop,
                found: got.found,
              }
            : { ...p, state: "failed", reason: got.reason },
      ),
    )
  }

  const forget = (p: Photo) => {
    if (p.crop) URL.revokeObjectURL(p.crop)
    sema().then((s) => s.forgetPhoto(p.id))
  }

  /* `at`: replace that side; `fresh`: a new coin, so the photos there go. Otherwise add, keeping the last two. */
  const add = (files: File[], at?: number, fresh = false) => {
    const chosen = files.slice(0, at !== undefined ? 1 : 2)
    const made: Photo[] = chosen.map(() => ({ id: nextId(), state: "cropping" }))
    const next = at !== undefined ? photos.map((p, i) => (i === at ? made[0] : p)) : fresh ? made : [...photos, ...made].slice(-2)
    photos.filter((p) => !next.includes(p)).forEach(forget)
    setPhotos(next)
    made.forEach((p, i) => next.includes(p) && crop(p, chosen[i]))
    setStep("photos")
    setResults(null)
    setError(null)
    startDownload().catch(() => {})
  }

  const restart = () => {
    photos.forEach(forget)
    setPhotos([])
    setResults(null)
    setError(null)
    setStep("photos")
    toIdentify()
  }

  /*
   * "Add the reverse" (or obverse) beside a one-sided result: the new photo joins the one already
   * there (from a saved link, the kept crop) and the coin is identified again once both are cropped.
   */
  const addSide = (files: File[]) => {
    runWhenReady.current = true
    if (photos.length) return add(files.slice(0, 1))
    const kept = savedCrops.blobs.map((b, i) => new File([b], `kept-${i}.jpg`, { type: b.type || "image/jpeg" }))
    add([...kept, ...files].slice(0, 2))
  }
  React.useEffect(() => {
    if (runWhenReady.current && photos.length === 2 && photos.every((p) => p.state !== "cropping")) {
      runWhenReady.current = false
      if (photos.every((p) => p.state === "ready")) run()
    }
  }, [photos])

  /* Back to the photos; from a link opened later there are none, so start afresh. */
  const changePhotos = () => {
    if (!photos.length) return restart()
    setStep("photos")
    toIdentify()
  }

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      await startDownload().catch(() => {
        throw new UserError("The model didn’t download. Check your connection and try again.")
      })
      const s = await sema()
      const ready = photos.filter((p) => p.state === "ready")
      const { found, first } = await s.identify(
        ready.map((p) => p.id),
        ASK,
      )
      const total = await s
        .getManifest()
        .then((m) => m.index.types)
        .catch(() => null)
      const response = await fetch(`/api/identify.json?ids=${encodeURIComponent(found.map((f) => f.type).join(","))}`)
      if (!response.ok) throw new UserError("The results didn’t load. Try again.")
      const { types } = (await response.json()) as { types: IdentifyType[] }
      setResults({
        ranked: rankMatches(types, new Map(found.map((f) => [f.type, f.score]))),
        first,
        total,
      })
      setStep("results")
      const path = `/identify/${SEMA_RELEASE}/${encodeKey(found)}`
      const blobs = (first === "reverse" ? [...ready].reverse() : ready).flatMap((p) => (p.cropBlob ? [p.cropBlob] : []))
      saveCrops(path, blobs, first)
      pushPath(path)
    } catch (e) {
      setError(e instanceof UserError ? e.message : "Something went wrong. Try again.")
    } finally {
      setBusy(false)
    }
  }

  // The crops in the order the model read them: obverse first.
  const ready = photos.filter((p) => p.state === "ready" && p.crop)
  const crops = ready.length ? (results?.first === "reverse" ? [...ready].reverse() : ready).map((p) => p.crop!) : savedCrops.urls
  // With one photo, the side the model read it as.
  const side = crops.length === 1 ? (ready.length ? (results?.first ?? null) : savedCrops.first) : null

  return (
    <div>
      {step === "photos" && (
        <Upload
          photos={photos}
          download={download}
          busy={busy}
          error={error}
          onReplace={(i, f) => add(f.slice(0, 1), i)}
          onAdd={(f) => add(f.slice(0, 1))}
          onNewCoin={(f) => add(f, undefined, true)}
          onIdentify={run}
        />
      )}
      {step === "results" && results && (
        <ResultsView results={results} crops={crops} side={side} onChange={changePhotos} onAddSide={addSide} onRestart={restart} />
      )}
    </div>
  )
}
