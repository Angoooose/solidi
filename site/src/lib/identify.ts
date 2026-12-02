/*
 * What the Identify page shows for each type the model ranks (pages/api/identify.json.ts). The
 * index was built from an earlier database, so an id may since have been replaced (followed to
 * its replacement) or dropped (left out). Two answers that lead to the same type keep the first.
 */
import { iiif, secure, yearRange } from "@/lib/format"

/** `fallback`: the original image, for when the sized one fails (some IIIF servers won't enlarge a small photo). */
export type IdentifyPhoto = { side: "obverse" | "reverse" | "combined"; src: string; fallback: string | null }

export type IdentifyType = {
  id: string
  /** The id the model answered, when it has been replaced by `id`. */
  asked: string
  reference: string
  years: string | null
  denomination: { id: string; name: string } | null
  mint: string | null
  ruler: { id: string; name: string } | null
  obvLegend: string | null
  obvDescription: string | null
  revDescription: string | null
  revLegend: string | null
  /** Obverse and reverse from one coin, or one combined photo; none without a usable photo. */
  photos: IdentifyPhoto[]
}

/** A match as the page shows it: the type, the model's score for it, and its place in the list. */
export type Ranked = { type: IdentifyType; score: number; rank: number }

/* How many matches the page shows (the model is asked for more: some are dropped or merged). */
export const SHOW = 10

/** The cards in the order given, with each one's score looked up by the id the model answered. */
export function rankMatches(types: IdentifyType[], scores: Map<string, number>): Ranked[] {
  return types.slice(0, SHOW).map((type, i) => ({ type, score: scores.get(type.asked) ?? 0, rank: i + 1 }))
}

/* D1 allows 100 bound parameters; the page asks for 12 (MAX_MATCHES in lib/sema/key.ts). */
export const MAX_IDS = 20
const HOPS = 4

type Row = {
  id: string
  title: string | null
  replaced_by_id: string | null
  start_year: number | null
  end_year: number | null
  obv_legend: string | null
  obv_description: string | null
  rev_description: string | null
  rev_legend: string | null
  mint: string | null
  denomination_id: string | null
  denomination: string | null
  ruler_id: string | null
  ruler: string | null
}

const marks = (n: number) => Array(n).fill("?").join(",")

const ROWS = (n: number) => `
  SELECT t.id, t.title, t.replaced_by_id, t.start_year, t.end_year, t.obv_legend, t.obv_description, t.rev_description, t.rev_legend,
    m.name AS mint, rp.id AS ruler_id, rp.name AS ruler,
    (SELECT d.id FROM type_denomination td JOIN denomination d ON d.id = td.denomination_id WHERE td.type_id = t.id LIMIT 1) AS denomination_id,
    (SELECT d.name FROM type_denomination td JOIN denomination d ON d.id = td.denomination_id WHERE td.type_id = t.id LIMIT 1) AS denomination
  FROM coin_type t
  LEFT JOIN mint m ON m.id = t.mint_id
  -- The ruler: the type's authority, else the authority it names, else its issuer.
  LEFT JOIN person rp ON rp.id = (SELECT tp.person_id FROM type_person tp WHERE tp.type_id = t.id
    AND tp.role IN ('authority', 'stated_authority', 'issuer') ORDER BY tp.role = 'authority' DESC, tp.role = 'issuer' DESC LIMIT 1)
  WHERE t.id IN (${marks(n)})`

/* Per type, the coin to show: one with both sides photographed first, then IIIF. */
const PHOTOS = (n: number) => `
  WITH s AS (
    SELECT st.type_id, i.specimen_id,
      max(i.side = 'obverse') AND max(i.side = 'reverse') AS both_sides,
      max(i.iiif_service IS NOT NULL) AS iiif
    FROM specimen_type st JOIN image i ON i.specimen_id = st.specimen_id
    WHERE st.type_id IN (${marks(n)}) AND i.usable = 1
    GROUP BY st.type_id, i.specimen_id
  ),
  best AS (
    SELECT type_id, specimen_id, row_number() OVER (PARTITION BY type_id ORDER BY both_sides DESC, iiif DESC, specimen_id) AS n FROM s
  )
  SELECT b.type_id, i.side, i.url, i.thumbnail_url, i.iiif_service
  FROM best b JOIN image i ON i.specimen_id = b.specimen_id AND i.usable = 1
  WHERE b.n = 1 ORDER BY i.id`

type PhotoRow = { type_id: string; side: IdentifyPhoto["side"]; url: string; thumbnail_url: string | null; iiif_service: string | null }

export async function identifyTypes(db: D1Database, asked: string[]): Promise<IdentifyType[]> {
  const ids = [...new Set(asked)].slice(0, MAX_IDS)
  if (!ids.length) return []

  // Follow replacements a few hops; anything that leads nowhere is dropped.
  const rows = new Map<string, Row>()
  let want = ids
  for (let hop = 0; hop < HOPS && want.length; hop++) {
    const got = await db.prepare(ROWS(want.length)).bind(...want).all<Row>()
    for (const r of got.results) rows.set(r.id, r)
    want = [...new Set(got.results.map((r) => r.replaced_by_id).filter((id): id is string => !!id && !rows.has(id)))]
  }
  const resolve = (id: string) => {
    let row = rows.get(id)
    for (let hop = 0; row?.replaced_by_id && hop < HOPS; hop++) row = rows.get(row.replaced_by_id)
    return row && !row.replaced_by_id ? row : null
  }

  const chosen: { asked: string; row: Row }[] = []
  for (const id of ids) {
    const row = resolve(id)
    if (row && !chosen.some((c) => c.row.id === row.id)) chosen.push({ asked: id, row })
  }
  if (!chosen.length) return []

  const photoRows = await db
    .prepare(PHOTOS(chosen.length))
    .bind(...chosen.map((c) => c.row.id))
    .all<PhotoRow>()
  const photosFor = (typeId: string): IdentifyPhoto[] => {
    const mine = photoRows.results.filter((p) => p.type_id === typeId)
    const pick = (side: IdentifyPhoto["side"]) => mine.find((p) => p.side === side)
    const pair = [pick("obverse"), pick("reverse")].filter((p): p is PhotoRow => !!p)
    const combined = pick("combined")
    return (pair.length === 2 || !combined ? pair : [combined])
      .map((p) => {
        const src = iiif(p.iiif_service, 600) ?? secure(p.thumbnail_url) ?? secure(p.url)
        const original = secure(p.url)
        return { side: p.side, src, fallback: original !== src ? original : null }
      })
      .filter((p): p is IdentifyPhoto => !!p.src)
  }

  return chosen.map(({ asked, row: r }) => ({
    id: r.id,
    asked,
    reference: r.title ?? r.id,
    years: yearRange(r.start_year, r.end_year),
    denomination: r.denomination_id && r.denomination ? { id: r.denomination_id, name: r.denomination } : null,
    mint: r.mint,
    ruler: r.ruler_id && r.ruler ? { id: r.ruler_id, name: r.ruler } : null,
    obvLegend: r.obv_legend,
    obvDescription: r.obv_description,
    revDescription: r.rev_description,
    revLegend: r.rev_legend,
    photos: photosFor(r.id),
  }))
}
