"use client"

/*
 * Specimens of a coin type: a sortable, filterable table (shadcn data table on TanStack Table)
 * and a viewer dialog with previous/next.
 * Rendered as an island (client:visible); everything else on the type page is static HTML.
 */
import * as React from "react"
import {
  type ColumnDef,
  type SortingState,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useReactTable,
} from "@tanstack/react-table"
import { ArrowDownIcon, ArrowUpIcon, ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { LicenceLink } from "@/components/credits"
import { ExternalLink } from "@/components/external-link"
import { PlinthNote } from "@/components/coin"
import type { Licence } from "@/lib/format"

export type SpecimenRow = {
  id: string
  url: string
  holder: string
  identifier: string | null
  weight: number | null
  diameter: number | null
  dieAxis: number | null
  licence: Licence | null
  thumbs: { src: string; side: string }[]
  photos: { src: string; side: string }[]
}

const INITIAL_ROWS = 10
const ALL = "all"

const fmt = (n: number | null, unit = "") => (n == null ? "—" : `${n}${unit}`)
const axis = (n: number | null) => (n == null ? "—" : `${n}h`)

/* Numeric columns sort with missing values last in either direction. */
const numeric = (key: "weight" | "diameter" | "dieAxis") => (row: SpecimenRow) => row[key] ?? undefined

const columns: ColumnDef<SpecimenRow>[] = [
  { id: "photos", header: "Photos", enableSorting: false },
  { accessorKey: "holder", header: "Collection" },
  { accessorFn: (r) => r.identifier ?? undefined, id: "identifier", header: "Inventory no.", sortUndefined: "last" },
  { accessorFn: numeric("weight"), id: "weight", header: "Weight (g)", sortUndefined: "last", sortDescFirst: true },
  { accessorFn: numeric("diameter"), id: "diameter", header: "Diameter (mm)", sortUndefined: "last", sortDescFirst: true },
  { accessorFn: numeric("dieAxis"), id: "dieAxis", header: "Die axis", sortUndefined: "last" },
  { accessorKey: "licence", header: "Image licence", enableSorting: false },
  { id: "view", header: "", enableSorting: false },
]

const RIGHT = new Set(["weight", "diameter", "dieAxis"])

/*
 * Fixed column widths (px; Collection takes the rest). With automatic table layout the columns
 * resized to fit whichever ten rows were showing, so every sort shifted them.
 */
const WIDTHS: Record<string, number | undefined> = {
  photos: 168,
  identifier: 168,
  weight: 112,
  diameter: 136,
  dieAxis: 96,
  licence: 168,
  view: 88,
}


function Thumbs({ photos, size }: { photos: SpecimenRow["thumbs"]; size: number }) {
  if (!photos.length) return <span className="text-ui text-stone">No photograph</span>
  // A photo that fails leaves its slot empty; when they all fail, a line of text says so.
  return (
    <span data-plinth="small" className="relative flex gap-1.5">
      <span className="plinth-fallback absolute inset-y-0 left-0 flex items-center text-ui whitespace-nowrap text-stone">
        Photograph didn’t load
      </span>
      {photos.map((p) => (
        <img
          key={p.src}
          src={p.src}
          alt={p.side === "combined" ? "Obverse and reverse" : p.side === "obverse" ? "Obverse" : "Reverse"}
          loading="lazy"
          data-coin-photo
          width={size}
          height={size}
          className={cn("object-contain mix-blend-multiply", p.side === "combined" && "w-auto")}
          style={{ height: size, width: p.side === "combined" ? size * 2 : size }}
        />
      ))}
    </span>
  )
}

export function SpecimenTable({ specimens }: { specimens: SpecimenRow[] }) {
  const anyPhotos = specimens.some((s) => s.thumbs.length)
  const [sorting, setSorting] = React.useState<SortingState>([{ id: "weight", desc: true }])
  const [collection, setCollection] = React.useState(ALL)
  const [withPhotos, setWithPhotos] = React.useState(anyPhotos)
  const [expanded, setExpanded] = React.useState(false)
  const [open, setOpen] = React.useState<number | null>(null)

  const collections = React.useMemo(() => {
    const counts = new Map<string, number>()
    for (const s of specimens) counts.set(s.holder, (counts.get(s.holder) ?? 0) + 1)
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [specimens])

  const data = React.useMemo(
    () =>
      specimens.filter(
        (s) => (collection === ALL || s.holder === collection) && (!withPhotos || s.thumbs.length > 0)
      ),
    [specimens, collection, withPhotos]
  )

  const table = useReactTable({
    data,
    columns,
    state: { sorting },
    onSortingChange: (u) => {
      setSorting(u)
      setOpen(null)
    },
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  })

  const rows = table.getRowModel().rows
  const visible = expanded ? rows : rows.slice(0, INITIAL_ROWS)
  const current = open != null ? rows[open]?.original : null
  const step = (d: number) => setOpen((i) => (i == null ? i : (i + d + rows.length) % rows.length))

  // Fetch the neighbours' photos while this one is on screen, so stepping shows them at once.
  React.useEffect(() => {
    if (open == null || rows.length < 2) return
    for (const d of [1, -1]) {
      for (const p of rows[(open + d + rows.length) % rows.length].original.photos) new Image().src = p.src
    }
  }, [open, rows])

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
        <Select
          value={collection}
          onValueChange={(v) => {
            setCollection(v)
            setExpanded(false)
          }}
        >
          <SelectTrigger variant="field" className="h-9" aria-label="Collection">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All collections</SelectItem>
            {collections.map(([name, n]) => (
              <SelectItem key={name} value={name} count={n}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {anyPhotos && (
          <label className="flex cursor-pointer items-center gap-2.5 text-ui">
            <Checkbox checked={withPhotos} onCheckedChange={(c) => setWithPhotos(c === true)} />
            With photographs
          </label>
        )}
      </div>

      {/*
        * Phones: a list, photos beside the collection and number, the measurements under them.
        * Each row opens the same viewer, which shows everything else.
        */}
      <ul className="m-0 list-none border-t border-ink p-0 md:hidden">
        {visible.map((row, i) => {
          const s = row.original
          const measures = [s.weight != null && `${s.weight} g`, s.diameter != null && `${s.diameter} mm`, s.dieAxis != null && `${s.dieAxis}h`].filter(Boolean).join(" · ")
          return (
            <li key={row.id} className="border-b border-hairline">
              <button
                type="button"
                onClick={() => setOpen(i)}
                className="flex w-full items-center gap-4 py-3 text-left outline-none focus-visible:bg-wash"
              >
                <span className="w-[120px] flex-none">
                  <Thumbs photos={s.thumbs} size={56} />
                </span>
                <span className="flex min-w-0 flex-col gap-0.5 text-ui">
                  <span className="text-ink">{s.holder}</span>
                  <span className="num truncate text-stone">{s.identifier ?? "—"}</span>
                  {measures && <span className="num text-stone">{measures}</span>}
                </span>
              </button>
            </li>
          )
        })}
      </ul>

      {/* Cells keep 12px side padding; the table shifts out by the same so text lines up with the heading. */}
      <div className="-mx-3 hidden md:block">
      <Table className="min-w-[1000px] table-fixed">
        <colgroup>
          {table.getAllLeafColumns().map((c) => (
            <col key={c.id} style={{ width: WIDTHS[c.id] }} />
          ))}
        </colgroup>
        <TableHeader>
          {table.getHeaderGroups().map((group) => (
            <TableRow key={group.id}>
              {group.headers.map((header) => {
                const sorted = header.column.getIsSorted()
                const label = flexRender(header.column.columnDef.header, header.getContext())
                return (
                  <TableHead key={header.id} className={cn(RIGHT.has(header.column.id) && "text-right")}>
                    {header.column.getCanSort() ? (
                      <button
                        type="button"
                        onClick={header.column.getToggleSortingHandler()}
                        className={cn("inline-flex items-center gap-1 hover:text-ink", sorted && "text-ink")}
                      >
                        {label}
                        {sorted === "desc" && <ArrowDownIcon className="size-3.5" />}
                        {sorted === "asc" && <ArrowUpIcon className="size-3.5" />}
                      </button>
                    ) : (
                      label
                    )}
                  </TableHead>
                )
              })}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {visible.map((row, i) => {
            const s = row.original
            const openRow = () => setOpen(i)
            return (
              <TableRow
                key={row.id}
                tabIndex={0}
                aria-label={`View ${s.holder} ${s.identifier ?? ""}`.trim()}
                onClick={openRow}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    openRow()
                  }
                }}
                className="cursor-pointer focus-visible:bg-wash focus-visible:outline-none"
              >
                <TableCell className="py-3">
                  <Thumbs photos={s.thumbs} size={64} />
                </TableCell>
                <TableCell className="whitespace-normal">{s.holder}</TableCell>
                <TableCell className="num truncate" title={s.identifier ?? undefined}>{s.identifier ?? "—"}</TableCell>
                <TableCell className="num text-right">{fmt(s.weight)}</TableCell>
                <TableCell className="num text-right">{fmt(s.diameter)}</TableCell>
                <TableCell className="num text-right">{axis(s.dieAxis)}</TableCell>
                <TableCell className="truncate text-stone" title={s.licence?.label}>
                  <span onClick={(e) => e.stopPropagation()}>
                    <LicenceLink licence={s.licence} />
                  </span>
                </TableCell>
                <TableCell className="text-right">
                  <ExternalLink
                    href={s.url}
                    onClick={(e) => e.stopPropagation()}
                    className="underline-offset-4 hover:underline"
                  >
                    View ↗
                  </ExternalLink>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
      </div>

      {!rows.length && <p className="m-0 text-body text-stone">No coins match these filters.</p>}

      {!expanded && rows.length > INITIAL_ROWS && (
        <Button variant="outline" className="self-center" onClick={() => setExpanded(true)}>
          Show all {rows.length}
          {withPhotos ? " with photographs" : ""}
        </Button>
      )}

      <Dialog open={current != null} onOpenChange={(o) => !o && setOpen(null)}>
        {current && (
          <DialogContent
            showCloseButton={false}
            // Focus the viewer itself, not the first button, so opening it shows no focus ring;
            // ← and → work from here, and Tab still reaches every control.
            onOpenAutoFocus={(e) => {
              e.preventDefault()
              ;(e.currentTarget as HTMLElement).focus()
            }}
            className="grid-cols-[minmax(0,1fr)] max-w-[calc(100%-2rem)] gap-0 overflow-hidden p-0 sm:max-w-[860px]"
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") step(1)
              if (e.key === "ArrowLeft") step(-1)
            }}
          >
            {/*
              * Fixed size whatever the coin: the stage has one height for one photo, two, a combined
              * obverse-and-reverse strip or none, and the caption clips long names to a line. A
              * centred dialog that changed height moved every control, so stepping through coins
              * meant chasing the arrows.
              */}
            <div className="relative bg-plinth">
              {/* Laid over the stage, so the loading light crosses the whole panel, bar included. */}
              <div className="absolute inset-x-0 top-0 z-10 flex items-center justify-between px-5 pt-4">
                <span className="num text-ui text-stone">
                  {open! + 1} of {rows.length}
                </span>
                <DialogClose asChild>
                  <Button variant="ghost" size="icon-sm" aria-label="Close">
                    <XIcon />
                  </Button>
                </DialogClose>
              </div>
              <div
                // Keyed by coin, so stepping to the next one starts its photo states afresh.
                key={current.id}
                data-plinth={current.photos.length ? "" : undefined}
                className={cn(
                  "relative grid h-[calc(min(400px,46vh,72vw)+52px)] items-center gap-[clamp(16px,3vw,40px)] px-14 pt-[68px] pb-10 sm:px-[72px]",
                  current.photos.length === 2 ? "grid-cols-2" : "grid-cols-1"
                )}
              >
                {current.photos.length ? (
                  <>
                    {current.photos.map((p) => (
                      <img
                        key={p.src}
                        src={p.src}
                        alt={p.side === "combined" ? "Obverse and reverse" : p.side === "obverse" ? "Obverse" : "Reverse"}
                        data-coin-photo
                        className="size-full min-h-0 object-contain mix-blend-multiply"
                      />
                    ))}
                    <PlinthNote failed retry className="absolute bottom-4 left-5" />
                  </>
                ) : (
                  <p className="m-0 text-center text-ui text-stone">No photograph of this coin</p>
                )}
              </div>
              {/* Pinned to the stage's sides, so they sit in the same place for every coin. */}
              {rows.length > 1 && (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Previous coin"
                    onClick={() => step(-1)}
                    className="absolute top-1/2 left-2 z-10 -translate-y-1/2 sm:left-4"
                  >
                    <ChevronLeftIcon className="size-5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Next coin"
                    onClick={() => step(1)}
                    className="absolute top-1/2 right-2 z-10 -translate-y-1/2 sm:right-4"
                  >
                    <ChevronRightIcon className="size-5" />
                  </Button>
                </>
              )}
            </div>
            <div className="flex flex-col gap-6 px-6 pt-8 pb-9 sm:px-10">
              <div className="flex items-end justify-between gap-8">
                <div className="flex min-w-0 flex-col gap-1">
                  <DialogTitle className="line-clamp-2 min-h-[2lh] font-serif text-heading leading-[1.25] font-normal sm:line-clamp-1 sm:min-h-0" title={current.holder}>
                    {current.holder}
                  </DialogTitle>
                  <DialogDescription className="num truncate text-ui text-stone">
                    {current.identifier ?? "No inventory number"}
                  </DialogDescription>
                </div>
                <Button variant="link" asChild className="shrink-0">
                  <ExternalLink href={current.url}>
                    <span className="hidden sm:inline">View at the museum ↗</span>
                    <span className="sm:hidden">Museum ↗</span>
                  </ExternalLink>
                </Button>
              </div>
              <dl className="m-0 grid grid-cols-2 gap-x-8 gap-y-4 border-t border-hairline pt-5 sm:grid-cols-4">
                {(
                  [
                    ["Weight", fmt(current.weight, " g")],
                    ["Diameter", fmt(current.diameter, " mm")],
                    ["Die axis", axis(current.dieAxis)],
                    ["Image licence", <LicenceLink licence={current.licence} />],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="flex min-w-0 flex-col gap-1">
                    <dt className="text-ui text-stone">{label}</dt>
                    <dd className="num m-0 truncate">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
