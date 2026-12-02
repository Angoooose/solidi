/*
 * The home page's Identify a coin section: a photo of a coin, a field of museum coins that narrows
 * to its closest types, and the closest named. ml/scripts/home_identify.py searches a real held-out
 * photo with the published Sema release and writes one picture of every coin and this JSON saying
 * which tile is which; nothing here is invented but the filler coins. Rerun it after a new release.
 */
import data from "@/lib/home-identify.generated.json"
import { typePath } from "@/lib/format"

export type Stage = "match" | "close" | "near" | "far"
export type Tile = { tile: number; stage: Stage; rank?: number; score?: number; type: string }

export type HomeIdentify = {
  image: string
  sheet: { columns: number; rows: number }
  field: { columns: number; rows: number }
  query: number
  tiles: Tile[]
  match: { tile: number; href: string; title: string; detail: string }
  credits: string[]
}

export async function getHomeIdentify(db: D1Database): Promise<HomeIdentify> {
  const tiles = data.tiles as Tile[]
  const match = tiles.find((t) => t.stage === "match")!
  const row = await db
    .prepare(
      `SELECT t.title,
         (SELECT d.name FROM type_denomination td JOIN denomination d ON d.id = td.denomination_id
           WHERE td.type_id = t.id ORDER BY d.name LIMIT 1) AS denomination,
         m.name AS mint
       FROM coin_type t LEFT JOIN mint m ON m.id = t.mint_id WHERE t.id = ?`
    )
    .bind(match.type)
    .first<{ title: string; denomination: string | null; mint: string | null }>()
  return {
    image: data.image,
    sheet: data.sheet,
    field: data.field,
    query: data.query.tile,
    tiles,
    match: {
      tile: match.tile,
      href: typePath(match.type),
      title: row?.title ?? match.type,
      detail: [row?.denomination, row?.mint].filter(Boolean).join(" · "),
    },
    credits: data.credits,
  }
}
