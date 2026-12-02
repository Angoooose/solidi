/*
 * The Sema index: every coin type stored as one product-quantised vector per side (index.json
 * says the layout, index.bin holds the codebook then the codes), and the search over it. Pure
 * functions, so the worker and the parity test (scripts/sema-check.ts) share them.
 */
export type Layout = { dims: number; parts: number; patterns: number; types: string[] }

export type Index = {
  types: string[]
  parts: number
  count: number
  width: number
  /** [parts, count, width] */
  book: Float32Array
  /** Every type's obverse codes, then every type's reverse codes: [2, types, parts]. */
  codes: Uint8Array
}

/** `at`: the type's position in the release's index, which identify links store (lib/sema/key.ts). */
export type Match = { type: string; score: number; at: number }

const SIDES = ["obverse", "reverse"] as const
export type Side = (typeof SIDES)[number]

export function readIndex(layout: Layout, raw: ArrayBuffer): Index {
  const width = layout.dims / layout.parts
  const cut = layout.parts * layout.patterns * width * 4
  return {
    types: layout.types,
    parts: layout.parts,
    count: layout.patterns,
    width,
    book: new Float32Array(raw, 0, cut / 4),
    codes: new Uint8Array(raw, cut),
  }
}

/* Every type's similarity to one side's vector: per part, look up the query's match with the pattern that type stores. */
export function scores(index: Index, vector: ArrayLike<number>, side: 0 | 1): Float32Array {
  const { parts, count, width, book, codes, types } = index
  const table = new Float32Array(parts * count)
  for (let p = 0; p < parts; p++)
    for (let c = 0; c < count; c++) {
      let sum = 0
      const at = (p * count + c) * width
      for (let k = 0; k < width; k++) sum += vector[p * width + k] * book[at + k]
      table[p * count + c] = sum
    }
  const out = new Float32Array(types.length)
  const from = side * types.length * parts
  for (let t = 0; t < types.length; t++) {
    let sum = 0
    for (let p = 0; p < parts; p++) sum += table[p * count + codes[from + t * parts + p]]
    out[t] = sum
  }
  return out
}

/* The best `n` types for the sides given, either optional. */
export function search(index: Index, vectors: Partial<Record<Side, ArrayLike<number>>>, n = 10): Match[] {
  const given = SIDES.flatMap((name, side) => (vectors[name] ? [scores(index, vectors[name]!, side as 0 | 1)] : []))
  const total = new Float32Array(index.types.length)
  for (const one of given) for (let t = 0; t < total.length; t++) total[t] += one[t] / given.length
  return Array.from(total.keys())
    .sort((a, b) => total[b] - total[a])
    .slice(0, n)
    .map((t) => ({ type: index.types[t], score: total[t], at: t }))
}

/* Which photo is which side isn't known, so each way round is searched and the better one kept. */
export function identify(index: Index, vectors: ArrayLike<number>[], n = 10): { found: Match[]; first: Side } {
  const [a, b] = vectors
  const ways = b ? [{ obverse: a, reverse: b }, { obverse: b, reverse: a }] : [{ obverse: a }, { reverse: a }]
  const found = ways.map((way) => search(index, way, n))
  const best = found[0][0].score >= found[1][0].score ? 0 : 1
  return { found: found[best], first: best === 0 ? "obverse" : "reverse" }
}
